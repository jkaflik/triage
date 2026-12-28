import Foundation

/// How tool actions from an AI session are gated.
public enum AiPermissionPolicy: String, TriageWireEnum {
    case readOnly = "ReadOnly"
    case approvalRequired = "ApprovalRequired"
    case unknown = "Unknown"
}

public enum AiSessionStatus: String, TriageWireEnum {
    case idle = "Idle"
    case running = "Running"
    case waitingApproval = "WaitingApproval"
    case error = "Error"
    case closed = "Closed"
    case unknown = "Unknown"
}

public enum AiArtifactKind: String, TriageWireEnum {
    case brief = "Brief"
    case postmortem = "Postmortem"
    case correlation = "Correlation"
    case snapshotAnalysis = "SnapshotAnalysis"
    case unknown = "Unknown"
}

public enum AiArtifactStatus: String, TriageWireEnum {
    case pending = "Pending"
    case running = "Running"
    case ready = "Ready"
    case failed = "Failed"
    case unknown = "Unknown"
}

public enum AiApprovalKind: String, TriageWireEnum {
    case permission = "Permission"
    case question = "Question"
    case unknown = "Unknown"
}

public enum AiApprovalStatus: String, TriageWireEnum {
    case pending = "Pending"
    case approved = "Approved"
    case rejected = "Rejected"
    case answered = "Answered"
    case expired = "Expired"
    case unknown = "Unknown"
}

/// The Triage backend's AI conversation for one incident.
public struct IncidentAiSession: Codable, Hashable, Sendable {
    public var incidentID: String
    public var aiProfileID: String
    public var opencodeSessionID: String
    public var status: AiSessionStatus
    public var lastError: String
    public var sessionGeneration: Int64
    public var createdAtMs: Int64
    public var updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case status
        case incidentID = "incident_id"
        case aiProfileID = "ai_profile_id"
        case opencodeSessionID = "opencode_session_id"
        case lastError = "last_error"
        case sessionGeneration = "session_generation"
        case createdAtMs = "created_at_ms"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        incidentID: String, aiProfileID: String = "", opencodeSessionID: String = "",
        status: AiSessionStatus = .idle, lastError: String = "", sessionGeneration: Int64 = 0,
        createdAtMs: Int64 = 0, updatedAtMs: Int64? = nil
    ) {
        self.incidentID = incidentID
        self.aiProfileID = aiProfileID
        self.opencodeSessionID = opencodeSessionID
        self.status = status
        self.lastError = lastError
        self.sessionGeneration = sessionGeneration
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs ?? createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let created = try c.value(.createdAtMs, default: Int64(0))
        self.init(
            incidentID: try c.value(.incidentID, default: ""),
            aiProfileID: try c.value(.aiProfileID, default: ""),
            opencodeSessionID: try c.value(.opencodeSessionID, default: ""),
            status: try c.value(.status, default: .unknown),
            lastError: try c.value(.lastError, default: ""),
            sessionGeneration: try c.value(.sessionGeneration, default: Int64(0)),
            createdAtMs: created,
            updatedAtMs: try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs)
        )
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
    public var updatedAt: Date { Date(epochMilliseconds: updatedAtMs) }
}

/// Generated AI output for an incident, such as a brief or postmortem.
public struct AiArtifact: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var incidentID: String
    public var kind: AiArtifactKind
    public var status: AiArtifactStatus
    public var contentMarkdown: String
    /// Raw JSON document as recorded by the server.
    public var structuredJSON: String
    public var opencodeSessionID: String
    public var error: String
    public var createdAtMs: Int64
    public var updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, kind, status, error
        case incidentID = "incident_id"
        case contentMarkdown = "content_markdown"
        case structuredJSON = "structured_json"
        case opencodeSessionID = "opencode_session_id"
        case createdAtMs = "created_at_ms"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        id: String, incidentID: String = "", kind: AiArtifactKind, status: AiArtifactStatus = .pending,
        contentMarkdown: String = "", structuredJSON: String = "{}", opencodeSessionID: String = "",
        error: String = "", createdAtMs: Int64 = 0, updatedAtMs: Int64? = nil
    ) {
        self.id = id
        self.incidentID = incidentID
        self.kind = kind
        self.status = status
        self.contentMarkdown = contentMarkdown
        self.structuredJSON = structuredJSON
        self.opencodeSessionID = opencodeSessionID
        self.error = error
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs ?? createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let created = try c.value(.createdAtMs, default: Int64(0))
        self.init(
            id: try c.decode(String.self, forKey: .id),
            incidentID: try c.value(.incidentID, default: ""),
            kind: try c.value(.kind, default: .unknown),
            status: try c.value(.status, default: .pending),
            contentMarkdown: try c.value(.contentMarkdown, default: ""),
            structuredJSON: try c.value(.structuredJSON, default: "{}"),
            opencodeSessionID: try c.value(.opencodeSessionID, default: ""),
            error: try c.value(.error, default: ""),
            createdAtMs: created,
            updatedAtMs: try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs)
        )
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
    public var updatedAt: Date { Date(epochMilliseconds: updatedAtMs) }
}

