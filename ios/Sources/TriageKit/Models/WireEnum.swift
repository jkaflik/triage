import Foundation

/// A string enum exchanged with the Triage API.
///
/// The JSON API writes enum cases in PascalCase (`"FalseAlarm"`), while query filters, MCP labels, and
/// push payloads use snake_case (`"false_alarm"`). Decoding accepts either spelling. A value this build
/// does not know decodes to `.unknown`, so a newer server can never blank the whole incident list.
public protocol TriageWireEnum: RawRepresentable, CaseIterable, Codable, Hashable, Sendable
where RawValue == String {
    static var unknown: Self { get }
}

extension TriageWireEnum {
    /// Parses either wire spelling, returning `nil` for unrecognized values.
    public init?(wireValue: String) {
        let wanted = Self.normalize(wireValue)
        guard let match = Self.allCases.first(where: { Self.normalize($0.rawValue) == wanted }) else {
            return nil
        }
        self = match
    }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(wireValue: raw) ?? .unknown
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// The snake_case spelling used by query filters and push payloads.
    public var snakeCaseValue: String {
        var out = ""
        for character in rawValue {
            if character.isUppercase, !out.isEmpty { out.append("_") }
            out.append(contentsOf: character.lowercased())
        }
        return out
    }

    private static func normalize(_ value: String) -> String {
        value.filter { $0 != "_" && $0 != "-" }.lowercased()
    }
}

public enum IncidentSeverity: String, TriageWireEnum {
    case info = "Info"
    case warning = "Warning"
    case high = "High"
    case critical = "Critical"
    case unknown = "Unknown"

    /// Unknown severities rank just below critical: never bury what we cannot classify.
    public var rank: Int {
        switch self {
        case .info: 0
        case .warning: 1
        case .high, .unknown: 2
        case .critical: 3
        }
    }
}

public enum IncidentStatus: String, TriageWireEnum {
    case new = "New"
    case acked = "Acked"
    case resolved = "Resolved"
    case falseAlarm = "FalseAlarm"
    case autoSuppressed = "AutoSuppressed"
    case unknown = "Unknown"

    public var isTerminal: Bool {
        switch self {
        case .resolved, .falseAlarm, .autoSuppressed: true
        case .new, .acked, .unknown: false
        }
    }
}

/// Whether the source is still reporting the condition (`LIVE`) or has gone quiet (`QUIET`).
public enum ActivityState: String, TriageWireEnum {
    case live = "Live"
    case quiet = "Quiet"
    case unknown = "Unknown"
}

public enum ChannelKind: String, TriageWireEnum {
    case iosPush = "IosPush"
    case iosCritical = "IosCritical"
    case hardwareSms = "HardwareSms"
    case unknown = "Unknown"
}

public enum DeliveryStatus: String, TriageWireEnum {
    case pending = "Pending"
    case sent = "Sent"
    case delivered = "Delivered"
    case failed = "Failed"
    case skippedDryRun = "SkippedDryRun"
    case cancelled = "Cancelled"
    case unknown = "Unknown"
}

public enum EscalationRunStatus: String, TriageWireEnum {
    case pendingGrace = "PendingGrace"
    case active = "Active"
    case acked = "Acked"
    case completed = "Completed"
    case cancelled = "Cancelled"
    case unknown = "Unknown"

    /// True while the server may still execute another step.
    public var isRunning: Bool { self == .pendingGrace || self == .active }
}

public enum PrincipalScope: String, TriageWireEnum {
    case incidentsRead = "IncidentsRead"
    case incidentsWrite = "IncidentsWrite"
    case devicesWrite = "DevicesWrite"
    case configRead = "ConfigRead"
    case configWrite = "ConfigWrite"
    case simulatorWrite = "SimulatorWrite"
    case admin = "Admin"
    case unknown = "Unknown"
}

extension KeyedDecodingContainer {
    /// Decodes a field the server documents a default for, tolerating absence and `null`.
    func value<T: Decodable>(_ key: Key, default fallback: @autoclosure () -> T) throws -> T {
        try decodeIfPresent(T.self, forKey: key) ?? fallback()
    }
}

extension Date {
    init(epochMilliseconds: Int64) {
        self.init(timeIntervalSince1970: Double(epochMilliseconds) / 1000)
    }

    var epochMilliseconds: Int64 { Int64((timeIntervalSince1970 * 1000).rounded()) }
}
