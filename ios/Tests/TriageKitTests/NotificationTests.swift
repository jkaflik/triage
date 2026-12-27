import Foundation
import Testing
import UserNotifications
@testable import TriageKit

private var push: [AnyHashable: Any] { [
    "aps": [
        "alert": ["title": "Person detected", "body": "Open Triage to respond."],
        "category": "TRIAGE_INCIDENT_CRITICAL",
        "interruption-level": "critical",
        "sound": ["critical": 1, "name": "default", "volume": 1.0],
    ] as [String: Any],
    "incident_id": "inc_1", "severity": "critical", "escalation_step": 1, "is_test": true,
] }

@Suite struct NotificationContractTests {
    @Test func identifiersAreStable() {
        #expect(TriageNotificationContract.Category.allCases.map(\.rawValue) == [
            "TRIAGE_INCIDENT", "TRIAGE_INCIDENT_ALERTMANAGER", "TRIAGE_INCIDENT_CRITICAL",
        ])
        #expect(TriageNotificationContract.Action.allCases.map(\.rawValue) == ["ACTION_ACK", "ACTION_FALSE_ALARM", "ACTION_SILENCE_2H"])
    }

    @Test func categoriesRunInBackground() throws {
        let categories = TriageNotificationContract.makeCategories()
        #expect(categories.count == 3)
        let silenceable = categories.filter { $0.actions.contains { $0.identifier == "ACTION_SILENCE_2H" } }
        #expect(silenceable.map(\.identifier) == ["TRIAGE_INCIDENT_ALERTMANAGER"])
        #expect(categories.flatMap(\.actions).allSatisfy { !$0.options.contains(.foreground) })
        let critical = try #require(categories.first { $0.identifier == "TRIAGE_INCIDENT_CRITICAL" })
        #expect(critical.actions.map(\.identifier) == ["ACTION_ACK", "ACTION_FALSE_ALARM"])
        #expect(!critical.actions[0].options.contains(.authenticationRequired))
        #expect(critical.actions[1].options.contains([.authenticationRequired, .destructive]))
    }

    @Test func parsesPayload() {
        #expect(TriageNotificationPayload(userInfo: push) == TriageNotificationPayload(
            incidentID: "inc_1", severity: .critical, interruptionLevel: .critical, escalationStep: 1, isTest: true, category: .incidentCritical
        ))
        let flat = TriageNotificationPayload(userInfo: ["incident_id": "i", "interruption_level": "time_sensitive", "escalation_step": "2"])
        #expect(flat?.interruptionLevel == .timeSensitive && flat?.escalationStep == 2)
        #expect(TriageNotificationPayload(userInfo: ["aps": ["alert": "hi"]]) == nil)
    }

    @Test func readsWhoseNotificationItIs() throws {
        func origin(_ fields: [AnyHashable: Any]) -> IncidentOrigin? {
            TriageNotificationPayload(userInfo: fields.merging(["incident_id": "i"]) { $1 })?.origin
        }
        #expect(origin([:]) == IncidentOrigin() && origin(["account_id": ""]) == IncidentOrigin())
        #expect(origin(["account_id": "a", "device_id": "d", "server_origin": "s"]) == IncidentOrigin(accountID: "a", deviceID: "d", serverOrigin: "s"))
        // Something unreadable is not the same as nothing.
        #expect(origin(["device_id": 5])?.deviceID == "5")

        let account = LocalAccount(serverURL: URL(string: "https://Triage.example.com:8443/base")!, actor: "owner", deviceIDs: ["d1", "d2"])
        #expect(account.verdict(on: account.origin) == .same)
        #expect(account.verdict(on: IncidentOrigin()) == .unknown)
        for (server, verdict) in [
            ("triage.example.com:8443", LocalAccount.Verdict.unknown), ("https://triage.example.com:8443/", .unknown),
            ("triage.example.com", .other), ("evil.example.net:8443", .other), ("not a host", .other),
        ] { #expect(account.verdict(on: IncidentOrigin(serverOrigin: server)) == verdict, "\(server)") }
        #expect(account.verdict(on: IncidentOrigin(accountID: "owner", deviceID: "d2", serverOrigin: "triage.example.com:8443")) == .same)
        #expect(account.verdict(on: IncidentOrigin(accountID: "owner", deviceID: "d3")) == .other) // all of it has to fit
        var other = account
        other.actor = "second"
        #expect(other.verdict(on: account.origin) == .other)
        other = account
        other.serverURL = URL(string: "https://other.example.com")!
        #expect(other.verdict(on: account.origin) == .other)
    }

    @Test func payloadTypeCannotCarryMedia() {
        let fields = Mirror(reflecting: TriageNotificationPayload(incidentID: "i")).children.compactMap(\.label)
        #expect(Set(fields) == ["incidentID", "severity", "interruptionLevel", "escalationStep", "isTest", "category", "sourceType", "origin"])
    }

    @Test func detectsMediaInPayloads() {
        #expect(TriageNotificationPayload.mediaViolations(in: push).isEmpty)
        var bad = push
        bad["snapshot_url"] = "x"
        bad["extra"] = ["a": ["https://cdn.example.com/a"], "b": "frame.JPG"] as [String: Any]
        #expect(TriageNotificationPayload.mediaViolations(in: bad) == ["extra.a[0]", "extra.b", "snapshot_url"])
        // A bad payload still produces a usable alert, without the media.
        #expect(TriageNotificationPayload(userInfo: bad)?.incidentID == "inc_1")
    }
}

