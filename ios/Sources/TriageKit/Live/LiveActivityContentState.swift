import Foundation

/// Dynamic state of an incident Live Activity.
///
/// The keys are the ones the `triage-server` APNs push payload lets through. The next escalation travels in Unix seconds: ActivityKit
/// decodes push updates with a default `JSONDecoder`, which would read a `Date` as seconds since 2001.
public struct LiveActivityContentState: Codable, Hashable, Sendable {
    public var status: IncidentStatus
    public var activityState: ActivityState
    public var nextEscalationAt: Date?
    public var currentStepIndex: Int
    public var severity: IncidentSeverity
    public var isTest: Bool

    enum CodingKeys: String, CodingKey {
        case status, severity
        case activityState = "activity_state"
        case nextEscalationAt = "next_escalation_unix"
        case currentStepIndex = "current_step"
        case isTest = "is_test"
    }

    public init(
        status: IncidentStatus, activityState: ActivityState, nextEscalationAt: Date?,
        currentStepIndex: Int, severity: IncidentSeverity, isTest: Bool
    ) {
        self.status = status
        self.activityState = activityState
        self.nextEscalationAt = nextEscalationAt
        self.currentStepIndex = StepNumber(index: currentStepIndex).rawValue - 1
        self.severity = severity
        self.isTest = isTest
    }

    public init(incident: Incident, run: EscalationRun?) {
        self.init(
            status: incident.status,
            activityState: incident.activityState,
            nextEscalationAt: incident.status == .new ? run?.nextEscalationAt : nil,
            currentStepIndex: run?.currentStepIndex ?? 0,
            severity: incident.severity,
            isTest: incident.isTest
        )
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            status: try c.decode(IncidentStatus.self, forKey: .status),
            activityState: try c.value(.activityState, default: .unknown),
            nextEscalationAt: try c.decodeIfPresent(Double.self, forKey: .nextEscalationAt)
                .flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0) : nil },
            currentStepIndex: try c.value(.currentStepIndex, default: 0),
            severity: try c.value(.severity, default: .unknown),
            isTest: try c.value(.isTest, default: false)
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(status, forKey: .status)
        try c.encode(activityState, forKey: .activityState)
        try c.encodeIfPresent(nextEscalationAt?.timeIntervalSince1970, forKey: .nextEscalationAt)
        try c.encode(currentStepIndex, forKey: .currentStepIndex)
        try c.encode(severity, forKey: .severity)
        try c.encode(isTest, forKey: .isTest)
    }

    /// Time left until the next escalation, or `nil` once it is due. Takes a single `now`, because reading
    /// the clock twice around the deadline would build a range that ends before it starts, and crash.
    public func countdown(at now: Date) -> ClosedRange<Date>? {
        guard shouldBeVisible, let deadline = nextEscalationAt, deadline > now else { return nil }
        return now...deadline
    }

    /// A Live Activity exists only while someone still has to respond.
    public var shouldBeVisible: Bool { status == .new || status == .unknown }
}

/// Static identity of an incident Live Activity. Text only, like every payload that leaves the server.
///
/// The Lock Screen is readable by anyone, so the title is sanitized here, whether it comes from the app or
/// from a push.
public struct TriageIncidentActivityAttributes: Codable, Hashable, Sendable {
    public let incidentID: String
    public let title: String
    public let sourceType: String
    /// Whose activity this is, so that its button cannot act for another account.
    public let origin: IncidentOrigin

    enum CodingKeys: String, CodingKey {
        case title
        case incidentID = "incident_id"
        case sourceType = "source_type"
    }

    public init(incidentID: String, title: String, sourceType: String, origin: IncidentOrigin = IncidentOrigin()) {
        self.origin = origin
        self.incidentID = incidentID
        self.title = DisplayText.sanitize(title, limit: 80, fallback: L("Incident"))
        self.sourceType = DisplayText.sanitize(sourceType, limit: 32)
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let origin = try decoder.container(keyedBy: IncidentOrigin.CodingKeys.self)
        self.init(
            incidentID: try c.decode(String.self, forKey: .incidentID),
            title: try c.value(.title, default: ""), sourceType: try c.value(.sourceType, default: ""),
            origin: IncidentOrigin(
                accountID: try origin.decodeIfPresent(String.self, forKey: .accountID),
                deviceID: try origin.decodeIfPresent(String.self, forKey: .deviceID),
                serverOrigin: try origin.decodeIfPresent(String.self, forKey: .serverOrigin)
            )
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(incidentID, forKey: .incidentID)
        try c.encode(title, forKey: .title)
        try c.encode(sourceType, forKey: .sourceType)
        var o = encoder.container(keyedBy: IncidentOrigin.CodingKeys.self)
        try o.encodeIfPresent(origin.accountID, forKey: .accountID)
        try o.encodeIfPresent(origin.deviceID, forKey: .deviceID)
        try o.encodeIfPresent(origin.serverOrigin, forKey: .serverOrigin)
    }

    public init(incident: Incident, account: LocalAccount?) {
        self.init(
            incidentID: incident.id, title: incident.title, sourceType: incident.sourceType,
            origin: account?.origin ?? IncidentOrigin()
        )
    }
}

#if canImport(ActivityKit) && os(iOS)
import ActivityKit

extension TriageIncidentActivityAttributes: ActivityAttributes {
    public typealias ContentState = LiveActivityContentState
}
#endif