/// A permission request or question waiting for a responder's decision.
public struct AiPendingApproval: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var incidentID: String
    public var opencodeSessionID: String
    public var opencodeRequestID: String
    public var kind: AiApprovalKind
    public var title: String
    /// Raw JSON document with the request detail.
    public var detailJSON: String
    public var status: AiApprovalStatus
    public var resolvedBy: String
    /// Raw JSON document with the responder's decision.
    public var resolutionJSON: String
    public var createdAtMs: Int64
    public var updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, kind, title, status
        case incidentID = "incident_id"
        case opencodeSessionID = "opencode_session_id"
        case opencodeRequestID = "opencode_request_id"
        case detailJSON = "detail_json"
        case resolvedBy = "resolved_by"
        case resolutionJSON = "resolution_json"
        case createdAtMs = "created_at_ms"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        id: String, incidentID: String = "", opencodeSessionID: String = "", opencodeRequestID: String = "",
        kind: AiApprovalKind, title: String = "", detailJSON: String = "{}", status: AiApprovalStatus = .pending,
        resolvedBy: String = "", resolutionJSON: String = "{}", createdAtMs: Int64 = 0, updatedAtMs: Int64? = nil
    ) {
        self.id = id
        self.incidentID = incidentID
        self.opencodeSessionID = opencodeSessionID
        self.opencodeRequestID = opencodeRequestID
        self.kind = kind
        self.title = title
        self.detailJSON = detailJSON
        self.status = status
        self.resolvedBy = resolvedBy
        self.resolutionJSON = resolutionJSON
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs ?? createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let created = try c.value(.createdAtMs, default: Int64(0))
        self.init(
            id: try c.decode(String.self, forKey: .id),
            incidentID: try c.value(.incidentID, default: ""),
            opencodeSessionID: try c.value(.opencodeSessionID, default: ""),
            opencodeRequestID: try c.value(.opencodeRequestID, default: ""),
            kind: try c.value(.kind, default: .unknown),
            title: try c.value(.title, default: ""),
            detailJSON: try c.value(.detailJSON, default: "{}"),
            status: try c.value(.status, default: .pending),
            resolvedBy: try c.value(.resolvedBy, default: ""),
            resolutionJSON: try c.value(.resolutionJSON, default: "{}"),
            createdAtMs: created,
            updatedAtMs: try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs)
        )
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
    public var updatedAt: Date { Date(epochMilliseconds: updatedAtMs) }
}

/// One turn in the AI conversation, as projected by the Triage backend.
public struct OpenCodeMessage: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var role: String
    public var text: String
    public var createdAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, role, text
        case createdAtMs = "created_at_ms"
    }

    public init(id: String, role: String = "", text: String = "", createdAtMs: Int64 = 0) {
        self.id = id
        self.role = role
        self.text = text
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            role: try c.value(.role, default: ""),
            text: try c.value(.text, default: ""),
            createdAtMs: try c.value(.createdAtMs, default: Int64(0))
        )
    }

    public var createdAt: Date { Date(epochMilliseconds: createdAtMs) }
}

/// AI brief availability for an incident.
public struct IncidentAiBriefView: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var autoInvestigate: Bool
    public var profileID: String
    public var brief: AiArtifact?
    public var snapshotAnalysis: AiArtifact?
    public var postmortem: AiArtifact?

    enum CodingKeys: String, CodingKey {
        case enabled, brief, postmortem
        case autoInvestigate = "auto_investigate"
        case profileID = "profile_id"
        case snapshotAnalysis = "snapshot_analysis"
    }

    public init(
        enabled: Bool = false, autoInvestigate: Bool = false, profileID: String = "",
        brief: AiArtifact? = nil, snapshotAnalysis: AiArtifact? = nil, postmortem: AiArtifact? = nil
    ) {
        self.enabled = enabled
        self.autoInvestigate = autoInvestigate
        self.profileID = profileID
        self.brief = brief
        self.snapshotAnalysis = snapshotAnalysis
        self.postmortem = postmortem
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            enabled: try c.value(.enabled, default: false),
            autoInvestigate: try c.value(.autoInvestigate, default: false),
            profileID: try c.value(.profileID, default: ""),
            brief: try c.decodeIfPresent(AiArtifact.self, forKey: .brief),
            snapshotAnalysis: try c.decodeIfPresent(AiArtifact.self, forKey: .snapshotAnalysis),
            postmortem: try c.decodeIfPresent(AiArtifact.self, forKey: .postmortem)
        )
    }
}

