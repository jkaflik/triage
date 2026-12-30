import Foundation

/// What a replay runs over: the server's own recent alerts, or a made-up outage with a known answer.
public enum ReplayScenario: String, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case history
    case nodeLoss = "node_loss"
    case missingTopology = "missing_topology"
    case independentCritical = "independent_critical"
    case impactChange = "impact_change"

    public var id: Self { self }
}

/// How far back a history replay looks. The server accepts seven days at most.
public enum ReplayPeriod: Int, CaseIterable, Hashable, Sendable, Identifiable {
    case day = 1, threeDays = 3, week = 7

    public var id: Self { self }

    /// `nil` leaves the last 24 hours, which are the default, to the server's own clock.
    func window(until now: Date) -> (from: Int64, until: Int64)? {
        guard self != .day else { return nil }
        let until = now.epochMilliseconds
        return (until - Int64(rawValue) * 86_400_000, until)
    }
}

/// What intelligent triage would have done. Computed by the server without paging anyone or changing an incident.
public struct IncidentReplay: Codable, Hashable, Sendable {
    public var scenario: String
    public var fromMs: Int64
    public var untilMs: Int64
    /// The server stopped before the end, at its limit or at an event it could not read. The numbers are incomplete.
    public var truncated: Bool
    public var alertCount: Int
    public var incidentCount: Int
    public var initialPages: Int
    public var repeatPages: Int
    /// `nil` when nobody knows the right answer, as with real history.
    public var missedCriticals: Int?
    public var falseMerges: Int?
    public var groups: [ReplayGroup]
    public var alerts: [ReplayAlert]
    public var pages: [ReplayPage]
    /// What happened to alerts after they arrived. Older servers leave it out.
    public var timeline: [ReplayChange]?

    enum CodingKeys: String, CodingKey {
        case scenario, truncated, groups, alerts, pages, timeline
        case fromMs = "from_ms"
        case untilMs = "until_ms"
        case alertCount = "alert_count"
        case incidentCount = "incident_count"
        case initialPages = "initial_pages"
        case repeatPages = "repeat_pages"
        case missedCriticals = "missed_criticals"
        case falseMerges = "false_merges"
    }

    /// Only then do the IDs belong to incidents that exist. Those of a made-up outage lead nowhere.
    public var isHistory: Bool { scenario == ReplayScenario.history.rawValue }

    public var from: Date { Date(epochMilliseconds: fromMs) }
    public var until: Date { Date(epochMilliseconds: untilMs) }

    public func alerts(in group: ReplayGroup) -> [ReplayAlert] {
        alerts.filter { $0.groupID == group.id }.sorted { $0.startedAtMs < $1.startedAtMs }
    }

    /// Alerts kept apart that may still belong to `group`.
    public func suggestions(for group: ReplayGroup) -> [ReplayAlert] {
        alerts.filter { $0.suggestedGroupID == group.id && $0.groupID != group.id }.sorted { $0.startedAtMs < $1.startedAtMs }
    }

    public func pages(for group: ReplayGroup) -> [ReplayPage] {
        pages.filter { $0.groupID == group.id }.sorted { $0.atMs < $1.atMs }
    }

    public func changes(in group: ReplayGroup) -> [ReplayChange] {
        (timeline ?? []).filter { $0.groupID == group.id }.sorted { $0.atMs < $1.atMs }
    }

    public func group(id: String) -> ReplayGroup? { groups.first { $0.id == id } }
}

/// Alerts that intelligent triage would have shown as one incident.
public struct ReplayGroup: Codable, Hashable, Sendable, Identifiable {
    /// The incident that the root alert really opened.
    public var id: String
    public var title: String
    public var severity: IncidentSeverity
    public var status: IncidentStatus
    /// What most likely failed first.
    public var root: String
    public var openedAtMs: Int64
    public var alertCount: Int
    public var activeCount: Int
    public var reason: String

    enum CodingKeys: String, CodingKey {
        case id, title, severity, status, root, reason
        case openedAtMs = "opened_at_ms"
        case alertCount = "alert_count"
        case activeCount = "active_count"
    }
}

public struct ReplayAlert: Codable, Hashable, Sendable, Identifiable {
    /// The incident that this alert really opened.
    public var id: String
    public var groupID: String
    public var title: String
    /// The latest one. It may have changed since the alert arrived.
    public var severity: IncidentSeverity
    public var initialSeverity: IncidentSeverity?
    public var resource: String
    public var node: String
    public var active: Bool
    public var startedAtMs: Int64
    public var reason: String
    /// Another group it may belong to, without enough evidence to merge them.
    public var suggestedGroupID: String?

    enum CodingKeys: String, CodingKey {
        case id, title, severity, resource, node, active, reason
        case initialSeverity = "initial_severity"
        case groupID = "group_id"
        case startedAtMs = "started_at_ms"
        case suggestedGroupID = "suggested_group_id"
    }
}

/// A page that would have been sent. Nothing was.
public struct ReplayPage: Codable, Hashable, Sendable {
    public var groupID: String
    /// The alert that made it necessary, when there was a single one.
    public var alertID: String?
    public var atMs: Int64
    public var reason: String
    public var severity: IncidentSeverity
    public var `repeat`: Bool

    enum CodingKeys: String, CodingKey {
        case reason, severity, `repeat`
        case groupID = "group_id"
        case alertID = "alert_id"
        case atMs = "at_ms"
    }
}

/// Something that happened to an alert after it arrived.
public struct ReplayChange: Codable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case acknowledged, cleared, resumed, severity
        /// Sent by a newer server.
        case other(String)
    }

    public var atMs: Int64
    public var groupID: String
    public var alertID: String
    public var rawKind: String
    /// The severity of the alert from then on.
    public var severity: IncidentSeverity

    public var kind: Kind {
        switch rawKind {
        case "ack": .acknowledged
        case "clear": .cleared
        case "resume": .resumed
        case "severity": .severity
        default: .other(rawKind)
        }
    }

    enum CodingKeys: String, CodingKey {
        case severity
        case rawKind = "kind"
        case atMs = "at_ms"
        case groupID = "group_id"
        case alertID = "alert_id"
    }
}
