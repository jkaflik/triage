import Foundation
import Testing
@testable import TriageKit

@Suite struct ServerConfigurationTests {
    @Test(arguments: [
        ("triage.example.com", "https://triage.example.com"),
        ("  https://triage.example.com/ ", "https://triage.example.com"),
        ("https://example.com/triage//", "https://example.com/triage"),
        ("HTTPS://192.0.2.1:8443", "https://192.0.2.1:8443"),
    ])
    func normalizes(input: String, expected: String) throws {
        #expect(try ServerConfiguration(userInput: input).baseURL.absoluteString == expected)
    }

    @Test func rejectsUnsafeInput() {
        #expect(throws: ServerConfiguration.ValidationError.empty) { try ServerConfiguration(userInput: " ") }
        #expect(throws: ServerConfiguration.ValidationError.malformed) { try ServerConfiguration(userInput: "ftp://example.com") }
        #expect(throws: ServerConfiguration.ValidationError.malformed) { try ServerConfiguration(userInput: "https://user:pw@example.com") }
    }

    @Test(arguments: ["triage.example.com", "192.0.2.1", "server.local", "localhost.example.com", "127.0.0.1.example.com"])
    func plainHTTPIsNeverAcceptedForOtherHosts(host: String) {
        for optIn in [false, true] {
            #expect(throws: ServerConfiguration.ValidationError.insecureHTTP) {
                try ServerConfiguration(userInput: "http://\(host)", allowInsecureLoopbackHTTP: optIn)
            }
        }
    }

    @Test(arguments: ["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"])
    func loopbackHTTPNeedsExplicitOptIn(address: String) throws {
        #expect(throws: ServerConfiguration.ValidationError.insecureHTTP) { try ServerConfiguration(userInput: address) }
        let server = try ServerConfiguration(userInput: address, allowInsecureLoopbackHTTP: true)
        #expect(server.baseURL.absoluteString == address)
        #expect(server.isPermitted(allowInsecureLoopbackHTTP: true) && !server.isPermitted(allowInsecureLoopbackHTTP: false))

        // A stored development server does not slip into a build without the opt-in.
        let data = try JSONEncoder().encode([server])
        #expect(throws: ServerConfiguration.ValidationError.insecureHTTP) { try JSONDecoder().decode([ServerConfiguration].self, from: data) }
        let decoder = JSONDecoder()
        decoder.userInfo[.allowInsecureLoopbackHTTP] = true
        #expect(try decoder.decode([ServerConfiguration].self, from: data) == [server])
    }

    @Test func encodesPathSegments() throws {
        let server = try ServerConfiguration(userInput: "https://example.com/base")
        #expect(server.url(path: ["api", "a/b ?ł"]).absoluteString == "https://example.com/base/api/a%2Fb%20%3F%C5%82")
    }
}

