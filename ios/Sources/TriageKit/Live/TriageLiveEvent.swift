import Foundation

/// A typed event from `GET /events`.
public enum TriageLiveEvent: Hashable, Sendable {
    case incidentCreated(Incident)
    case incidentUpdated(Incident)
    case incidentAcked(Incident)
    case incidentFalseAlarm(Incident)
    case incidentResolved(Incident)
    case incidentNote(IncidentEvent)
    case escalationStep(IncidentEvent)
    case cancelDispatched(IncidentEvent)
    case aiBriefUpdated(AiBriefUpdatedPayload)
    case aiSessionStatus(AiSessionStatusPayload)
    case aiMessageDelta(AiMessageDeltaPayload)
    case aiApprovalRequested(AiApprovalEventPayload)
    case aiApprovalResolved(AiApprovalEventPayload)
    /// An event this build cannot interpret. Treat it as a hint to refetch.
    case unknown(name: String)

    public init(frame: SSEFrame) {
        func incident(_ make: (Incident) -> Self) -> Self? {
            (try? JSONDecoder().decode(Incident.self, from: Data(frame.data.utf8))).map(make)
        }
        func event(_ make: (IncidentEvent) -> Self) -> Self? {
            (try? JSONDecoder().decode(IncidentEvent.self, from: Data(frame.data.utf8))).map(make)
        }
        func payload<T: Decodable>(_ type: T.Type, _ make: (T) -> Self) -> Self? {
            (try? JSONDecoder().decode(T.self, from: Data(frame.data.utf8))).map(make)
        }
        let decoded: Self? = switch frame.event {
        case "incident.created": incident(Self.incidentCreated)
        case "incident.updated": incident(Self.incidentUpdated)
        case "incident.acked": incident(Self.incidentAcked)
        case "incident.false_alarm": incident(Self.incidentFalseAlarm)
        case "incident.resolved": incident(Self.incidentResolved)
        case "incident.note": event(Self.incidentNote)
        case "escalation.step": event(Self.escalationStep)
        case "incident.cancel_dispatched": event(Self.cancelDispatched)
        case "ai.brief.updated": payload(AiBriefUpdatedPayload.self, Self.aiBriefUpdated)
        case "ai.session.status": payload(AiSessionStatusPayload.self, Self.aiSessionStatus)
        case "ai.message.delta": payload(AiMessageDeltaPayload.self, Self.aiMessageDelta)
        case "ai.approval.requested": payload(AiApprovalEventPayload.self, Self.aiApprovalRequested)
        case "ai.approval.resolved": payload(AiApprovalEventPayload.self, Self.aiApprovalResolved)
        default: nil
        }
        self = decoded ?? .unknown(name: frame.event)
    }

    /// The new incident state, for events that carry one.
    public var incident: Incident? {
        switch self {
        case .incidentCreated(let i), .incidentUpdated(let i), .incidentAcked(let i),
             .incidentFalseAlarm(let i), .incidentResolved(let i): i
        case .incidentNote, .escalationStep, .cancelDispatched,
             .aiBriefUpdated, .aiSessionStatus, .aiMessageDelta, .aiApprovalRequested, .aiApprovalResolved,
             .unknown: nil
        }
    }

    public var incidentID: String? {
        switch self {
        case .incidentNote(let e), .escalationStep(let e), .cancelDispatched(let e): e.incidentID
        case .aiBriefUpdated(let p): p.incidentID
        case .aiSessionStatus(let p): p.incidentID
        case .aiMessageDelta(let p): p.incidentID
        case .aiApprovalRequested(let p), .aiApprovalResolved(let p): p.incidentID
        default: incident?.id
        }
    }
}
