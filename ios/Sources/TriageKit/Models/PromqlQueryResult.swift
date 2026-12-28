import Foundation

/// Supported lookback windows for Alertmanager PromQL incident queries.
public enum PromqlRange: String, CaseIterable, Identifiable, Sendable, Codable {
    case m15 = "15m"
    case h1 = "1h"
    case h6 = "6h"
    case h24 = "24h"

    public var id: String { rawValue }
    public var label: String { rawValue }
}

/// A single timestamped sample returned from a Prometheus range query.
public struct PromqlPoint: Codable, Hashable, Sendable {
    public var tsMs: Int64
    public var value: Double

    enum CodingKeys: String, CodingKey {
        case tsMs = "ts_ms"
        case value
    }

    public init(tsMs: Int64, value: Double) {
        self.tsMs = tsMs
        self.value = value
    }

    public var date: Date { Date(epochMilliseconds: tsMs) }
}

/// A single time series returned for an Alertmanager incident PromQL query.
public struct PromqlSeries: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var metric: [String: String]
    public var matchedIncident: Bool
    public var matchScore: Int
    public var latestValue: Double?
    public var latestAtMs: Int64?
    public var points: [PromqlPoint]

    enum CodingKeys: String, CodingKey {
        case id, label, metric, points
        case matchedIncident = "matched_incident"
        case matchScore = "match_score"
        case latestValue = "latest_value"
        case latestAtMs = "latest_at_ms"
    }

    public init(
        id: String,
        label: String,
        metric: [String: String] = [:],
        matchedIncident: Bool = false,
        matchScore: Int = 0,
        latestValue: Double? = nil,
        latestAtMs: Int64? = nil,
        points: [PromqlPoint] = []
    ) {
        self.id = id
        self.label = label
        self.metric = metric
        self.matchedIncident = matchedIncident
        self.matchScore = matchScore
        self.latestValue = latestValue
        self.latestAtMs = latestAtMs
        self.points = points
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.value(.id, default: "")
        label = try c.value(.label, default: "")
        metric = try c.value(.metric, default: [:])
        matchedIncident = try c.value(.matchedIncident, default: false)
        matchScore = try c.value(.matchScore, default: 0)
        latestValue = try c.decodeIfPresent(Double.self, forKey: .latestValue)
        latestAtMs = try c.decodeIfPresent(Int64.self, forKey: .latestAtMs)
        points = try c.value(.points, default: [])
    }

    public var latestAt: Date? { latestAtMs.map(Date.init(epochMilliseconds:)) }

    /// Concise display name, falling back to metric labels if `label` is empty.
    public var displayLabel: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let pairs = metric.filter { $0.key != "__name__" }.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
        return pairs.isEmpty ? "series" : pairs.joined(separator: " · ")
    }

    /// Splits finite, chronologically sorted points into contiguous segments separated by gaps
    /// larger than `max(stepSec * 2.5, 60)` seconds so missing intervals never render fake diagonals.
    public func segments(stepSec: Int) -> [[PromqlPoint]] {
        let valid = points.filter { $0.value.isFinite }.sorted { $0.tsMs < $1.tsMs }
        guard let first = valid.first else { return [] }

        let gapLimitSec = max(Double(max(stepSec, 0)) * 2.5, 60.0)
        var result: [[PromqlPoint]] = []
        var current: [PromqlPoint] = [first]

        for point in valid.dropFirst() {
            let deltaSec = Double(point.tsMs - current[current.count - 1].tsMs) / 1000.0
            if deltaSec > gapLimitSec {
                result.append(current)
                current = [point]
            } else {
                current.append(point)
            }
        }
        result.append(current)
        return result
    }
}

/// An instant-vector row returned alongside range series for tabular inspection.
public struct PromqlInstantRow: Codable, Hashable, Sendable {
    public var label: String
    public var metric: [String: String]
    public var matchedIncident: Bool
    public var matchScore: Int
    public var value: Double
    public var timestampMs: Int64