/// AI session state, conversation, pending approvals, and artifacts for an incident.
public struct IncidentAiSessionView: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var profileID: String
    public var permissionPolicy: AiPermissionPolicy
    public var session: IncidentAiSession?
    public var messages: [OpenCodeMessage]
    public var pendingApprovals: [AiPendingApproval]
    public var brief: AiArtifact?
    public var postmortem: AiArtifact?
    public var snapshotAnalysis: AiArtifact?

    enum CodingKeys: String, CodingKey {
        case enabled, session, messages, brief, postmortem
        case profileID = "profile_id"
        case permissionPolicy = "permission_policy"
        case pendingApprovals = "pending_approvals"
        case snapshotAnalysis = "snapshot_analysis"
    }

    public init(
        enabled: Bool = false, profileID: String = "", permissionPolicy: AiPermissionPolicy = .readOnly,
        session: IncidentAiSession? = nil, messages: [OpenCodeMessage] = [],
        pendingApprovals: [AiPendingApproval] = [], brief: AiArtifact? = nil,
        postmortem: AiArtifact? = nil, snapshotAnalysis: AiArtifact? = nil
    ) {
        self.enabled = enabled
        self.profileID = profileID
        self.permissionPolicy = permissionPolicy
        self.session = session
        self.messages = messages
        self.pendingApprovals = pendingApprovals
        self.brief = brief
        self.postmortem = postmortem
        self.snapshotAnalysis = snapshotAnalysis
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            enabled: try c.value(.enabled, default: false),
            profileID: try c.value(.profileID, default: ""),
            permissionPolicy: try c.value(.permissionPolicy, default: .readOnly),
            session: try c.decodeIfPresent(IncidentAiSession.self, forKey: .session),
            messages: try c.value(.messages, default: []),
            pendingApprovals: try c.value(.pendingApprovals, default: []),
            brief: try c.decodeIfPresent(AiArtifact.self, forKey: .brief),
            postmortem: try c.decodeIfPresent(AiArtifact.self, forKey: .postmortem),
            snapshotAnalysis: try c.decodeIfPresent(AiArtifact.self, forKey: .snapshotAnalysis)
        )
    }
}

/// Acknowledgement that the backend accepted a prompt for the AI session.
public struct AiPromptAck: Codable, Hashable, Sendable {
    public var accepted: Bool
    public var messageID: String
    public var text: String

    enum CodingKeys: String, CodingKey {
        case accepted, text
        case messageID = "message_id"
    }

    public init(accepted: Bool, messageID: String = "", text: String = "") {
        self.accepted = accepted
        self.messageID = messageID
        self.text = text
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            accepted: try c.value(.accepted, default: false),
            messageID: try c.value(.messageID, default: ""),
            text: try c.value(.text, default: "")
        )
    }
}

public struct IncidentAiPromptResult: Codable, Hashable, Sendable {
    public var session: IncidentAiSession
    public var ack: AiPromptAck
    public var messages: [OpenCodeMessage]
    public var pendingApprovals: [AiPendingApproval]

    enum CodingKeys: String, CodingKey {
        case session, ack, messages
        case pendingApprovals = "pending_approvals"
    }

    public init(
        session: IncidentAiSession, ack: AiPromptAck, messages: [OpenCodeMessage] = [],
        pendingApprovals: [AiPendingApproval] = []
    ) {
        self.session = session
        self.ack = ack
        self.messages = messages
        self.pendingApprovals = pendingApprovals
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            session: try c.decode(IncidentAiSession.self, forKey: .session),
            ack: try c.decode(AiPromptAck.self, forKey: .ack),
            messages: try c.value(.messages, default: []),
            pendingApprovals: try c.value(.pendingApprovals, default: [])
        )
    }
}

public struct IncidentAiAbortResult: Codable, Hashable, Sendable {
    public var aborted: Bool
    public var session: IncidentAiSession?
    public var remoteConfirmed: Bool?
    public var warning: String?

