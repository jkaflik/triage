import Foundation

/// Reference to supporting material that stays on the local network (camera, snapshot, alert).
public struct EvidenceRef: Codable, Hashable, Sendable, Identifiable {
    public var kind: String
    public var id: String
    public var label: String
    /// Server-relative path such as `/sources/frigate/...`. Never an external URL.
    public var localPath: String

    enum CodingKeys: String, CodingKey {
        case kind, id, label
        case localPath = "local_path"
    }

    public init(kind: String, id: String, label: String, localPath: String = "") {
        self.kind = kind
        self.id = id
        self.label = label
        self.localPath = localPath
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        id = try c.decode(String.self, forKey: .id)
        label = try c.value(.label, default: "")
        localPath = try c.value(.localPath, default: "")
    }
}

public struct Incident: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var sourceType: String
    public var sourceID: String
    public var correlationKey: String
    public var title: String
    public var summary: String
    public var severity: IncidentSeverity
    public var status: IncidentStatus
    public var activityState: ActivityState
    public var requiresAck: Bool
    public var isTest: Bool
    public var dryRun: Bool
    public var autoResolveOnClear: Bool
    public var timeScale: Int
    public var escalationPathID: String?
    public var routingRuleID: String?
    public var graceUntilMs: Int64?
    public var attributes: [String: String]
    public var evidenceRefs: [EvidenceRef]
    public var signalCount: Int
    public var createdAtMs: Int64
    public var updatedAtMs: Int64
    public var lastSignalAtMs: Int64
    public var ackedAtMs: Int64?
    public var ackedBy: String?
    public var closedAtMs: Int64?
    public var closedBy: String?

    enum CodingKeys: String, CodingKey {
        case id, title, summary, severity, status, attributes
        case sourceType = "source_type"
        case sourceID = "source_id"
        case correlationKey = "correlation_key"
        case activityState = "activity_state"
        case requiresAck = "requires_ack"
        case isTest = "is_test"
        case dryRun = "dry_run"
        case autoResolveOnClear = "auto_resolve_on_clear"
        case timeScale = "time_scale"
        case escalationPathID = "escalation_path_id"
        case routingRuleID = "routing_rule_id"
        case graceUntilMs = "grace_until_ms"
        case evidenceRefs = "evidence_refs"
        case signalCount = "signal_count"
        case createdAtMs = "created_at_ms"
        case updatedAtMs = "updated_at_ms"
        case lastSignalAtMs = "last_signal_at_ms"
        case ackedAtMs = "acked_at_ms"
        case ackedBy = "acked_by"
        case closedAtMs = "closed_at_ms"
        case closedBy = "closed_by"
    }

    public init(
        id: String,
        sourceType: String,
        sourceID: String = "",
        correlationKey: String = "",
        title: String,
        summary: String = "",
        severity: IncidentSeverity,
        status: IncidentStatus = .new,
        activityState: ActivityState = .live,
        requiresAck: Bool = true,
        isTest: Bool = false,
        dryRun: Bool = false,
        autoResolveOnClear: Bool = false,
        timeScale: Int = 1,
        escalationPathID: String? = nil,
        routingRuleID: String? = nil,
        graceUntilMs: Int64? = nil,
        attributes: [String: String] = [:],
        evidenceRefs: [EvidenceRef] = [],
        signalCount: Int = 1,
        createdAtMs: Int64,
        updatedAtMs: Int64? = nil,
        lastSignalAtMs: Int64? = nil,
        ackedAtMs: Int64? = nil,
        ackedBy: String? = nil,
        closedAtMs: Int64? = nil,
        closedBy: String? = nil
    ) {
        self.id = id
        self.sourceType = sourceType
        self.sourceID = sourceID
        self.correlationKey = correlationKey
        self.title = title
        self.summary = summary
        self.severity = severity
        self.status = status
        self.activityState = activityState
        self.requiresAck = requiresAck
        self.isTest = isTest
        self.dryRun = dryRun
        self.autoResolveOnClear = autoResolveOnClear
        self.timeScale = timeScale
        self.escalationPathID = escalationPathID
        self.routingRuleID = routingRuleID
        self.graceUntilMs = graceUntilMs
        self.attributes = attributes
        self.evidenceRefs = evidenceRefs
        self.signalCount = signalCount
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs ?? createdAtMs
        self.lastSignalAtMs = lastSignalAtMs ?? createdAtMs
        self.ackedAtMs = ackedAtMs
        self.ackedBy = ackedBy
        self.closedAtMs = closedAtMs
        self.closedBy = closedBy
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let created = try c.decode(Int64.self, forKey: .createdAtMs)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            sourceType: try c.decode(String.self, forKey: .sourceType),
            sourceID: try c.value(.sourceID, default: ""),
            correlationKey: try c.value(.correlationKey, default: ""),
            title: try c.decode(String.self, forKey: .title),
            summary: try c.value(.summary, default: ""),
            severity: try c.decode(IncidentSeverity.self, forKey: .severity),
            status: try c.decode(IncidentStatus.self, forKey: .status),
            activityState: try c.value(.activityState, default: .unknown),
            requiresAck: try c.value(.requiresAck, default: true),
            isTest: try c.value(.isTest, default: false),
            dryRun: try c.value(.dryRun, default: false),
            autoResolveOnClear: try c.value(.autoResolveOnClear, default: false),
            timeScale: try c.value(.timeScale, default: 1),
            escalationPathID: try c.decodeIfPresent(String.self, forKey: .escalationPathID),
            routingRuleID: try c.decodeIfPresent(String.self, forKey: .routingRuleID),
            graceUntilMs: try c.decodeIfPresent(Int64.self, forKey: .graceUntilMs),
            attributes: try c.value(.attributes, default: [:]),
            evidenceRefs: try c.value(.evidenceRefs, default: []),
            signalCount: try c.value(.signalCount, default: 1),
            createdAtMs: created,
            updatedAtMs: try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs),
            lastSignalAtMs: try c.decodeIfPresent(Int64.self, forKey: .lastSignalAtMs),
            ackedAtMs: try c.decodeIfPresent(Int64.self, forKey: .ackedAtMs),
            ackedBy: try c.decodeIfPresent(String.self, forKey: .ackedBy),
            closedAtMs: try c.decodeIfPresent(Int64.self, forKey: .closedAtMs),
            closedBy: try c.decodeIfPresent(String.self, forKey: .closedBy)
        )
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
    public var updatedAt: Date { Date(epochMilliseconds: updatedAtMs) }
    public var lastSignalAt: Date { Date(epochMilliseconds: lastSignalAtMs) }
    public var ackedAt: Date? { ackedAtMs.map(Date.init(epochMilliseconds:)) }
    public var closedAt: Date? { closedAtMs.map(Date.init(epochMilliseconds:)) }
    public var isActive: Bool { !status.isTerminal }
    /// Nobody has responded yet. An unknown status counts, because hiding it could hide an emergency.
    /// Nobody has to respond to an alert that its group covers, or to a problem that is over.
    public var needsResponse: Bool { (status == .new || status == .unknown) && !group.isSilent && !hasRecovered }

    static let alertmanagerSource = "alertmanager"
    /// Only these have an alert behind them that can be silenced.
    public var isAlertmanager: Bool { sourceType == Self.alertmanagerSource }
}