@Suite(.language("en")) struct APIClientTests {
    @Test func commandsUseDocumentedRoutesAndUniqueKeys() async throws {
        let transport = MockTransport([
            .json(200, Fixtures.ackedIncident), .json(200, Fixtures.falseAlarm), .json(200, Fixtures.ackedIncident),
            .json(200, Fixtures.detail), .json(201, Fixtures.note), .json(200, Fixtures.device),
            .json(200, #"{"deleted":true,"id":"device-1"}"#), .json(200, Fixtures.testPush), .json(200, #"{"dispatched":true}"#),
        ])
        let api = try makeClient(transport)
        try await api.ack(incidentID: "inc_1")
        try await api.markFalseAlarm(incidentID: "inc_1", note: "Courier")
        try await api.resolve(incidentID: "inc_1")
        try await api.escalateNow(incidentID: "inc_1")
        try await api.addNote(incidentID: "inc_1", note: "Checking")
        try await api.registerDevice(DeviceRegistration(id: "device-1", contactID: "owner", name: "Example iPhone", apnsToken: "00", environment: .development))
        try await api.unregisterDevice(id: "device-1")
        try await api.testPush(deviceID: "device-1", critical: true)
        try await api.createSilence(incidentID: "inc_1", duration: .twoHours)

        #expect(transport.requests.map { "\($0.httpMethod!) \($0.url!.path)" } == [
            "POST /api/incidents/inc_1/ack", "POST /api/incidents/inc_1/false-alarm",
            "POST /api/incidents/inc_1/resolve", "POST /api/incidents/inc_1/escalate",
            "POST /api/incidents/inc_1/notes", "POST /api/devices", "DELETE /api/devices/device-1",
            "POST /api/devices/device-1/test-push", "POST /api/ops/alertmanager_create_silence",
        ])
        let keys = transport.requests.compactMap { $0.value(forHTTPHeaderField: "Idempotency-Key") }
        #expect(keys.count == 9 && Set(keys).count == 9)
        #expect(keys.allSatisfy { UUID(uuidString: $0) != nil })
        #expect(transport.requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer test-token" })
        #expect(transport.requests[1].httpBody == Data(#"{"note":"Courier"}"#.utf8))
        #expect(transport.requests[8].httpBody == Data(#"{"duration_sec":7200,"incident_id":"inc_1"}"#.utf8))
    }

    @Test func retriesReuseKeyAndBody() async throws {
        let transport = MockTransport([.failure(.networkConnectionLost), .json(503, ""), .json(200, Fixtures.ackedIncident)])
        try await makeClient(transport).ack(incidentID: "inc_1", note: "On it")
        let requests = transport.requests
        #expect(requests.count == 3)
        #expect(Set(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }).count == 1)
        #expect(Set(requests.map(\.httpBody)).count == 1)
    }

    @Test func doesNotRetryClientErrors() async throws {
        let transport = MockTransport([.json(409, #"{"error":"already_terminal","message":"Incident is already closed"}"#)])
        let error = await #expect(throws: TriageAPIError.self) { try await makeClient(transport).resolve(incidentID: "inc_1") }
        #expect(error?.isAlreadyClosed == true)
        #expect(transport.requests.count == 1)
    }

    @Test func givesUpAfterRetries() async throws {
        let transport = MockTransport([.failure(.timedOut), .failure(.timedOut), .failure(.timedOut)])
        await #expect(throws: TriageAPIError.unreachable(.timedOut)) { try await makeClient(transport).fetchMe() }
    }

    @Test func listQueryUsesSnakeCaseStatus() async throws {
        let transport = MockTransport([.json(200, "[]")])
        _ = try await makeClient(transport).fetchIncidents(status: .falseAlarm, includeTest: false)
        #expect(transport.requests[0].url?.query == "include_test=false&status=false_alarm")
        #expect(transport.requests[0].value(forHTTPHeaderField: "Idempotency-Key") == nil)
    }

    @Test func asksForRealOpenIncidentsByStatusAndForNothingElse() async throws {
        let transport = MockTransport([.json(200, "[]"), .json(200, "[]")])
        #expect(try await makeClient(transport).fetchOpenIncidents().isComplete)
        #expect(transport.requests.compactMap { $0.url?.query } == [
            "include_test=false&status=new&limit=500", "include_test=false&status=acked&limit=500",
        ])
    }

    @Test func asksWhichIncidentsInvolveThisContact() async throws {
        let transport = MockTransport([.json(200, "[\(Fixtures.ackedIncident)]"), .json(200, "[]"), .json(200, "[]")])
        let involvement = try await makeClient(transport).fetchInvolvement(contactID: "alice")
        #expect(involvement.incidentIDs.count == 1 && involvement.isComplete)
        #expect(transport.requests.compactMap { $0.url?.query } == [
            "include_test=false&status=new&limit=500&mine=true&contact_id=alice",
            "include_test=false&status=acked&limit=500&mine=true&contact_id=alice",
            "include_test=false&limit=500&mine=true&contact_id=alice",
        ])
    }

    @Test func openDrillsAreASeparateRequestWithoutRealIncidents() async throws {
        let real = Fixtures.ackedIncident.replacingOccurrences(of: #""is_test":true"#, with: #""is_test":false"#)
        let transport = MockTransport([.json(200, "[\(real)]"), .json(200, "[\(real),\(Fixtures.ackedIncident)]")])
        let drills = try await makeClient(transport).fetchOpenDrills()
        #expect(drills.isComplete && drills.incidents.map(\.isTest) == [true])
        #expect(transport.requests.compactMap { $0.url?.query } == ["include_test=true&status=new&limit=500", "include_test=true&status=acked&limit=500"])
    }

    @Test func fullPageMeansTheOpenListMayBeCutOff() async throws {
        let page = "[" + Array(repeating: Fixtures.ackedIncident, count: TriageAPIClient.maximumPageSize).joined(separator: ",") + "]"
        let transport = MockTransport([.json(200, page), .json(200, page)])
        #expect(try await makeClient(transport).fetchOpenIncidents().isComplete == false)
    }

    @Test func serverTextIsCleanedBeforeDisplay() {
        let error = TriageAPIError.server(status: 400, code: "x", message: "See https://example.com/a\n\u{202E}now")
        #expect(error.localizedDescription == "See now")
        #expect(TriageAPIError.server(status: 500, code: "", message: "").localizedDescription.contains("500"))
    }

    @Test func authConfigNeverSendsToken() async throws {
        let transport = MockTransport([.json(200, #"{"enabled":false}"#)])
        let config = try await makeClient(transport).fetchAuthConfig()
        #expect(!config.isUsable)
        #expect(transport.requests[0].value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test func rejectsHTMLFromLoginProxies() async throws {
        let transport = MockTransport([.body(200, Data("<html>".utf8), contentType: "text/html")])
        let error = await #expect(throws: TriageAPIError.self) { try await makeClient(transport).fetchMe() }
        guard case .invalidResponse = error else { Issue.record("unexpected \(String(describing: error))"); return }
    }
}

@Suite struct SessionLifetimeTests {
    /// Answers only once its gate opens, whether or not the request was cancelled.
    private struct SlowTransport: HTTPTransport {
        let gate: Gate
        func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
            await Task.detached { [gate] in await gate.wait() }.value
            return (Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.unsupportedURL) }
    }

    private let request = URLRequest(url: URL(string: "https://triage.example.com/api")!)

    @Test func invalidatedSessionDropsRunningAndFutureRequests() async throws {
        let gate = Gate()
        let transport = SessionTransport(SlowTransport(gate: gate))
        let running = Task { [request] in try await transport.data(for: request, maximumBytes: 10).0 }
        try await Task.sleep(for: .milliseconds(20))
        transport.invalidate()
        gate.open()
        await #expect(throws: CancellationError.self) { try await running.value }
        await #expect(throws: CancellationError.self) { try await transport.data(for: request, maximumBytes: 10) }
    }

    @Test func deadlineDoesNotWaitForStuckWork() async throws {
        let gate = Gate()
        defer { gate.open() }
        let start = ContinuousClock.now
        await #expect(throws: DeadlineExceededError.self) {
            try await withDeadline(.milliseconds(30)) { await Task.detached { await gate.wait() }.value }
        }
        #expect(ContinuousClock.now - start < .seconds(5))
        #expect(try await withDeadline(.seconds(5)) { 7 } == 7)
        await #expect(throws: URLError.self) { try await withDeadline(.seconds(5)) { throw URLError(.badURL) } }
    }
}
