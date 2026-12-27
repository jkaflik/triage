import Foundation

public enum IncidentSeverity: String, Codable, Sendable, CaseIterable {
    case info
    case warning
    case high
    case critical
}

public enum IncidentState: String, Codable, Sendable, CaseIterable {
    case new
    case escalating
    case acknowledged
    case falseAlarm = "false_alarm"
    case resolved

    public var isTerminal: Bool {
        switch self {
        case .falseAlarm, .resolved:
            return true
        case .new, .escalating, .acknowledged:
            return false
        }
    }
}