public struct IncidentEvent: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var incidentID: String
    public var eventType: String
    public var actor: String
    public var message: String
    /// Raw JSON document as recorded by the server.
    public var payloadJSON: String
    public var createdAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, actor, message
        case incidentID = "incident_id"
        case eventType = "event_type"
        case payloadJSON = "payload_json"
        case createdAtMs = "created_at_ms"
    }

    public init(
        id: String, incidentID: String, eventType: String, actor: String,
        message: String, payloadJSON: String = "{}", createdAtMs: Int64
    ) {
        self.id = id
        self.incidentID = incidentID
        self.eventType = eventType
        self.actor = actor
        self.message = message
        self.payloadJSON = payloadJSON
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        incidentID = try c.decode(String.self, forKey: .incidentID)
        eventType = try c.decode(String.self, forKey: .eventType)
        actor = try c.value(.actor, default: "")
        message = try c.value(.message, default: "")
        payloadJSON = try c.value(.payloadJSON, default: "{}")
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
}

/// The number people see for a zero-based step index, whatever number a server or a push claims.
public struct StepNumber: RawRepresentable, Hashable, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = min(max(rawValue, 1), 1000) }
    public init(index: Int) { self.init(rawValue: min(max(index, 0), 999) + 1) }
}

public struct EscalationRun: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var incidentID: String
    public var escalationPathID: String
    public var status: EscalationRunStatus
    /// Zero-based index of the next step to execute.
    public var currentStepIndex: Int
    public var nextStepDueAtMs: Int64?
    public var startedAtMs: Int64
    public var updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, status
        case incidentID = "incident_id"
        case escalationPathID = "escalation_path_id"
        case currentStepIndex = "current_step_index"
        case nextStepDueAtMs = "next_step_due_at_ms"
        case startedAtMs = "started_at_ms"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        id: String, incidentID: String, escalationPathID: String, status: EscalationRunStatus,
        currentStepIndex: Int = 0, nextStepDueAtMs: Int64? = nil, startedAtMs: Int64, updatedAtMs: Int64
    ) {
        self.id = id
        self.incidentID = incidentID
        self.escalationPathID = escalationPathID
        self.status = status
        self.currentStepIndex = currentStepIndex
        self.nextStepDueAtMs = nextStepDueAtMs
        self.startedAtMs = startedAtMs
        self.updatedAtMs = updatedAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        incidentID = try c.decode(String.self, forKey: .incidentID)
        escalationPathID = try c.decode(String.self, forKey: .escalationPathID)
        status = try c.decode(EscalationRunStatus.self, forKey: .status)
        currentStepIndex = try c.value(.currentStepIndex, default: 0)
        nextStepDueAtMs = try c.decodeIfPresent(Int64.self, forKey: .nextStepDueAtMs)
        startedAtMs = try c.decode(Int64.self, forKey: .startedAtMs)
        updatedAtMs = try c.decode(Int64.self, forKey: .updatedAtMs)
    }

    public var nextStepNumber: Int { StepNumber(index: currentStepIndex).rawValue }

    /// When the next step fires, or `nil` once escalation has stopped.
    public var nextEscalationAt: Date? {
        guard status.isRunning else { return nil }
        return nextStepDueAtMs.map(Date.init(epochMilliseconds:))
    }
}