    enum CodingKeys: String, CodingKey {
        case aborted, session, warning
        case remoteConfirmed = "remote_confirmed"
    }

    public init(
        aborted: Bool = false,
        session: IncidentAiSession? = nil,
        remoteConfirmed: Bool? = nil,
        warning: String? = nil
    ) {
        self.aborted = aborted
        self.session = session
        self.remoteConfirmed = remoteConfirmed
        self.warning = warning
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            aborted: try c.value(.aborted, default: false),
            session: try c.decodeIfPresent(IncidentAiSession.self, forKey: .session),
            remoteConfirmed: try c.decodeIfPresent(Bool.self, forKey: .remoteConfirmed),
            warning: try c.decodeIfPresent(String.self, forKey: .warning)
        )
    }
}

public struct IncidentAiResetResult: Codable, Hashable, Sendable {
    public var reset: Bool
    public var expiredApprovals: Int
    public var remoteConfirmed: Bool?
    public var warning: String?

    enum CodingKeys: String, CodingKey {
        case reset, warning
        case expiredApprovals = "expired_approvals"
        case remoteConfirmed = "remote_confirmed"
    }

    public init(
        reset: Bool = false,
        expiredApprovals: Int = 0,
        remoteConfirmed: Bool? = nil,
        warning: String? = nil
    ) {
        self.reset = reset
        self.expiredApprovals = expiredApprovals
        self.remoteConfirmed = remoteConfirmed
        self.warning = warning
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            reset: try c.value(.reset, default: false),
            expiredApprovals: try c.value(.expiredApprovals, default: 0),
            remoteConfirmed: try c.decodeIfPresent(Bool.self, forKey: .remoteConfirmed),
            warning: try c.decodeIfPresent(String.self, forKey: .warning)
        )
    }
}

// MARK: - Live event payloads

public struct AiBriefUpdatedPayload: Codable, Hashable, Sendable {
    public var incidentID: String
    public var artifact: AiArtifact

    enum CodingKeys: String, CodingKey {
        case artifact
        case incidentID = "incident_id"
    }

    public init(incidentID: String, artifact: AiArtifact) {
        self.incidentID = incidentID
        self.artifact = artifact
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            incidentID: try c.decode(String.self, forKey: .incidentID),
            artifact: try c.decode(AiArtifact.self, forKey: .artifact)
        )
    }
}

public struct AiSessionStatusPayload: Codable, Hashable, Sendable {
    public var incidentID: String
    public var session: IncidentAiSession

    enum CodingKeys: String, CodingKey {
        case session
        case incidentID = "incident_id"
    }

    public init(incidentID: String, session: IncidentAiSession) {
        self.incidentID = incidentID
        self.session = session
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            incidentID: try c.decode(String.self, forKey: .incidentID),
            session: try c.decode(IncidentAiSession.self, forKey: .session)
        )
    }
}

public struct AiMessageDeltaPayload: Codable, Hashable, Sendable {
    public var incidentID: String
    public var sessionID: String
    public var sessionGeneration: Int64
    public var delta: String
    public var role: String

    enum CodingKeys: String, CodingKey {
        case delta, role
        case incidentID = "incident_id"
        case sessionID = "session_id"
        case sessionGeneration = "session_generation"
    }

    public init(
        incidentID: String,
        sessionID: String = "",
        sessionGeneration: Int64 = 0,
        delta: String = "",
        role: String = ""
    ) {
        self.incidentID = incidentID
        self.sessionID = sessionID
        self.sessionGeneration = sessionGeneration
        self.delta = delta
        self.role = role
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            incidentID: try c.decode(String.self, forKey: .incidentID),
            sessionID: try c.value(.sessionID, default: ""),
            sessionGeneration: try c.value(.sessionGeneration, default: Int64(0)),
            delta: try c.value(.delta, default: ""),
            role: try c.value(.role, default: "")
        )
    }
}

public struct AiApprovalEventPayload: Codable, Hashable, Sendable {
    public var incidentID: String
    public var approval: AiPendingApproval

    enum CodingKeys: String, CodingKey {
        case approval
        case incidentID = "incident_id"
    }

    public init(incidentID: String, approval: AiPendingApproval) {
        self.incidentID = incidentID
        self.approval = approval
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            incidentID: try c.decode(String.self, forKey: .incidentID),
            approval: try c.decode(AiPendingApproval.self, forKey: .approval)
        )
    }
}
