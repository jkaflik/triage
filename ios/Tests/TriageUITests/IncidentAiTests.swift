import Foundation
import Testing
@testable import TriageKit
@testable import TriageUI

private final class FakeAiTransport: HTTPTransport, @unchecked Sendable {
    enum Reply {
        case json(Int, String)
        case failure(URLError.Code)
    }

    private let lock = NSLock()
    private var routes: [String: Reply] = [:]
    private var log: [String] = []
    private var bodies: [String: Data] = [:]

    func set(_ route: String, _ status: Int = 200, _ body: String) {
        lock.withLock { routes[route] = .json(status, body) }
    }

    func fail(_ route: String, _ code: URLError.Code) {
        lock.withLock { routes[route] = .failure(code) }
    }

    var calls: [String] { lock.withLock { log } }

    func count(_ route: String) -> Int {
        lock.withLock { log.count { $0 == route } }
    }

    func body(_ route: String) -> [String: Any]? {
        lock.withLock { bodies[route] }
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    }

    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
        let route = "\(request.httpMethod ?? "GET") \(request.url!.path)"
        let reply = lock.withLock {
            log.append(route)
            bodies[route] = request.httpBody
            return routes[route] ?? .json(404, #"{"error":"not_found","message":"Not found"}"#)
        }
        switch reply {
        case .json(let status, let body):
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            return (Data(body.utf8), response)
        case .failure(let code):
            throw URLError(code)
        }
    }

    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
        throw URLError(.cannotConnectToHost)
    }
}

@MainActor
private func makeClient(_ transport: FakeAiTransport) throws -> TriageAPIClient {
    TriageAPIClient(
        server: try ServerConfiguration(userInput: "https://triage.example.com"),
        tokens: StaticTokenProvider("test-token"),
        transport: transport,
        retry: .none,
        timeout: 5
    )
}