    enum CodingKeys: String, CodingKey {
        case label, metric, value
        case matchedIncident = "matched_incident"
        case matchScore = "match_score"
        case timestampMs = "timestamp_ms"
    }

    public init(
        label: String,
        metric: [String: String] = [:],
        matchedIncident: Bool = false,
        matchScore: Int = 0,
        value: Double,
        timestampMs: Int64 = 0
    ) {
        self.label = label
        self.metric = metric
        self.matchedIncident = matchedIncident
        self.matchScore = matchScore
        self.value = value
        self.timestampMs = timestampMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = try c.value(.label, default: "")
        metric = try c.value(.metric, default: [:])
        matchedIncident = try c.value(.matchedIncident, default: false)
        matchScore = try c.value(.matchScore, default: 0)
        value = try c.value(.value, default: 0)
        timestampMs = try c.value(.timestampMs, default: 0)
    }

    public var timestamp: Date { Date(epochMilliseconds: timestampMs) }

    /// Concise display name, falling back to metric labels if `label` is empty.
    public var displayLabel: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let pairs = metric.filter { $0.key != "__name__" }.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
        return pairs.isEmpty ? "series" : pairs.joined(separator: " · ")
    }
}

/// Payload from `GET /sources/alertmanager/incidents/{id}/promql`.
public struct PromqlIncidentResponse: Codable, Hashable, Sendable {
    public var ok: Bool
    public var configured: Bool
    public var incidentID: String
    public var expr: String
    public var generatorURL: String
    public var range: String
    public var windowMode: String
    public var startMs: Int64
    public var endMs: Int64
    public var stepSec: Int
    public var openedAtMs: Int64?
    public var resolvedAtMs: Int64?
    public var truncatedSeries: Int
    public var series: [PromqlSeries]
    public var instant: [PromqlInstantRow]
    public var error: String

    enum CodingKeys: String, CodingKey {
        case ok, configured, expr, range, series, instant, error
        case incidentID = "incident_id"
        case generatorURL = "generator_url"
        case windowMode = "window_mode"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case stepSec = "step_sec"
        case openedAtMs = "opened_at_ms"
        case resolvedAtMs = "resolved_at_ms"
        case truncatedSeries = "truncated_series"
    }

    public init(
        ok: Bool = true,
        configured: Bool = false,
        incidentID: String = "",
        expr: String = "",
        generatorURL: String = "",
        range: String = PromqlRange.h1.rawValue,
        windowMode: String = "live",
        startMs: Int64 = 0,
        endMs: Int64 = 0,
        stepSec: Int = 30,
        openedAtMs: Int64? = nil,
        resolvedAtMs: Int64? = nil,
        truncatedSeries: Int = 0,
        series: [PromqlSeries] = [],
        instant: [PromqlInstantRow] = [],
        error: String = ""
    ) {
        self.ok = ok
        self.configured = configured
        self.incidentID = incidentID
        self.expr = expr
        self.generatorURL = generatorURL
        self.range = range
        self.windowMode = windowMode
        self.startMs = startMs
        self.endMs = endMs
        self.stepSec = stepSec
        self.openedAtMs = openedAtMs
        self.resolvedAtMs = resolvedAtMs
        self.truncatedSeries = truncatedSeries
        self.series = series
        self.instant = instant
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.value(.ok, default: true)
        configured = try c.value(.configured, default: false)
        incidentID = try c.value(.incidentID, default: "")
        expr = try c.value(.expr, default: "")
        generatorURL = try c.value(.generatorURL, default: "")
        range = try c.value(.range, default: PromqlRange.h1.rawValue)
        windowMode = try c.value(.windowMode, default: "live")
        startMs = try c.value(.startMs, default: 0)
        endMs = try c.value(.endMs, default: 0)
        stepSec = try c.value(.stepSec, default: 30)
        openedAtMs = try c.decodeIfPresent(Int64.self, forKey: .openedAtMs)
        resolvedAtMs = try c.decodeIfPresent(Int64.self, forKey: .resolvedAtMs)
        truncatedSeries = try c.value(.truncatedSeries, default: 0)
        series = try c.value(.series, default: [])
        instant = try c.value(.instant, default: [])
        error = try c.value(.error, default: "")
    }