public struct DeliveryAttempt: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var incidentID: String
    public var escalationRunID: String
    public var stepIndex: Int
    public var channel: ChannelKind
    public var contactID: String
    public var destination: String
    public var templateID: String
    public var cancelTemplateID: String?
    /// True for a false-alarm cancellation notice.
    public var isCancel: Bool
    public var status: DeliveryStatus
    public var renderedText: String
    public var errorMessage: String
    public var createdAtMs: Int64
    public var deliveredAtMs: Int64?

    enum CodingKeys: String, CodingKey {
        case id, channel, destination, status
        case incidentID = "incident_id"
        case escalationRunID = "escalation_run_id"
        case stepIndex = "step_index"
        case contactID = "contact_id"
        case templateID = "template_id"
        case cancelTemplateID = "cancel_template_id"
        case isCancel = "is_cancel"
        case renderedText = "rendered_text"
        case errorMessage = "error_message"
        case createdAtMs = "created_at_ms"
        case deliveredAtMs = "delivered_at_ms"
    }

    public init(
        id: String, incidentID: String, escalationRunID: String, stepIndex: Int, channel: ChannelKind,
        contactID: String, destination: String, templateID: String = "", cancelTemplateID: String? = nil,
        isCancel: Bool = false, status: DeliveryStatus, renderedText: String = "", errorMessage: String = "",
        createdAtMs: Int64, deliveredAtMs: Int64? = nil
    ) {
        self.id = id
        self.incidentID = incidentID
        self.escalationRunID = escalationRunID
        self.stepIndex = stepIndex
        self.channel = channel
        self.contactID = contactID
        self.destination = destination
        self.templateID = templateID
        self.cancelTemplateID = cancelTemplateID
        self.isCancel = isCancel
        self.status = status
        self.renderedText = renderedText
        self.errorMessage = errorMessage
        self.createdAtMs = createdAtMs
        self.deliveredAtMs = deliveredAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        incidentID = try c.decode(String.self, forKey: .incidentID)
        escalationRunID = try c.value(.escalationRunID, default: "")
        stepIndex = try c.value(.stepIndex, default: 0)
        channel = try c.decode(ChannelKind.self, forKey: .channel)
        contactID = try c.value(.contactID, default: "")
        destination = try c.value(.destination, default: "")
        templateID = try c.value(.templateID, default: "")
        cancelTemplateID = try c.decodeIfPresent(String.self, forKey: .cancelTemplateID)
        isCancel = try c.value(.isCancel, default: false)
        status = try c.decode(DeliveryStatus.self, forKey: .status)
        renderedText = try c.value(.renderedText, default: "")
        errorMessage = try c.value(.errorMessage, default: "")
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
        deliveredAtMs = try c.decodeIfPresent(Int64.self, forKey: .deliveredAtMs)
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
    public var deliveredAt: Date? { deliveredAtMs.map { Date(epochMilliseconds: $0) } }
    public var stepNumber: Int { StepNumber(index: stepIndex).rawValue }

    /// Destination safe to show on screen: an SMS destination with a number in it keeps only the last three
    /// digits.
    public var maskedDestination: String {
        let digits = destination.filter(\.isNumber)
        guard channel == .hardwareSms, digits.count > 3 else { return destination }
        return "••• \(digits.suffix(3))"
    }
}

public struct IncidentDetail: Codable, Hashable, Sendable {
    public var incident: Incident
    public var escalationRun: EscalationRun?
    public var deliveryAttempts: [DeliveryAttempt]

    enum CodingKeys: String, CodingKey {
        case incident
        case escalationRun = "escalation_run"
        case deliveryAttempts = "delivery_attempts"
    }

    public init(incident: Incident, escalationRun: EscalationRun? = nil, deliveryAttempts: [DeliveryAttempt] = []) {
        self.incident = incident
        self.escalationRun = escalationRun
        self.deliveryAttempts = deliveryAttempts
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        incident = try c.decode(Incident.self, forKey: .incident)
        escalationRun = try c.decodeIfPresent(EscalationRun.self, forKey: .escalationRun)
        deliveryAttempts = try c.value(.deliveryAttempts, default: [])
    }
}

/// Result of marking a false alarm, including how many recipients were told to stand down.
public struct FalseAlarmResult: Codable, Hashable, Sendable {
    public var incident: Incident
    public var cancelsDispatched: Int

    enum CodingKeys: String, CodingKey {
        case incident
        case cancelsDispatched = "cancels_dispatched"
    }

    public init(incident: Incident, cancelsDispatched: Int) {
        self.incident = incident
        self.cancelsDispatched = cancelsDispatched
    }
}
