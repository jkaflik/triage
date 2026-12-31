import Foundation

/// What the server knows about alerts that share a cause. It travels in reserved attributes of an incident.
public struct IncidentGroup: Hashable, Sendable {
    /// Main incident of the group this alert belongs to.
    public var rootID: String?
    /// The main incident pages for this alert, so the alert has no paging of its own.
    public var isSilent: Bool
    /// Whether other alerts can belong to this incident.
    public var isCause: Bool
    /// Silent alerts behind this incident: all of them, and those still firing.
    public var total: Int
    public var active: Int
}

extension Incident {
    private static let reservedPrefix = "triage."

    public var group: IncidentGroup {
        func value(_ key: String) -> String? {
            attributes[Self.reservedPrefix + "group_" + key].flatMap { $0.isEmpty ? nil : $0 }
        }
        return IncidentGroup(
            rootID: value("id"),
            isSilent: value("silent") == "1",
            isCause: value("role") == "cause",
            total: value("total").flatMap(Int.init) ?? 0,
            active: value("active").flatMap(Int.init) ?? 0
        )
    }

    /// The source reported the end of the problem, so paging has stopped, although nobody closed the incident.
    ///
    /// Same rule as on the server: a cleared camera alert keeps paging, because only the person left the frame.
    public var hasRecovered: Bool {
        let reportsRecovery = isAlertmanager || sourceType == "clickhouse" || attributes["monitor_id"] != nil
        return reportsRecovery && activityState == .quiet && group.active == 0
    }

    /// Attributes from the source, without the server's own bookkeeping.
    public var sourceAttributes: [String: String] {
        attributes.filter { !$0.key.hasPrefix(Self.reservedPrefix) }
    }
}
