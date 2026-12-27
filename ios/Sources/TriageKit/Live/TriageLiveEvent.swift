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
    /// An event this build cannot interpret. Treat it as a hint to refetch.
    case unknown(name: String)

    public init(frame: SSEFrame) {
        func incident(_ make: (Incident) -> Self) -> Self? {
            (try? JSONDecoder().decode(Incident.self, from: Data(frame.data.utf8))).map(make)
        }
        func event(_ make: (IncidentEvent) -> Self) -> Self? {
            (try? JSONDecoder().decode(IncidentEvent.self, from: Data(frame.data.utf8))).map(make)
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
        default: nil
        }
        self = decoded ?? .unknown(name: frame.event)
    }

    /// The new incident state, for events that carry one.
    public var incident: Incident? {
        switch self {
        case .incidentCreated(let i), .incidentUpdated(let i), .incidentAcked(let i),
             .incidentFalseAlarm(let i), .incidentResolved(let i): i
        case .incidentNote, .escalationStep, .cancelDispatched, .unknown: nil
        }
    }

    public var incidentID: String? {
        switch self {
        case .incidentNote(let e), .escalationStep(let e), .cancelDispatched(let e): e.incidentID
        default: incident?.id
        }
    }
}
