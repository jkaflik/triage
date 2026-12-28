import Foundation
import Testing
@testable import TriageKit

private enum AiFixtures {
    static let session = #"""
    {"incident_id":"inc_1","ai_profile_id":"prof-1","opencode_session_id":"oc-sess-1","status":"WaitingApproval","last_error":"","created_at_ms":1700000000000,"updated_at_ms":1700000001000}
    """#

    static let brief = #"""
    {"id":"art_brief","incident_id":"inc_1","kind":"Brief","status":"Ready","content_markdown":"## Summary\nLikely a courier.","structured_json":"{\"confidence\":0.82}","opencode_session_id":"oc-sess-1","error":"","created_at_ms":1700000002000,"updated_at_ms":1700000003000}
    """#

    static let snapshotAnalysis = #"""
    {"id":"art_snap","incident_id":"inc_1","kind":"SnapshotAnalysis","status":"Running","content_markdown":"","structured_json":"{}","opencode_session_id":"oc-sess-1","error":"","created_at_ms":1700000002100,"updated_at_ms":1700000002200}
    """#

    static let postmortem = #"""
    {"id":"art_pm","incident_id":"inc_1","kind":"Postmortem","status":"Failed","content_markdown":"","structured_json":"{}","opencode_session_id":"oc-sess-1","error":"upstream timeout","created_at_ms":1700000007000,"updated_at_ms":1700000008000}
    """#

    static let approval = #"""
    {"id":"appr_1","incident_id":"inc_1","opencode_session_id":"oc-sess-1","opencode_request_id":"req-1","kind":"Permission","title":"Run diagnostic command?","detail_json":"{\"command\":\"status\"}","status":"Pending","resolved_by":"","resolution_json":"{}","created_at_ms":1700000004000,"updated_at_ms":1700000005000}
    """#

    static let resolvedApproval = #"""
    {"id":"appr_1","incident_id":"inc_1","opencode_session_id":"oc-sess-1","opencode_request_id":"req-1","kind":"Permission","title":"Run diagnostic command?","detail_json":"{\"command\":\"status\"}","status":"Approved","resolved_by":"responder","resolution_json":"{\"approved\":true}","created_at_ms":1700000004000,"updated_at_ms":1700000004500}
    """#

    static let message = #"""
    {"id":"msg_1","role":"assistant","text":"Checking camera status.","created_at_ms":1700000006000}
    """#

    static let ack = #"""
    {"accepted":true,"message_id":"msg_2","text":"What happened?"}
    """#

    static let briefView = #"""
    {"enabled":true,"auto_investigate":true,"profile_id":"prof-1","brief":\#(brief),"snapshot_analysis":\#(snapshotAnalysis),"postmortem":null}
    """#

    static let sessionView = #"""
    {"enabled":true,"profile_id":"prof-1","permission_policy":"ApprovalRequired","session":\#(session),"messages":[\#(message)],"pending_approvals":[\#(approval)],"brief":\#(brief),"postmortem":\#(postmortem),"snapshot_analysis":null}
    """#

    static let promptResult = #"""
    {"session":\#(session),"ack":\#(ack),"messages":[\#(message)],"pending_approvals":[\#(approval)]}
    """#

    static let abortResult = #"""
    {"aborted":true,"session":\#(session)}
    """#

    static let resetResult = #"""
    {"reset":true,"expired_approvals":2}
    """#

    static let briefUpdatedPayload = #"""
    {"incident_id":"inc_1","artifact":\#(brief)}
    """#

    static let sessionStatusPayload = #"""
    {"incident_id":"inc_1","session":\#(session)}
    """#

    static let messageDeltaPayload = #"""
    {"incident_id":"inc_1","session_id":"oc-sess-1","delta":"Checking camera status.","role":"assistant"}
    """#

    static let approvalRequestedPayload = #"""
    {"incident_id":"inc_1","approval":\#(approval)}
    """#

    static let approvalResolvedPayload = #"""
    {"incident_id":"inc_1","approval":\#(resolvedApproval)}
    """#
}

@Suite struct AiModelTests {
    @Test func decodesEnumsFromPascalAndSnakeCaseWithUnknownFallback() throws {
        let policies: [AiPermissionPolicy] = try decode(#"["ReadOnly","approval_required","FuturePolicy"]"#)
        #expect(policies == [.readOnly, .approvalRequired, .unknown])

        let sessionStatuses: [AiSessionStatus] = try decode(#"["Idle","running","waiting_approval","Error","Closed","Future"]"#)
        #expect(sessionStatuses == [.idle, .running, .waitingApproval, .error, .closed, .unknown])

        let artifactKinds: [AiArtifactKind] = try decode(#"["Brief","postmortem","correlation","snapshot_analysis","Future"]"#)
        #expect(artifactKinds == [.brief, .postmortem, .correlation, .snapshotAnalysis, .unknown])

        let artifactStatuses: [AiArtifactStatus] = try decode(#"["Pending","running","Ready","Failed","Future"]"#)
        #expect(artifactStatuses == [.pending, .running, .ready, .failed, .unknown])

        let approvalKinds: [AiApprovalKind] = try decode(#"["Permission","question","Future"]"#)
        #expect(approvalKinds == [.permission, .question, .unknown])

        let approvalStatuses: [AiApprovalStatus] = try decode(#"["Pending","approved","Rejected","Answered","Expired","Future"]"#)
        #expect(approvalStatuses == [.pending, .approved, .rejected, .answered, .expired, .unknown])
    }

    @Test func encodesPascalCaseEnumRawValues() throws {
        #expect(AiPermissionPolicy.approvalRequired.rawValue == "ApprovalRequired")
        #expect(AiSessionStatus.waitingApproval.rawValue == "WaitingApproval")
        #expect(AiArtifactKind.snapshotAnalysis.rawValue == "SnapshotAnalysis")
        #expect(AiArtifactStatus.ready.rawValue == "Ready")
        #expect(AiApprovalKind.permission.rawValue == "Permission")
        #expect(AiApprovalStatus.answered.rawValue == "Answered")

        let encoded = try JSONEncoder().encode([AiArtifactKind.snapshotAnalysis])
        #expect(String(decoding: encoded, as: UTF8.self) == #"["SnapshotAnalysis"]"#)
    }

    @Test func decodesSessionAndArtifactModels() throws {
        let session: IncidentAiSession = try decode(AiFixtures.session)
        #expect(session.incidentID == "inc_1")
        #expect(session.aiProfileID == "prof-1")
        #expect(session.opencodeSessionID == "oc-sess-1")
        #expect(session.status == .waitingApproval)
        #expect(session.lastError == "")
        #expect(session.createdAtMs == 1_700_000_000_000)
        #expect(session.updatedAtMs == 1_700_000_001_000)
        #expect(session.createdAt == Date(timeIntervalSince1970: 1_700_000_000))
        #expect(session.updatedAt == Date(timeIntervalSince1970: 1_700_000_001))

        let artifact: AiArtifact = try decode(AiFixtures.brief)
        #expect(artifact.id == "art_brief")
        #expect(artifact.incidentID == "inc_1")
        #expect(artifact.kind == .brief)
        #expect(artifact.status == .ready)
        #expect(artifact.contentMarkdown == "## Summary\nLikely a courier.")
        #expect(artifact.structuredJSON == #"{"confidence":0.82}"#)
        #expect(artifact.opencodeSessionID == "oc-sess-1")
        #expect(artifact.error == "")
        #expect(artifact.createdAt == Date(timeIntervalSince1970: 1_700_000_002))

        let postmortem: AiArtifact = try decode(AiFixtures.postmortem)
        #expect(postmortem.kind == .postmortem)
        #expect(postmortem.status == .failed)
        #expect(postmortem.error == "upstream timeout")
    }

    @Test func decodesApprovalAndMessageModels() throws {
        let approval: AiPendingApproval = try decode(AiFixtures.approval)
        #expect(approval.id == "appr_1")
        #expect(approval.incidentID == "inc_1")
        #expect(approval.opencodeSessionID == "oc-sess-1")
        #expect(approval.opencodeRequestID == "req-1")
        #expect(approval.kind == .permission)
        #expect(approval.title == "Run diagnostic command?")
        #expect(approval.detailJSON == #"{"command":"status"}"#)
        #expect(approval.status == .pending)
        #expect(approval.resolvedBy == "")
        #expect(approval.resolutionJSON == "{}")
        #expect(approval.updatedAt == Date(timeIntervalSince1970: 1_700_000_005))

        let resolved: AiPendingApproval = try decode(AiFixtures.resolvedApproval)
        #expect(resolved.status == .approved)
        #expect(resolved.resolvedBy == "responder")
        #expect(resolved.resolutionJSON == #"{"approved":true}"#)

        let message: OpenCodeMessage = try decode(AiFixtures.message)
        #expect(message.id == "msg_1")
        #expect(message.role == "assistant")
        #expect(message.text == "Checking camera status.")
        #expect(message.createdAt == Date(timeIntervalSince1970: 1_700_000_006))
    }

    @Test func decodesBriefViewAndSessionView() throws {
        let briefView: IncidentAiBriefView = try decode(AiFixtures.briefView)
        #expect(briefView.enabled)
        #expect(briefView.autoInvestigate)
        #expect(briefView.profileID == "prof-1")
        #expect(briefView.brief?.id == "art_brief")
        #expect(briefView.snapshotAnalysis?.kind == .snapshotAnalysis)
        #expect(briefView.snapshotAnalysis?.status == .running)
        #expect(briefView.postmortem == nil)

        let sessionView: IncidentAiSessionView = try decode(AiFixtures.sessionView)
        #expect(sessionView.enabled)
        #expect(sessionView.profileID == "prof-1")
        #expect(sessionView.permissionPolicy == .approvalRequired)
        #expect(sessionView.session?.status == .waitingApproval)
        #expect(sessionView.messages == [try decode(AiFixtures.message)])
        #expect(sessionView.pendingApprovals == [try decode(AiFixtures.approval)])
        #expect(sessionView.brief?.id == "art_brief")
        #expect(sessionView.postmortem?.error == "upstream timeout")
        #expect(sessionView.snapshotAnalysis == nil)
    }

    @Test func decodesCommandResults() throws {
        let prompt: IncidentAiPromptResult = try decode(AiFixtures.promptResult)
        #expect(prompt.session.incidentID == "inc_1")
        #expect(prompt.ack.accepted)
        #expect(prompt.ack.messageID == "msg_2")
        #expect(prompt.ack.text == "What happened?")
        #expect(prompt.messages.map(\.id) == ["msg_1"])
        #expect(prompt.pendingApprovals.map(\.id) == ["appr_1"])

        let abort: IncidentAiAbortResult = try decode(AiFixtures.abortResult)
        #expect(abort.aborted)
        #expect(abort.session?.opencodeSessionID == "oc-sess-1")

        let emptyAbort: IncidentAiAbortResult = try decode(#"{"aborted":false,"session":null}"#)
        #expect(!emptyAbort.aborted && emptyAbort.session == nil)

        let reset: IncidentAiResetResult = try decode(AiFixtures.resetResult)
        #expect(reset.reset)
        #expect(reset.expiredApprovals == 2)
    }

    @Test func toleratesMissingOptionalAndDefaultedFields() throws {
        let briefView: IncidentAiBriefView = try decode(#"{"enabled":false}"#)
        #expect(briefView == IncidentAiBriefView())

        let sessionView: IncidentAiSessionView = try decode(#"{"permission_policy":"FuturePolicy"}"#)
        #expect(!sessionView.enabled)
        #expect(sessionView.profileID == "")
        #expect(sessionView.permissionPolicy == .unknown)
        #expect(sessionView.session == nil)
        #expect(sessionView.messages.isEmpty)
        #expect(sessionView.pendingApprovals.isEmpty)
        #expect(sessionView.brief == nil && sessionView.postmortem == nil && sessionView.snapshotAnalysis == nil)

        let artifact: AiArtifact = try decode(#"{"id":"art_min","kind":"Brief","created_at_ms":123}"#)
        #expect(artifact.updatedAtMs == 123)
        #expect(artifact.status == .pending)
        #expect(artifact.structuredJSON == "{}")
        #expect(artifact.error == "")

        let message: OpenCodeMessage = try decode(#"{"id":"msg_min"}"#)
        #expect(message.role == "" && message.text == "" && message.createdAtMs == 0)
    }

    @Test func roundTripsThroughJSON() throws {
        func check<T: Codable & Equatable>(_ json: String, _ type: T.Type) throws {
            let value: T = try decode(json)
            #expect(try JSONDecoder().decode(T.self, from: JSONEncoder().encode(value)) == value)
        }
        try check(AiFixtures.session, IncidentAiSession.self)
        try check(AiFixtures.brief, AiArtifact.self)
        try check(AiFixtures.snapshotAnalysis, AiArtifact.self)
        try check(AiFixtures.postmortem, AiArtifact.self)
        try check(AiFixtures.approval, AiPendingApproval.self)
        try check(AiFixtures.resolvedApproval, AiPendingApproval.self)
        try check(AiFixtures.message, OpenCodeMessage.self)
        try check(AiFixtures.briefView, IncidentAiBriefView.self)
        try check(AiFixtures.sessionView, IncidentAiSessionView.self)
        try check(AiFixtures.ack, AiPromptAck.self)
        try check(AiFixtures.promptResult, IncidentAiPromptResult.self)
        try check(AiFixtures.abortResult, IncidentAiAbortResult.self)
        try check(AiFixtures.resetResult, IncidentAiResetResult.self)
        try check(AiFixtures.briefUpdatedPayload, AiBriefUpdatedPayload.self)
        try check(AiFixtures.sessionStatusPayload, AiSessionStatusPayload.self)
        try check(AiFixtures.messageDeltaPayload, AiMessageDeltaPayload.self)
        try check(AiFixtures.approvalRequestedPayload, AiApprovalEventPayload.self)
        try check(AiFixtures.approvalResolvedPayload, AiApprovalEventPayload.self)
    }

    @Test func encodesServerWireKeys() throws {
        let artifact: AiArtifact = try decode(AiFixtures.brief)
        let object = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(artifact)) as? [String: Any])
        #expect(object["kind"] as? String == "Brief")
        #expect(object["status"] as? String == "Ready")
        #expect(object["content_markdown"] as? String == "## Summary\nLikely a courier.")
        #expect(object["structured_json"] as? String == #"{"confidence":0.82}"#)
        #expect(object["opencode_session_id"] as? String == "oc-sess-1")
        #expect(object["updated_at_ms"] as? Int64 == 1_700_000_003_000)
    }
}

@Suite struct AiLiveEventTests {
    private func event(_ name: String, _ data: String) -> TriageLiveEvent {
        TriageLiveEvent(frame: SSEFrame(event: name, data: data))
    }

    @Test func decodesEveryAiEventType() throws {
        let brief = event("ai.brief.updated", AiFixtures.briefUpdatedPayload)
        #expect(brief == .aiBriefUpdated(AiBriefUpdatedPayload(incidentID: "inc_1", artifact: try decode(AiFixtures.brief))))
        #expect(brief.incident == nil)
        #expect(brief.incidentID == "inc_1")

        let status = event("ai.session.status", AiFixtures.sessionStatusPayload)
        #expect(status == .aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: try decode(AiFixtures.session))))
        #expect(status.incident == nil)
        #expect(status.incidentID == "inc_1")

        let delta = event("ai.message.delta", AiFixtures.messageDeltaPayload)
        #expect(delta == .aiMessageDelta(AiMessageDeltaPayload(
            incidentID: "inc_1", sessionID: "oc-sess-1", delta: "Checking camera status.", role: "assistant"
        )))
        #expect(delta.incident == nil)
        #expect(delta.incidentID == "inc_1")

        let requested = event("ai.approval.requested", AiFixtures.approvalRequestedPayload)
        #expect(requested == .aiApprovalRequested(AiApprovalEventPayload(
            incidentID: "inc_1", approval: try decode(AiFixtures.approval)
        )))
        #expect(requested.incident == nil)
        #expect(requested.incidentID == "inc_1")

        let resolved = event("ai.approval.resolved", AiFixtures.approvalResolvedPayload)
        #expect(resolved == .aiApprovalResolved(AiApprovalEventPayload(
            incidentID: "inc_1", approval: try decode(AiFixtures.resolvedApproval)
        )))
        #expect(resolved.incident == nil)
        #expect(resolved.incidentID == "inc_1")
    }

    @Test func parsesAiEventsFromSSEStream() throws {
        var parser = SSEParser()
        let stream = [
            "event: ai.brief.updated", "data: \(AiFixtures.briefUpdatedPayload)", "",
            "event: ai.session.status", "data: \(AiFixtures.sessionStatusPayload)", "",
            "event: ai.message.delta", "data: \(AiFixtures.messageDeltaPayload)", "",
            "event: ai.approval.requested", "data: \(AiFixtures.approvalRequestedPayload)", "",
            "event: ai.approval.resolved", "data: \(AiFixtures.approvalResolvedPayload)", "",
        ].joined(separator: "\n") + "\n"
        let events = try parser.feed(stream).map(TriageLiveEvent.init(frame:))
        #expect(events.count == 5)
        #expect(events.allSatisfy { $0.incidentID == "inc_1" })
        guard events.count == 5 else { return }
        if case .aiBriefUpdated = events[0] {} else { Issue.record("unexpected \(events[0])") }
        if case .aiSessionStatus = events[1] {} else { Issue.record("unexpected \(events[1])") }
        if case .aiMessageDelta = events[2] {} else { Issue.record("unexpected \(events[2])") }
        if case .aiApprovalRequested = events[3] {} else { Issue.record("unexpected \(events[3])") }
        if case .aiApprovalResolved = events[4] {} else { Issue.record("unexpected \(events[4])") }
    }

    @Test func malformedAiPayloadsBecomeUnknown() {
        let malformed = event("ai.message.delta", #"{"incident_id":42}"#)
        #expect(malformed == .unknown(name: "ai.message.delta"))
        #expect(malformed.incident == nil)
        #expect(malformed.incidentID == nil)

        let missing = event("ai.brief.updated", "{}")
        #expect(missing == .unknown(name: "ai.brief.updated"))
        #expect(missing.incidentID == nil)
    }
}

@Suite(.language("en")) struct AiAPIClientTests {
    @Test func callsAllAiRoutesWithDocumentedBodiesAndKeys() async throws {
        let transport = MockTransport([
            .json(200, AiFixtures.briefView),
            .json(200, AiFixtures.brief),
            .json(200, AiFixtures.sessionView),
            .json(200, AiFixtures.promptResult),
            .json(200, AiFixtures.abortResult),
            .json(200, AiFixtures.resetResult),
            .json(200, "[\(AiFixtures.approval)]"),
            .json(200, AiFixtures.resolvedApproval),
        ])
        let api = try makeClient(transport)

        let briefView = try await api.fetchIncidentAiBrief(incidentID: "inc_1")
        #expect(briefView.enabled && briefView.brief?.id == "art_brief")

        let refreshed = try await api.refreshIncidentAiBrief(incidentID: "inc_1")
        #expect(refreshed.id == "art_brief")

        let sessionView = try await api.fetchIncidentAiSession(incidentID: "inc_1")
        #expect(sessionView.permissionPolicy == .approvalRequired)
        #expect(sessionView.session?.status == .waitingApproval)

        let promptResult = try await api.sendIncidentAiPrompt(incidentID: "inc_1", prompt: "What happened?")
        #expect(promptResult.ack.messageID == "msg_2")
        #expect(promptResult.pendingApprovals.map(\.id) == ["appr_1"])

        let abortResult = try await api.abortIncidentAiSession(incidentID: "inc_1")
        #expect(abortResult.aborted && abortResult.session?.incidentID == "inc_1")

        let resetResult = try await api.resetIncidentAiSession(incidentID: "inc_1")
        #expect(resetResult.reset && resetResult.expiredApprovals == 2)

        let approvals = try await api.fetchIncidentAiApprovals(incidentID: "inc_1")
        #expect(approvals == [try decode(AiFixtures.approval)])

        let resolved = try await api.respondIncidentAiApproval(
            incidentID: "inc_1", approvalID: "appr_1", decision: "approve", note: "looks safe",
            answersJSON: #"{"answers":{"env":"staging"}}"#
        )
        #expect(resolved.status == .approved && resolved.resolvedBy == "responder")

        let requests = transport.requests
        #expect(requests.map { "\($0.httpMethod!) \($0.url!.path)" } == [
            "GET /api/incidents/inc_1/ai/brief",
            "POST /api/incidents/inc_1/ai/brief/refresh",
            "GET /api/incidents/inc_1/ai/session",
            "POST /api/incidents/inc_1/ai/prompt",
            "POST /api/incidents/inc_1/ai/abort",
            "POST /api/incidents/inc_1/ai/reset",
            "GET /api/incidents/inc_1/ai/approvals",
            "POST /api/incidents/inc_1/ai/approvals/appr_1/respond",
        ])
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer test-token" })

        for index in [0, 2, 6] {
            #expect(requests[index].value(forHTTPHeaderField: "Idempotency-Key") == nil)
            #expect(requests[index].httpBody == nil)
        }
        let keys = [1, 3, 4, 5, 7].compactMap { requests[$0].value(forHTTPHeaderField: "Idempotency-Key") }
        #expect(keys.count == 5 && Set(keys).count == 5)
        #expect(keys.allSatisfy { UUID(uuidString: $0) != nil })

        for index in [1, 4, 5] {
            #expect(requests[index].httpBody == nil)
        }
        #expect(requests[3].httpBody == Data(#"{"incident_id":"inc_1","prompt":"What happened?"}"#.utf8))
        #expect(requests[3].value(forHTTPHeaderField: "Content-Type") == "application/json")

        let bodyData = try #require(requests[7].httpBody)
        let body = try #require(try JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        #expect(body["decision"] as? String == "approve")
        #expect(body["note"] as? String == "looks safe")
        #expect(body["answers_json"] as? String == #"{"answers":{"env":"staging"}}"#)
        #expect(body.count == 3)
    }

    @Test func approvalDefaultsAndExplicitIdempotencyKey() async throws {
        let transport = MockTransport([.json(200, AiFixtures.resolvedApproval)])
        let api = try makeClient(transport)
        _ = try await api.respondIncidentAiApproval(
            incidentID: "inc_1", approvalID: "appr_1", decision: "reject", idempotencyKey: IdempotencyKey("fixed-key")
        )
        #expect(transport.requests[0].value(forHTTPHeaderField: "Idempotency-Key") == "fixed-key")
        #expect(transport.requests[0].httpBody == Data(#"{"answers_json":"{}","decision":"reject","note":""}"#.utf8))
    }

    @Test func aiCommandsRetryWithTheSameKeyAndBody() async throws {
        let transport = MockTransport([
            .failure(.networkConnectionLost), .json(503, ""), .json(200, AiFixtures.promptResult),
        ])
        _ = try await makeClient(transport).sendIncidentAiPrompt(incidentID: "inc_1", prompt: "Any update?")
        let requests = transport.requests
        #expect(requests.count == 3)
        #expect(Set(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }).count == 1)
        #expect(Set(requests.map(\.httpBody)).count == 1)
    }

    @Test func approvalConflictIsNotRetried() async throws {
        let transport = MockTransport([
            .json(409, #"{"error":"approval_already_resolved","message":"Approval already resolved"}"#),
        ])
        let error = await #expect(throws: TriageAPIError.self) {
            try await makeClient(transport).respondIncidentAiApproval(
                incidentID: "inc_1", approvalID: "appr_1", decision: "approve"
            )
        }
        #expect(error == .server(status: 409, code: "approval_already_resolved", message: "Approval already resolved"))
        #expect(transport.requests.count == 1)
    }
}