    public var startDate: Date { Date(epochMilliseconds: startMs) }
    public var endDate: Date { Date(epochMilliseconds: endMs) }
    public var openedAt: Date? { openedAtMs.map(Date.init(epochMilliseconds:)) }
    public var resolvedAt: Date? { resolvedAtMs.map(Date.init(epochMilliseconds:)) }

    /// Validated `http`/`https` link to the source Prometheus graph, or `nil` if missing or unsafe.
    public var safeGeneratorURL: URL? {
        PromqlFormatting.safeHTTPURL(generatorURL)
    }
}

/// Human-readable formatting and URL safety helpers for PromQL values and links.
public enum PromqlFormatting {
    private static let posixLocale = Locale(identifier: "en_US_POSIX")

    /// Formats a metric value into a compact tabular string (integers, decimals, K/M/B suffixes).
    public static func formatValue(_ value: Double) -> String {
        guard value.isFinite else { return "—" }
        let magnitude = abs(value)
        if magnitude == 0 { return "0" }

        if magnitude >= 1_000_000_000 {
            return formatScaled(value / 1_000_000_000, suffix: "B")
        }
        if magnitude >= 1_000_000 {
            return formatScaled(value / 1_000_000, suffix: "M")
        }
        if magnitude >= 1_000 {
            return formatScaled(value / 1_000, suffix: "K")
        }
        if magnitude >= 1 {
            if abs(value - value.rounded()) < 1e-9 {
                return String(format: "%.0f", locale: posixLocale, value)
            }
            let decimals = magnitude >= 100 ? 1 : 2
            return trimTrailingZeros(String(format: "%.\(decimals)f", locale: posixLocale, value))
        }
        if magnitude >= 0.01 {
            return trimTrailingZeros(String(format: "%.3f", locale: posixLocale, value))
        }
        if magnitude >= 0.0001 {
            return trimTrailingZeros(String(format: "%.4f", locale: posixLocale, value))
        }
        return String(format: "%.2e", locale: posixLocale, value)
    }

    /// Returns a URL only when it uses `http` or `https` and has a non-empty host.
    public static func safeHTTPURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty
        else { return nil }
        return components.url
    }

    private static func formatScaled(_ scaled: Double, suffix: String) -> String {
        let decimals = abs(scaled) >= 100 ? 0 : 1
        let text = trimTrailingZeros(String(format: "%.\(decimals)f", locale: posixLocale, scaled))
        return "\(text)\(suffix)"
    }

    private static func trimTrailingZeros(_ text: String) -> String {
        guard text.contains(".") else { return text }
        var out = text
        while out.hasSuffix("0") { out.removeLast() }
        if out.hasSuffix(".") { out.removeLast() }
        return out == "-0" ? "0" : out
    }
}

extension Incident {
    /// True for Alertmanager incidents that carry a PromQL expression directly or via `generator_url`.
    public var hasPromqlTrigger: Bool {
        guard isAlertmanager else { return false }
        if let promql = attributes["promql"], !promql.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        if let expr = attributes["expr"], !expr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        guard let generatorURL = attributes["generator_url"] else { return false }
        return Self.generatorURLContainsExpr(generatorURL)
    }

    private static func generatorURLContainsExpr(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        if let components = URLComponents(string: trimmed), let items = components.queryItems {
            return items.contains { item in
                (item.name == "g0.expr" || item.name == "expr")
                    && !(item.value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            }
        }

        guard let qIndex = trimmed.firstIndex(of: "?") else { return false }
        guard let query = trimmed[trimmed.index(after: qIndex)...]
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
            .first,
            !query.isEmpty
        else { return false }
        return query.split(separator: "&").contains { pair in
            let parts = pair.split(separator: "=", maxSplits: 1)
            guard parts.count == 2 else { return false }
            let key = String(parts[0])
            let val = parts[1].removingPercentEncoding ?? String(parts[1])
            return (key == "g0.expr" || key == "expr")
                && !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}