@Suite(.language("en")) struct NotificationDispatcherTests {
    private let alertmanager = TriageNotificationPayload(incidentID: "inc_1", category: .incidentAlertmanager, sourceType: "alertmanager")

    private func run(
        _ action: String, _ replies: [MockTransport.Reply], payload: TriageNotificationPayload? = nil
    ) async throws -> (NotificationActionDispatcher.Outcome, MockTransport) {
        let transport = MockTransport(replies)
        let outcome = await NotificationActionDispatcher(api: try makeClient(transport))
            .handle(actionIdentifier: action, payload: payload ?? alertmanager, notificationID: "n1", limit: .seconds(15))
        return (outcome, transport)
    }

    @Test func routesActions() async throws {
        let (ack, ackCalls) = try await run("ACTION_ACK", [.json(200, Fixtures.ackedIncident)])
        #expect(ack == .completed(.ack, incidentID: "inc_1"))
        #expect(ackCalls.requests[0].url?.path == "/api/incidents/inc_1/ack")

        let (alarm, alarmCalls) = try await run("ACTION_FALSE_ALARM", [.json(200, Fixtures.falseAlarm)])
        #expect(alarm == .completed(.falseAlarm, incidentID: "inc_1"))
        #expect(alarmCalls.requests[0].url?.path == "/api/incidents/inc_1/false-alarm")

        let (silence, silenceCalls) = try await run("ACTION_SILENCE_2H", [.json(200, #"{"silence_id":"sil_1","dispatched":true}"#)])
        #expect(silence == .completed(.silence2h, incidentID: "inc_1"))
        #expect(silenceCalls.requests[0].url?.path == "/api/ops/alertmanager_create_silence")
    }

    @Test func silencesOnlyAlertmanagerIncidents() async throws {
        func silence(_ replies: [MockTransport.Reply], category: String? = nil, source: String? = nil) async throws -> (NotificationActionDispatcher.Outcome, MockTransport) {
            var info: [AnyHashable: Any] = ["incident_id": "inc_1", "aps": ["category": category ?? ""]]
            info["source_type"] = source
            return try await run("ACTION_SILENCE_2H", replies, payload: TriageNotificationPayload(userInfo: info))
        }
        let sent = MockTransport.Reply.json(200, #"{"dispatched":true}"#)
        let refused = NotificationActionDispatcher.Outcome.failed(.silence2h, incidentID: "inc_1", .notAlertmanager)

        // The payload proves it, one way or the other.
        #expect(try await silence([sent], category: "TRIAGE_INCIDENT_ALERTMANAGER").0 == .completed(.silence2h, incidentID: "inc_1"))
        #expect(try await silence([sent], category: "TRIAGE_INCIDENT", source: "alertmanager").0 == .completed(.silence2h, incidentID: "inc_1"))
        let (frigate, frigateCalls) = try await silence([sent], category: "TRIAGE_INCIDENT_ALERTMANAGER", source: "frigate")
        #expect(frigate == refused && frigateCalls.requests.isEmpty)

        // The payload is silent, so the incident decides.
        let (unknown, unknownCalls) = try await silence([.json(200, Fixtures.detail), sent], category: "TRIAGE_INCIDENT")
        #expect(unknown == refused)
        #expect(unknownCalls.requests.map { $0.url?.path } == ["/api/incidents/inc_1"])
        let alert = Fixtures.detail.replacingOccurrences(of: #""source_type":"frigate""#, with: #""source_type":"alertmanager""#)
        #expect(try await silence([.json(200, alert), sent]).0 == .completed(.silence2h, incidentID: "inc_1"))
        #expect(try await silence([.json(404, "{}"), sent]).0 == .failed(.silence2h, incidentID: "inc_1", .sourceUnknown))
    }

    @Test func tellsUnchangedFromUnconfirmed() async throws {
        let lost = MockTransport.Reply.failure(.timedOut)
        #expect(try await run("ACTION_ACK", [lost, lost, lost]).0 == .failed(.ack, incidentID: "inc_1", .unconfirmed))
        #expect(try await run("ACTION_ACK", [.json(200, "<html>")]).0 == .failed(.ack, incidentID: "inc_1", .unconfirmed))
        #expect(try await run("ACTION_ACK", [.json(403, "{}")]).0 == .failed(.ack, incidentID: "inc_1", .notPermitted))
        #expect(!NotificationActionDispatcher.Failure.unconfirmed.message.contains("unchanged"))
        #expect(NotificationActionDispatcher.Failure.unconfirmed.title(for: .ack).contains("isn’t confirmed"))
    }

    @Test func failuresNeverQuoteTheServer() async throws {
        let secret = "db-1.example.com rejected token"
        for status in [400, 403, 404, 409, 500] {
            let reply = MockTransport.Reply.json(status, #"{"error":"x","message":"\#(secret)"}"#)
            guard case .failed(_, _, let failure) = try await run("ACTION_ACK", [reply, reply, reply]).0 else {
                Issue.record("\(status) must be a failure"); continue
            }
            #expect(!failure.message.contains("example.com") && failure.localizedDescription == failure.message)
        }
    }

    @Test func reportsFailuresHonestly() async throws {
        #expect(try await run("ACTION_ACK", [.json(409, #"{"error":"already_terminal"}"#)]).0 == .alreadyClosed(incidentID: "inc_1"))
        #expect(try await run("ACTION_SILENCE_2H", [.json(404, #"{"error":"unknown_operation"}"#)]).0
            == .failed(.silence2h, incidentID: "inc_1", .silencingUnsupported))
        // A 200 that never reached Alertmanager is still a failure.
        let failed = NotificationActionDispatcher.Outcome.failed(.silence2h, incidentID: "inc_1", .silenceFailed)
        #expect(try await run("ACTION_SILENCE_2H", [.json(200, #"{"dispatched":false}"#)]).0 == failed)
        let refused = MockTransport.Reply.json(502, #"{"error":"alertmanager_dispatch_failed"}"#)
        #expect(try await run("ACTION_SILENCE_2H", [refused, refused, refused]).0 == failed)
        // Any other failure, coded or not, may have come after the silence was created.
        for (status, body) in [(500, #"{"error":"internal"}"#), (502, #"{"error":"bad_gateway"}"#), (503, "{}"), (504, "<html>")] {
            let reply = MockTransport.Reply.json(status, body)
            #expect(try await run("ACTION_SILENCE_2H", [reply, reply, reply]).0 == .failed(.silence2h, incidentID: "inc_1", .unconfirmed))
        }
        #expect(try await run("ACTION_ACK", [.json(401, "{}")]).0 == .failed(.ack, incidentID: "inc_1", .signInExpired))
    }

    @Test func saysWhyAnAlertCannotBeSilenced() async throws {
        func silence(_ status: Int, _ code: String) async throws -> NotificationActionDispatcher.Failure? {
            let reply = MockTransport.Reply.json(status, #"{"error":"\#(code)"}"#)
            guard case .failed(_, _, let failure) = try await run("ACTION_SILENCE_2H", [reply, reply, reply]).0 else { return nil }
            return failure
        }
        #expect(try await silence(400, "invalid_source") == .notAlertmanager)
        #expect(try await silence(400, "missing_matchers") == .nothingToMatch)
        #expect(try await silence(400, "invalid_input") == .refused)
        #expect(try await silence(503, "alertmanager_unconfigured") == .silencingUnsupported)
        #expect(NotificationActionDispatcher.Failure.nothingToMatch.message != NotificationActionDispatcher.Failure.notAlertmanager.message)
        #expect(TriageAPIError.server(status: 400, code: "missing_matchers", message: "").localizedDescription.contains("no labels"))
        #expect(TriageAPIError.server(status: 400, code: "invalid_source", message: "").localizedDescription.contains("Only Alertmanager"))
    }

    /// Answers the incident lookup and the command each after a delay of its own.
    private struct SlowServer: HTTPTransport {
        var lookup: Duration = .zero
        var command: Duration = .zero
        func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
            let isLookup = request.httpMethod == "GET"
            try await Task.sleep(for: isLookup ? lookup : command)
            let alert = Fixtures.detail.replacingOccurrences(of: #""source_type":"frigate""#, with: #""source_type":"alertmanager""#)
            let body = isLookup ? alert : #"{"dispatched":true}"#
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.unsupportedURL) }
    }

    /// The limit covers the lookup too, and what is reported depends on whether the command was sent.
    @Test(.timeLimit(.minutes(1))) func oneDeadlineCoversLookupAndCommand() async throws {
        func silence(_ transport: SlowServer, limit: Duration) async throws -> NotificationActionDispatcher.Outcome {
            let api = TriageAPIClient(server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider("t"), transport: transport, retry: .none)
            return await NotificationActionDispatcher(api: api).handle(
                actionIdentifier: "ACTION_SILENCE_2H", payload: .init(incidentID: "inc_1"), notificationID: "n", limit: limit
            )
        }
        #expect(try await silence(SlowServer(), limit: .seconds(30)) == .completed(.silence2h, incidentID: "inc_1"))
        #expect(try await silence(SlowServer(lookup: .seconds(3600)), limit: .milliseconds(50)) == .failed(.silence2h, incidentID: "inc_1", .sourceUnknown))
        #expect(try await silence(SlowServer(command: .seconds(3600)), limit: .milliseconds(500)) == .failed(.silence2h, incidentID: "inc_1", .unconfirmed))
    }

    @Test func ignoresPlainTaps() async throws {
        let (outcome, transport) = try await run(UNNotificationDefaultActionIdentifier, [])
        #expect(outcome == .ignored && transport.requests.isEmpty)
    }

    @Test func keyIsStablePerNotificationAndAction() {
        func key(_ action: TriageNotificationContract.Action, _ notification: String) -> String {
            NotificationActionDispatcher.idempotencyKey(action: action, incidentID: "inc_1", notificationID: notification).rawValue
        }
        #expect(key(.ack, "n1") == key(.ack, "n1"))
        #expect(Set([key(.ack, "n1"), key(.ack, "n2"), key(.falseAlarm, "n1")]).count == 3)
        #expect(UUID(uuidString: key(.ack, "n1")) != nil)
    }
}

@Suite(.language("en")) struct LiveActivityStateTests {
    @Test func usesRelayKeysAndUnixSeconds() throws {
        let state: LiveActivityContentState = try decode(#"{"status":"New","activity_state":"Live","next_escalation_unix":1798392430,"current_step":2,"severity":"Critical","is_test":false}"#)
        #expect(state.nextEscalationAt == Date(timeIntervalSince1970: 1_798_392_430) && state.currentStepIndex == 2)
        #expect(try JSONDecoder().decode(LiveActivityContentState.self, from: JSONEncoder().encode(state)) == state)
    }

    @Test func countdownEndsExactlyAtTheDeadline() {
        let deadline = Date(timeIntervalSince1970: 100)
        let state = LiveActivityContentState(
            status: .new, activityState: .live, nextEscalationAt: deadline, currentStepIndex: .max, severity: .high, isTest: false
        )
        #expect(state.countdown(at: Date(timeIntervalSince1970: 99)) == Date(timeIntervalSince1970: 99)...deadline)
        #expect(state.countdown(at: deadline) == nil)
        #expect(state.countdown(at: deadline.addingTimeInterval(1)) == nil)
        #expect(state.currentStepIndex + 1 == 1000) // shown as "step n + 1", so it must not overflow
    }

    @Test func lockScreenTitlesAreSanitized() throws {
        func title(_ text: String) throws -> String {
            let direct = TriageIncidentActivityAttributes(incidentID: "i", title: text, sourceType: "frigate")
            let pushed = try JSONDecoder().decode(TriageIncidentActivityAttributes.self, from: JSONEncoder().encode(["incident_id": "i", "title": text]))
            #expect(direct.title == pushed.title)
            return pushed.title
        }
        #expect(try title("Disk full\n\tsee HTTPS://example.com/x?token=1 now") == "Disk full see now")
        #expect(try title("www.example.com/a") == "Incident")
        #expect(try title("a\u{202E}b\u{0}c\u{200B}d") == "ab cd")
        #expect(try title("Zażółć 👩‍🚒") == "Zażółć 👩‍🚒")
        let long = try title(String(repeating: "x", count: 5000))
        #expect(long.count == 80 && long.hasSuffix("…"))
    }

    @Test func attributesSayWhoseActivityItIs() throws {
        let detail: IncidentDetail = try decode(Fixtures.detail)
        let account = LocalAccount(serverURL: URL(string: "https://triage.example.com")!, actor: "owner@example.com", deviceIDs: [])
        let data = try JSONEncoder().encode(TriageIncidentActivityAttributes(incident: detail.incident, account: account))
        #expect(!String(decoding: data, as: UTF8.self).contains("owner@"))
        let stored = try JSONDecoder().decode(TriageIncidentActivityAttributes.self, from: data)
        #expect(account.verdict(on: stored.origin) == .same)
        let pushed: TriageIncidentActivityAttributes = try decode(#"{"incident_id":"i","title":"t","source_type":"s","device_id":"d"}"#)
        #expect(pushed.origin == IncidentOrigin(deviceID: "d"))
    }

    @Test func followsIncident() throws {
        let detail: IncidentDetail = try decode(Fixtures.detail)
        var state = LiveActivityContentState(incident: detail.incident, run: detail.escalationRun)
        #expect(state.shouldBeVisible && state.currentStepIndex == 2 && state.nextEscalationAt != nil)
        state = LiveActivityContentState(incident: try decode(Fixtures.ackedIncident), run: detail.escalationRun)
        #expect(!state.shouldBeVisible && state.nextEscalationAt == nil)
    }
}