private enum AiTestFixtures {
    static let session = #"""
    {"incident_id":"inc_1","ai_profile_id":"prof-1","opencode_session_id":"oc-1","status":"Idle","last_error":"","created_at_ms":1700000000000,"updated_at_ms":1700000001000}
    """#

    static let runningSession = #"""
    {"incident_id":"inc_1","ai_profile_id":"prof-1","opencode_session_id":"oc-1","status":"Running","last_error":"","created_at_ms":1700000000000,"updated_at_ms":1700000002000}
    """#

    static let brief = #"""
    {"id":"art_brief","incident_id":"inc_1","kind":"Brief","status":"Ready","content_markdown":"## Summary\nHigh error rate on checkout.","structured_json":"{}","opencode_session_id":"oc-1","error":"","created_at_ms":1700000003000,"updated_at_ms":1700000004000}
    """#

    static let approval = #"""
    {"id":"appr_1","incident_id":"inc_1","opencode_session_id":"oc-1","opencode_request_id":"req-1","kind":"Permission","title":"Run status check?","detail_json":"{\"command\":\"check-health\"}","status":"Pending","resolved_by":"","resolution_json":"{}","created_at_ms":1700000005000,"updated_at_ms":1700000005000}
    """#

    static let question = #"""
    {"id":"appr_q","incident_id":"inc_1","opencode_session_id":"oc-1","opencode_request_id":"req-2","kind":"Question","title":"Which environment?","detail_json":"{\"question\":\"staging or prod?\"}","status":"Pending","resolved_by":"","resolution_json":"{}","created_at_ms":1700000005100,"updated_at_ms":1700000005100}
    """#

    static let message = #"""
    {"id":"msg_1","role":"assistant","text":"Initial summary.","created_at_ms":1700000006000}
    """#

    static let disabledView = #"""
    {"enabled":false,"profile_id":"","permission_policy":"ReadOnly","session":null,"messages":[],"pending_approvals":[],"brief":null,"postmortem":null,"snapshot_analysis":null}
    """#

    static let enabledView = #"""
    {"enabled":true,"profile_id":"prof-1","permission_policy":"ApprovalRequired","session":\#(session),"messages":[\#(message)],"pending_approvals":[\#(approval)],"brief":\#(brief),"postmortem":null,"snapshot_analysis":null}
    """#
}

@MainActor @Suite struct IncidentAiModelTests {
    @Test func hidesCleanlyWhenDisabledOnServer() async throws {
        let transport = FakeAiTransport()
        transport.set("GET /api/incidents/inc_1/ai/session", 200, AiTestFixtures.disabledView)
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        await model.load()

        #expect(model.isLoaded)
        #expect(!model.enabled)
        #expect(!model.isVisible)
        #expect(model.actionError == nil)
        #expect(model.activePendingApprovals.isEmpty)
    }

    @Test func degradesSilentlyOn404AndOfflineWithoutErrorBanner() async throws {
        let transport = FakeAiTransport()
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        await model.load() // 404 by default
        #expect(!model.isLoaded)
        #expect(!model.isVisible)
        #expect(model.actionError == nil)

        transport.fail("GET /api/incidents/inc_1/ai/session", .notConnectedToInternet)
        await model.load()
        #expect(!model.isLoaded)
        #expect(!model.isVisible)
        #expect(model.actionError == nil)
    }

    @Test func remainsVisibleWhenDisabledWithExistingBrief() async throws {
        let transport = FakeAiTransport()
        transport.set(
            "GET /api/incidents/inc_1/ai/session",
            200,
            #"{"enabled":false,"profile_id":"","permission_policy":"ReadOnly","session":null,"messages":[],"pending_approvals":[],"brief":\#(AiTestFixtures.brief),"postmortem":null,"snapshot_analysis":null}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        await model.load()

        #expect(!model.enabled)
        #expect(model.isVisible)
        #expect(model.brief?.status == .ready)
    }

    @Test func loadsSessionAndRefreshesBrief() async throws {
        let transport = FakeAiTransport()
        transport.set("GET /api/incidents/inc_1/ai/session", 200, AiTestFixtures.enabledView)
        transport.set(
            "POST /api/incidents/inc_1/ai/brief/refresh",
            200,
            #"{"id":"art_brief","incident_id":"inc_1","kind":"Brief","status":"Running","content_markdown":"","structured_json":"{}","opencode_session_id":"oc-1","error":"","created_at_ms":1700000007000,"updated_at_ms":1700000007000}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        await model.load()
        #expect(model.isVisible)
        #expect(model.permissionPolicy == .approvalRequired)
        #expect(model.messages.count == 1)
        #expect(model.activePendingApprovals.count == 1)

        #expect(await model.refreshBrief())
        #expect(model.brief?.status == .running)
        #expect(model.actionError == nil)

        // Failed subsequent load preserves existing state silently.
        transport.fail("GET /api/incidents/inc_1/ai/session", .timedOut)
        await model.load()
        #expect(model.isVisible)
        #expect(model.brief?.status == .running)
        #expect(model.actionError == nil)
    }

    @Test func promptAbortAndResetManageSessionState() async throws {
        let transport = FakeAiTransport()
        transport.set(
            "POST /api/incidents/inc_1/ai/prompt",
            200,
            #"{"session":\#(AiTestFixtures.runningSession),"ack":{"accepted":true,"message_id":"msg_u","text":"What changed?"},"messages":[{"id":"msg_u","role":"user","text":"What changed?","created_at_ms":1700000008000}],"pending_approvals":[]}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/abort",
            200,
            #"{"aborted":true,"session":\#(AiTestFixtures.session)}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/reset",
            200,
            #"{"reset":true,"expired_approvals":1}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        // Blank prompts are ignored without network requests.
        #expect(await model.sendPrompt("   \n  ") == false)
        #expect(transport.calls.isEmpty)

        // Send prompt updates session & messages.
        #expect(await model.sendPrompt("  What changed? "))
        #expect(model.session?.status == .running)
        #expect(model.messages.count == 1)
        #expect(transport.body("POST /api/incidents/inc_1/ai/prompt")?["prompt"] as? String == "What changed?")

        // Streaming delta arrives, then abort settles session & clears stream buffer.
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", delta: "Checking ", role: "assistant")))
        #expect(model.streamingText == "Checking ")
        #expect(await model.abort())
        #expect(model.session?.status == .idle)
        #expect(model.streamingText.isEmpty)

        // Reset clears session, messages, streaming text, and approvals.
        #expect(await model.reset())
        #expect(model.session == nil)
        #expect(model.messages.isEmpty)
        #expect(model.pendingApprovals.isEmpty)
    }

    @Test func approvalPolicyAndQuestionResponse() async throws {
        let transport = FakeAiTransport()
        transport.set(
            "GET /api/incidents/inc_1/ai/session",
            200,
            #"{"enabled":true,"profile_id":"prof-1","permission_policy":"ReadOnly","session":\#(AiTestFixtures.session),"messages":[],"pending_approvals":[\#(AiTestFixtures.approval),\#(AiTestFixtures.question)],"brief":null,"postmortem":null,"snapshot_analysis":null}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/approvals/appr_1/respond",
            200,
            #"{"id":"appr_1","incident_id":"inc_1","opencode_session_id":"oc-1","opencode_request_id":"req-1","kind":"Permission","title":"Run status check?","detail_json":"{\"command\":\"check-health\"}","status":"Rejected","resolved_by":"responder","resolution_json":"{}","created_at_ms":1700000005000,"updated_at_ms":1700000009000}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/approvals/appr_q/respond",
            200,
            #"{"id":"appr_q","incident_id":"inc_1","opencode_session_id":"oc-1","opencode_request_id":"req-2","kind":"Question","title":"Which environment?","detail_json":"{}","status":"Answered","resolved_by":"responder","resolution_json":"{}","created_at_ms":1700000005100,"updated_at_ms":1700000009000}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))
        await model.load()

        let permission = try #require(model.pendingApprovals.first { $0.id == "appr_1" })
        let question = try #require(model.pendingApprovals.first { $0.id == "appr_q" })

        // Read-only policy blocks permission approval locally, while allowing reject to clear stale requests.
        #expect(!model.canApprovePermissions)
        #expect(await model.respondApproval(permission, decision: "approve") == false)
        #expect(await model.respondApproval(permission, decision: "approve_always") == false)
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_1/respond") == 0)

        #expect(await model.respondApproval(permission, decision: "reject"))
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_1/respond") == 1)
        #expect(transport.body("POST /api/incidents/inc_1/ai/approvals/appr_1/respond")?["decision"] as? String == "reject")

        // Unknown policy also blocks approval while allowing reject.
        transport.set(
            "GET /api/incidents/inc_1/ai/session",
            200,
            #"{"enabled":true,"profile_id":"prof-1","permission_policy":"FuturePolicy","session":\#(AiTestFixtures.session),"messages":[],"pending_approvals":[\#(AiTestFixtures.approval),\#(AiTestFixtures.question)],"brief":null,"postmortem":null,"snapshot_analysis":null}"#
        )
        await model.load()
        #expect(model.permissionPolicy == .unknown)
        #expect(!model.canApprovePermissions)
        #expect(await model.respondApproval(permission, decision: "approve") == false)
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_1/respond") == 1)
        #expect(await model.respondApproval(permission, decision: "reject"))
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_1/respond") == 2)

        // Questions encode OpenCode V2 Form.Reply with fields[0].id or "response" fallback.
        let fieldAnswers = IncidentAiModel.questionAnswersJSON(
            "staging",
            detailJSON: #"{"fields":[{"id":"env","label":"Environment"}]}"#
        )
        #expect(fieldAnswers == #"{"answer":{"env":"staging"}}"#)

        let answers = IncidentAiModel.questionAnswersJSON("staging \"alpha\"", detailJSON: question.detailJSON)
        #expect(answers == #"{"answer":{"response":"staging \"alpha\""}}"#)
        #expect(await model.respondApproval(question, decision: "answer", note: "staging", answersJSON: answers))
        #expect(model.activePendingApprovals.isEmpty)
        let answerBody = transport.body("POST /api/incidents/inc_1/ai/approvals/appr_q/respond")
        #expect(answerBody?["decision"] as? String == "answer")
        #expect(answerBody?["answers_json"] as? String == answers)

        // Dismissing a question sends decision "reject" and empty answers_json "{}".
        #expect(await model.respondApproval(question, decision: "reject", answersJSON: answers))
        let dismissBody = transport.body("POST /api/incidents/inc_1/ai/approvals/appr_q/respond")
        #expect(dismissBody?["decision"] as? String == "reject")
        #expect(dismissBody?["answers_json"] as? String == "{}")
    }

    @Test func sessionStatusTransitionsClearAndReloadApprovalsAndFilterDeltas() throws {
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(FakeAiTransport()))

        // WaitingApproval session with pending approval and streaming text.
        let waiting = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-2", status: .waitingApproval, sessionGeneration: 2)
        model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: waiting)))
        model.apply(.aiApprovalRequested(AiApprovalEventPayload(
            incidentID: "inc_1",
            approval: AiPendingApproval(id: "ap_stale", incidentID: "inc_1", opencodeSessionID: "oc-2", kind: .permission, title: "Stale?", status: .pending)
        )))

        // Deltas from a superseded session, empty sessionID, or stale generation are ignored; matching deltas are applied.
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", sessionGeneration: 1, delta: "old", role: "assistant")))
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "", sessionGeneration: 2, delta: "anonymous", role: "assistant")))
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-2", sessionGeneration: 1, delta: "stale-gen", role: "assistant")))
        #expect(model.streamingText.isEmpty)
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-2", sessionGeneration: 2, delta: "new ", role: "assistant")))
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-2", sessionGeneration: 2, delta: "chunk", role: "assistant")))
        #expect(model.streamingText == "new chunk")

        // Transitioning waitingApproval -> idle requests reload and clears stream.
        let idle = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-2", status: .idle, sessionGeneration: 2)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: idle))) == true)
        #expect(model.streamingText.isEmpty)
        #expect(model.session?.status == .idle)
        #expect(model.activePendingApprovals.count == 1)

        // Transitioning with pending approvals -> closed clears approvals and stream immediately and requests reload.
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-2", sessionGeneration: 2, delta: "tail", role: "assistant")))
        let closed = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-2", status: .closed, sessionGeneration: 2)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: closed))) == true)
        #expect(model.streamingText.isEmpty)
        #expect(model.pendingApprovals.isEmpty)
        #expect(model.activePendingApprovals.isEmpty)
        #expect(model.session?.status == .closed)

        // Post-reset / closed session must ignore delayed status resurrection and delayed deltas.
        let delayedRunning = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-2", status: .running, sessionGeneration: 2)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: delayedRunning))) == false)
        #expect(model.session?.status == .closed)
        model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-2", sessionGeneration: 2, delta: "ghost", role: "assistant")))
        #expect(model.streamingText.isEmpty)

        // New generation session (gen 3): with nothing active, idle -> error does not request reload.
        let idle3 = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-3", status: .idle, sessionGeneration: 3)
        let errorSession = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-3", status: .error, sessionGeneration: 3)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: errorSession))) == false)

        // With a pending approval, idle -> error requests reload.
        model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: idle3)))
        model.apply(.aiApprovalRequested(AiApprovalEventPayload(
            incidentID: "inc_1",
            approval: AiPendingApproval(id: "ap_err", incidentID: "inc_1", opencodeSessionID: "oc-3", kind: .permission, title: "Err?", status: .pending)
        )))
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: errorSession))) == true)
    }

    @Test func surfacesRemoteWarningsOnAbortAndReset() async throws {
        let transport = FakeAiTransport()
        transport.set(
            "POST /api/incidents/inc_1/ai/abort",
            200,
            #"{"aborted":true,"session":\#(AiTestFixtures.session),"remote_confirmed":false,"warning":"Remote abort timed out"}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/reset",
            200,
            #"{"reset":true,"expired_approvals":1,"remote_confirmed":false,"warning":"Remote delete skipped"}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))

        #expect(await model.abort())
        #expect(model.actionError == "Remote abort timed out")

        #expect(await model.reset())
        #expect(model.actionError == "Remote delete skipped")
    }

    @Test func appliesLiveAiEventsAndRequestsReloadWhenRunEnds() throws {
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(FakeAiTransport()))

        // Other incident events are ignored.
        let otherBrief = AiArtifact(id: "other", incidentID: "inc_2", kind: .brief, status: .ready, contentMarkdown: "wrong")
        #expect(model.apply(.aiBriefUpdated(AiBriefUpdatedPayload(incidentID: "inc_2", artifact: otherBrief))) == false)
        #expect(model.brief == nil)

        // Brief update populates artifact.
        let brief = AiArtifact(id: "b1", incidentID: "inc_1", kind: .brief, status: .ready, contentMarkdown: "All good")
        #expect(model.apply(.aiBriefUpdated(AiBriefUpdatedPayload(incidentID: "inc_1", artifact: brief))) == false)
        #expect(model.brief?.contentMarkdown == "All good")

        // Deltas are ignored while no local session is active (e.g. before load or after reset).
        #expect(model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", delta: "ghost", role: "assistant"))) == false)
        #expect(model.streamingText.isEmpty)

        // Once a session is running, matching streaming deltas accumulate in order; non-assistant role is ignored.
        let running = IncidentAiSession(incidentID: "inc_1", opencodeSessionID: "oc-1", status: .running, sessionGeneration: 1)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: running))) == false)
        #expect(model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", sessionGeneration: 1, delta: "Hello ", role: "assistant"))) == false)
        #expect(model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", sessionGeneration: 1, delta: "ignored", role: "user"))) == false)
        #expect(model.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "oc-1", sessionGeneration: 1, delta: "world", role: ""))) == false)
        #expect(model.streamingText == "Hello world")

        // Transitioning from running to idle clears stream and requests reload.
        let idle = IncidentAiSession(incidentID: "inc_1", status: .idle)
        #expect(model.apply(.aiSessionStatus(AiSessionStatusPayload(incidentID: "inc_1", session: idle))) == true)
        #expect(model.streamingText.isEmpty)
        #expect(model.session?.status == .idle)

        // Approval requested & resolved update in place.
        let pending = AiPendingApproval(id: "ap_1", incidentID: "inc_1", kind: .permission, title: "Inspect?", status: .pending)
        let approved = AiPendingApproval(id: "ap_1", incidentID: "inc_1", kind: .permission, title: "Inspect?", status: .approved)
        model.apply(.aiApprovalRequested(AiApprovalEventPayload(incidentID: "inc_1", approval: pending)))
        #expect(model.activePendingApprovals.count == 1)
        model.apply(.aiApprovalResolved(AiApprovalEventPayload(incidentID: "inc_1", approval: approved)))
        #expect(model.activePendingApprovals.isEmpty)
        #expect(model.pendingApprovals.first?.status == .approved)
    }

    @Test func extractsReadableApprovalDetailPreview() {
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"command":"systemctl status"}"#) == "systemctl status")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"question":"Roll back?"}"#) == "Roll back?")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"action":"bash","resources":["git status"]}"#) == "bash — git status")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"action":"edit","resources":["/etc/a","/etc/b"]}"#) == "edit — /etc/a, /etc/b")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"action":"read"}"#) == "read")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"resources":["/tmp/log"]}"#) == "/tmp/log")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: #"{"summary":"Restart worker pool"}"#) == "Restart worker pool")
        #expect(IncidentAiApprovalsBanner.detailPreview(from: "{}") == nil)
        #expect(IncidentAiApprovalsBanner.detailPreview(from: "not json") == nil)
    }

    @Test func parsesV2FormFieldsAndBuildsTypedReplyJSON() throws {
        let detailJSON = #"""
        {
          "fields": [
            {"key":"env","title":"Environment","type":"string","required":true,"options":[{"value":"staging","label":"Staging"},"prod"]},
            {"key":"retries","title":"Retries","type":"integer","required":true},
            {"key":"ratio","title":"Ratio","type":"number","required":false},
            {"key":"dry_run","title":"Dry run","type":"boolean","default":true},
            {"key":"targets","title":"Targets","type":"multiselect","required":true,"options":[{"value":"api","label":"API"},{"value":"web","label":"Web"}]},
            {"key":"notes","title":"Notes","type":"string","required":false},
            {"key":"secret","title":"Hidden","type":"string","hidden":true,"required":true},
            {"id":"legacy_id","label":"Legacy","type":"external","required":false}
          ]
        }
        """#

        let fields = parseAiFormFields(detailJSON: detailJSON)
        #expect(fields.map(\.key) == ["env", "retries", "ratio", "dry_run", "targets", "notes", "legacy_id"])
        #expect(fields[0].options == [
            AiFormFieldOption(value: "staging", label: "Staging"),
            AiFormFieldOption(value: "prod", label: "prod"),
        ])
        #expect(fields[3].defaultValue == .bool(true))

        // Missing required fields fail validation.
        #expect(buildFormReplyJSON(fields: fields, values: [:]) == nil)

        // Invalid integer fails validation.
        let badIntValues: [String: AiFormDraftValue] = [
            "env": .text("prod"),
            "retries": .text("2.5"),
            "targets": .multi(["api"]),
        ]
        #expect(formFieldValidationError(for: fields[1], value: badIntValues["retries"]) != nil)
        #expect(buildFormReplyJSON(fields: fields, values: badIntValues) == nil)

        // Valid values encode with proper JSON types, use V2 keys, preserve boolean default, and omit blank optionals.
        let validValues: [String: AiFormDraftValue] = [
            "env": .text(" staging "),
            "retries": .text("3"),
            "ratio": .text("  "),
            "targets": .multi(["api", "web"]),
            "notes": .text(""),
            "legacy_id": .text("   "),
        ]
        let encoded = try #require(buildFormReplyJSON(fields: fields, values: validValues))
        let data = try #require(encoded.data(using: .utf8))
        let root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let answer = try #require(root["answer"] as? [String: Any])

        #expect(answer["env"] as? String == "staging")
        #expect(answer["retries"] as? Int == 3)
        #expect(answer["dry_run"] as? Bool == true)
        #expect(answer["targets"] as? [String] == ["api", "web"])
        #expect(answer["ratio"] == nil)
        #expect(answer["notes"] == nil)
        #expect(answer["legacy_id"] == nil)
        #expect(answer["secret"] == nil)
        #expect(encoded == #"{"answer":{"dry_run":true,"env":"staging","retries":3,"targets":["api","web"]}}"#)

        // Number field encodes as JSON number when provided, and rejects non-finite strings.
        var withRatio = validValues
        withRatio["ratio"] = .text("1.5")
        let encodedRatio = try #require(buildFormReplyJSON(fields: fields, values: withRatio))
        #expect(encodedRatio.contains(#""ratio":1.5"#))
        withRatio["ratio"] = .text("NaN")
        #expect(buildFormReplyJSON(fields: fields, values: withRatio) == nil)
        #expect(formFieldValidationError(for: fields[2], value: withRatio["ratio"]) != nil)

        // Empty multiselect fails when required; comma-separated text parses cleanly.
        var emptyMulti = validValues
        emptyMulti["targets"] = .multi([])
        #expect(buildFormReplyJSON(fields: fields, values: emptyMulti) == nil)
        var csvMulti = validValues
        csvMulti["targets"] = .text(" api , web , api ")
        let encodedCSV = try #require(buildFormReplyJSON(fields: fields, values: csvMulti))
        #expect(encodedCSV.contains(#""targets":["api","web"]"#))
    }

    @Test func redactedApprovalRequestsReloadAndBlockApproveUntilHydrated() async throws {
        let transport = FakeAiTransport()
        transport.set(
            "GET /api/incidents/inc_1/ai/session",
            200,
            #"{"enabled":true,"profile_id":"prof-1","permission_policy":"ApprovalRequired","session":\#(AiTestFixtures.session),"messages":[],"pending_approvals":[],"brief":null,"postmortem":null,"snapshot_analysis":null}"#
        )
        transport.set(
            "POST /api/incidents/inc_1/ai/approvals/appr_v2/respond",
            200,
            #"{"id":"appr_v2","incident_id":"inc_1","opencode_session_id":"oc-1","opencode_request_id":"req-v2","kind":"Permission","title":"Run git status","detail_json":"{\"action\":\"bash\",\"resources\":[\"git status\"]}","status":"Approved","resolved_by":"responder","resolution_json":"{}","created_at_ms":1700000010000,"updated_at_ms":1700000012000}"#
        )
        let model = IncidentAiModel(incidentID: "inc_1", api: try makeClient(transport))
        await model.load()
        #expect(model.canApprovePermissions)

        // SSE broadcast arrives with redacted detail_json "{}".
        let redacted = AiPendingApproval(
            id: "appr_v2",
            incidentID: "inc_1",
            opencodeSessionID: "oc-1",
            opencodeRequestID: "req-v2",
            kind: .permission,
            title: "Permission required",
            detailJSON: "{}",
            status: .pending
        )
        #expect(model.apply(.aiApprovalRequested(AiApprovalEventPayload(incidentID: "inc_1", approval: redacted))) == true)
        #expect(model.activePendingApprovals.count == 1)
        #expect(!hasActionableApprovalDetails(redacted))
        #expect(!hasActionableApprovalDetails(AiPendingApproval(id: "x", incidentID: "inc_1", kind: .permission, title: "Empty", detailJSON: #"{"resources":["  "]}"#, status: .pending)))
        #expect(!hasActionableApprovalDetails(AiPendingApproval(id: "y", incidentID: "inc_1", kind: .permission, title: "Unrelated", detailJSON: #"{"other":"value"}"#, status: .pending)))

        // Approve & approve_always are blocked locally until authenticated details are loaded.
        #expect(await model.respondApproval(redacted, decision: "approve") == false)
        #expect(await model.respondApproval(redacted, decision: "approve_always") == false)
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_v2/respond") == 0)

        // Reject remains allowed even while redacted.
        #expect(await model.respondApproval(redacted, decision: "reject"))
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_v2/respond") == 1)
        #expect(transport.body("POST /api/incidents/inc_1/ai/approvals/appr_v2/respond")?["decision"] as? String == "reject")

        // Once hydrated with V2 action + resources, preview formats clearly and Approve succeeds.
        let hydrated = AiPendingApproval(
            id: "appr_v2",
            incidentID: "inc_1",
            opencodeSessionID: "oc-1",
            opencodeRequestID: "req-v2",
            kind: .permission,
            title: "Run git status",
            detailJSON: #"{"action":"bash","resources":["git status"]}"#,
            status: .pending
        )
        #expect(hasActionableApprovalDetails(hydrated))
        #expect(extractApprovalPreview(from: hydrated.detailJSON) == "bash — git status")
        #expect(await model.respondApproval(hydrated, decision: "approve"))
        #expect(transport.count("POST /api/incidents/inc_1/ai/approvals/appr_v2/respond") == 2)
        #expect(transport.body("POST /api/incidents/inc_1/ai/approvals/appr_v2/respond")?["decision"] as? String == "approve")
    }

    @Test func storeForwardsAiEventsPerIncidentWithoutReloadingContext() async throws {
        let transport = FakeAiTransport()
        let store = IncidentStore(api: try makeClient(transport))
        let stream = store.aiEvents(for: "inc_1")

        let collected = Task {
            var events: [TriageLiveEvent] = []
            for await event in stream {
                events.append(event)
                if events.count == 3 { break }
            }
            return events
        }

        await Task.yield()
        await store.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "s1", delta: "a", role: "assistant")))
        await store.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_2", sessionID: "s2", delta: "skip", role: "assistant")))
        await store.apply(.aiMessageDelta(AiMessageDeltaPayload(incidentID: "inc_1", sessionID: "s1", delta: "b", role: "assistant")))
        await store.apply(.aiBriefUpdated(AiBriefUpdatedPayload(
            incidentID: "inc_1",
            artifact: AiArtifact(id: "b1", incidentID: "inc_1", kind: .brief, status: .ready)
        )))

        let events = await collected.value
        #expect(store.aiEventCount == 4)
        #expect(events.count == 3)
        #expect(transport.calls.isEmpty)

        store.invalidate()
        let closed = store.aiEvents(for: "inc_1")
        var afterInvalidate = 0
        for await _ in closed { afterInvalidate += 1 }
        #expect(afterInvalidate == 0)
    }
}

@Suite struct AiMarkdownTests {
    @Test func splitsABriefIntoLabelledSections() {
        let brief = """
        **Summary:** `checkout-api` latency jumped.

        **Likely cause**: pool saturation
        on the replica.

        **Next steps:**
        - Inspect **logs**
          for timeouts
        - Prepare rollback
          1. Tag it
        """
        #expect(AiMarkdownBlock.parse(brief) == [
            .heading("Summary", isTitle: false),
            .paragraph("`checkout-api` latency jumped."),
            .heading("Likely cause", isTitle: false),
            .paragraph("pool saturation\non the replica."),
            .heading("Next steps", isTitle: false),
            .item(marker: "•", text: "Inspect **logs**\nfor timeouts", level: 0),
            .item(marker: "•", text: "Prepare rollback", level: 0),
            .item(marker: "1.", text: "Tag it", level: 1),
        ])
    }

    @Test func keepsOrdinaryBoldTextInline() {
        #expect(AiMarkdownBlock.parse("**Do not** restart it.") == [.paragraph("**Do not** restart it.")])
        #expect(AiMarkdownBlock.parse("#hashtag -5 and 2.5") == [.paragraph("#hashtag -5 and 2.5")])
    }

    @Test func rendersCodeWhileItIsStillStreaming() {
        #expect(AiMarkdownBlock.parse("Run:\n```sh\nls -la\n# done") == [.paragraph("Run:"), .code("ls -la\n# done")])
        #expect(AiMarkdownBlock.parse("```\na\n\nb\n```\nAfter") == [.code("a\n\nb"), .paragraph("After")])
        #expect(AiMarkdownBlock.parse("# Title\n---\n> quoted\n| a | b |") == [
            .heading("Title", isTitle: true), .divider, .quote("quoted"), .code("| a | b |"),
        ])
        #expect(AiMarkdownBlock.parse(" \n\n").isEmpty)
    }

    @Test func inlineTextDropsMarkupAndOnlyOpensWebLinks() {
        #expect(String(AiMarkdownBlock.inline("**bold** and `code`").characters) == "bold and code")
        #expect(String(AiMarkdownBlock.inline("open **bold").characters) == "open **bold")
        let links = AiMarkdownBlock.inline("[web](https://example.com) [call](tel:123)").runs.compactMap(\.link?.scheme)
        #expect(links == ["https"])
    }

    @Test func approvalDetailsExposeAllStructuredFieldsAndFlagUnrenderedData() {
        let standard = AiApprovalDetails.parse(
            from: #"{"permission":"bash","command":"kubectl logs deploy/checkout-api","reason":"Check timeouts"}"#,
            title: "Inspect logs",
            isPermission: true
        )
        #expect(standard.tool == "bash")
        #expect(standard.command == "kubectl logs deploy/checkout-api")
        #expect(standard.reason == "Check timeouts")
        #expect(standard.isShellTool)
        #expect(!standard.hasUnshownDetails)
        #expect(standard.rawPrettyJSON?.contains("kubectl logs") == true)

        // Combination of action + command + resources + reason preserves EVERY field independently.
        let combined = AiApprovalDetails.parse(
            from: #"{"action":"exec","command":"pg_stat_activity","resources":["payments-db-ro-1"],"reason":"Check active locks"}"#,
            title: "Inspect DB",
            isPermission: true
        )
        #expect(combined.tool == "exec")
        #expect(combined.command == "pg_stat_activity")
        #expect(combined.resources == ["payments-db-ro-1"])
        #expect(combined.reason == "Check active locks")
        #expect(!combined.hasUnshownDetails)

        // Extra parameters, object resources, distinct message+description, or fields on permission auto-flag unshown details.
        let withExtra = AiApprovalDetails.parse(
            from: #"{"action":"bash","command":"uptime","cwd":"/srv/app"}"#,
            isPermission: true
        )
        #expect(withExtra.hasUnshownDetails)
        #expect(withExtra.rawPrettyJSON?.contains("/srv/app") == true)

        let withObjResources = AiApprovalDetails.parse(
            from: #"{"action":"fs_read","resources":[{"path":"/etc/secret.conf"}]}"#,
            isPermission: true
        )
        #expect(withObjResources.hasUnshownDetails)
        #expect(withObjResources.rawPrettyJSON?.contains("/etc/secret.conf") == true)

        let withDistinctDescription = AiApprovalDetails.parse(
            from: #"{"action":"bash","message":"Check logs","description":"Includes auth headers"}"#,
            isPermission: true
        )
        #expect(withDistinctDescription.hasUnshownDetails)

        let withPermissionFields = AiApprovalDetails.parse(
            from: #"{"action":"deploy","fields":[{"name":"force","type":"boolean"}]}"#,
            isPermission: true
        )
        #expect(withPermissionFields.hasUnshownDetails)

        // Non-string values on recognized keys (e.g. array command) must NEVER compare as nil == nil.
        let withArrayCommand = AiApprovalDetails.parse(
            from: #"{"permission":"bash","command":["echo","hello"]}"#,
            isPermission: true
        )
        #expect(withArrayCommand.tool == "bash")
        #expect(withArrayCommand.command == nil)
        #expect(withArrayCommand.hasUnshownDetails)
        #expect(withArrayCommand.rawPrettyJSON?.contains("hello") == true)

        let withObjectTool = AiApprovalDetails.parse(
            from: #"{"action":{"name":"bash"},"reason":{"text":"debug"}}"#,
            isPermission: true
        )
        #expect(withObjectTool.hasUnshownDetails)

        // Empty array on a string-typed key like `command` must still flag unshown details.
        let withEmptyArrayCommand = AiApprovalDetails.parse(
            from: #"{"permission":"bash","command":[]}"#,
            isPermission: true
        )
        #expect(withEmptyArrayCommand.hasUnshownDetails)

        // Malformed JSON and JSON primitives must NEVER unlock Approve.
        for nonActionable in ["not-json", "null", "false", "0", "[]", "{}"] {
            let approval = AiPendingApproval(
                id: "non-actionable",
                incidentID: "inc_1",
                kind: .permission,
                title: "Pending",
                detailJSON: nonActionable,
                status: .pending
            )
            #expect(!hasActionableApprovalDetails(approval))
        }
    }
}
