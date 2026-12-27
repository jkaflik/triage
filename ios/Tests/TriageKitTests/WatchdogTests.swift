import Foundation
import Testing
@testable import TriageKit

@Suite struct WatchdogTests {
    private let config = WatchdogConfig(publicURL: "https://watchdog.example.com/", instanceID: "primary", statusToken: "read-only")

    private func reply(_ status: String, _ state: String = "", instance: String = "primary", last: String = "1767200000", age: String = "14") -> String {
        #"{"status":"\#(status)","monitor_state":"\#(state)","instance_id":"\#(instance)","last_heartbeat_unix":\#(last),"seconds_since_heartbeat":\#(age),"timeout_sec":120}"#
    }

    // MARK: Models

    @Test func principalCarriesTheWatchdogWhenThereIsOne() throws {
        func me(_ field: String) throws -> Principal { try decode(#"{"actor":"a","auth_method":"bearer"\#(field)}"#) }
        #expect(try me("").watchdog == nil) // an older server
        #expect(try me(#","watchdog":null"#).watchdog == nil)
        #expect(try me(#","watchdog":{"public_url":"https://watchdog.example.com","instance_id":"primary","status_token":"t"}"#).watchdog
            == WatchdogConfig(publicURL: "https://watchdog.example.com", instanceID: "primary", statusToken: "t"))
        #expect(try me(#","watchdog":{"public_url":"https://watchdog.example.com"}"#).watchdog == WatchdogConfig(publicURL: "https://watchdog.example.com"))
        // Nonsense in an extra must not keep anyone from signing in.
        for broken in ["7", "{}", #"{"public_url":1}"#] { #expect(try me(#","watchdog":\#(broken)"#).watchdog == nil) }
    }

    @Test func decodesEveryStatus() throws {
        let healthy: WatchdogStatus = try decode(reply("healthy", "HEALTHY"))
        #expect(healthy.status == .healthy && healthy.monitorState == "HEALTHY" && healthy.instanceID == "primary")
        #expect(healthy.lastHeartbeatUnix == 1_767_200_000 && healthy.secondsSinceHeartbeat == 14 && healthy.timeoutSec == 120)
        #expect(try decode(reply("alerting", "ALERTING", age: "600"), as: WatchdogStatus.self).status == .alerting)
        for (last, age) in [("0", "null"), ("null", "null"), ("0", "0")] {
            let waiting: WatchdogStatus = try decode(reply("waiting", "PENDING_FIRST_HEARTBEAT", last: last, age: age))
            #expect(waiting.status == .waiting && waiting.lastHeartbeatUnix == nil && waiting.secondsSinceHeartbeat == nil)
        }
        #expect(try decode(reply("something-new"), as: WatchdogStatus.self).status == .unknown)
    }

    // MARK: Client

    @Test func sendsOnlyTheStatusTokenAndRefusesRedirects() async throws {
        let transport = MockTransport([.json(200, reply("healthy")), .json(200, reply("alerting"))])
        #expect(try await WatchdogClient(config: config, transport: transport).fetchStatus().status == .healthy)
        var open = config
        open.statusToken = ""
        #expect(try await WatchdogClient(config: open, transport: transport).fetchStatus().status == .alerting)
        #expect(transport.requests.map { $0.url?.absoluteString } == Array(repeating: "https://watchdog.example.com/v1/status", count: 2))
        #expect(transport.requests.map { $0.value(forHTTPHeaderField: "Authorization") } == ["Bearer read-only", nil])
        #expect(transport.requests.allSatisfy { $0.httpMethod == "GET" && $0.timeoutInterval == 6 })
        #expect(transport.redirects == [.refuse, .refuse])
    }

    @Test func insistsOnHTTPS() throws {
        for address in ["http://watchdog.example.com", "http://127.0.0.1:9000", "http://192.0.2.1"] {
            #expect(throws: ServerConfiguration.ValidationError.insecureHTTP) {
                try WatchdogClient(config: WatchdogConfig(publicURL: address), transport: MockTransport([]))
            }
        }
        _ = try WatchdogClient(config: WatchdogConfig(publicURL: "http://127.0.0.1:9000"), transport: MockTransport([]), allowInsecureLoopbackHTTP: true)
        #expect(throws: ServerConfiguration.ValidationError.insecureHTTP) {
            try WatchdogClient(config: WatchdogConfig(publicURL: "http://192.0.2.1"), transport: MockTransport([]), allowInsecureLoopbackHTTP: true)
        }
        #expect(throws: ServerConfiguration.ValidationError.empty) { try WatchdogClient(config: WatchdogConfig(publicURL: ""), transport: MockTransport([])) }
    }

    @Test func anythingButAProperAnswerIsAnError() async throws {
        let replies: [MockTransport.Reply] = [.json(302, ""), .json(401, "{}"), .json(503, ""), .json(200, "<html>"), .json(200, reply("healthy", instance: "other")), .failure(.timedOut)]
        for answer in replies {
            await #expect(throws: TriageAPIError.self) { try await WatchdogClient(config: config, transport: MockTransport([answer])).fetchStatus() }
        }
    }

    @Test func answerHasToNameTheExpectedInstance() async throws {
        let missing = #"{"status":"healthy","last_heartbeat_unix":1767200000,"seconds_since_heartbeat":14,"timeout_sec":120}"#
        let others = [missing, reply("healthy", instance: ""), reply("healthy", instance: "other"), reply("healthy", instance: "Primary")]
        for answer in others {
            let client = try WatchdogClient(config: config, transport: MockTransport([.json(200, answer)]))
            let error = await #expect(throws: TriageAPIError.self) { try await client.fetchStatus() }
            guard case .invalidResponse = error else {
                Issue.record("\(String(describing: error))")
                continue
            }
        }
        // Without an expectation any instance will do.
        let any = WatchdogConfig(publicURL: config.publicURL)
        for answer in others {
            #expect(try await WatchdogClient(config: any, transport: MockTransport([.json(200, answer)])).fetchStatus().status == .healthy)
        }
    }

    /// The real transport, with a redirect that would leak the token.
    @Test(.timeLimit(.minutes(1))) func redirectsAreNotFollowed() async throws {
        let server = try LoopbackServer { path in
            path == "/v1/status" || path == "/healthz"
                ? Data("HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
                : Data("HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}".utf8)
        }
        defer { server.stop() }
        let address = "http://127.0.0.1:\(try await server.port())"
        let client = try WatchdogClient(config: WatchdogConfig(publicURL: address, statusToken: "t"), transport: URLSessionTransport(), allowInsecureLoopbackHTTP: true)
        await #expect(throws: TriageAPIError.server(status: 302, code: "", message: "")) { try await client.fetchStatus() }
        let api = TriageAPIClient(server: try ServerConfiguration(userInput: address, allowInsecureLoopbackHTTP: true), tokens: StaticTokenProvider("t"))
        await #expect(throws: TriageAPIError.server(status: 302, code: "", message: "")) { try await api.checkHealth() }
    }

    // MARK: Health of the server

    @Test func healthCheckIsASingleAnonymousRequest() async throws {
        let transport = MockTransport([.json(200, #"{"status":"ok","service":"triage-server"}"#), .json(503, ""), .failure(.timedOut), .json(200, #"{"hello":1}"#)])
        let api = try makeClient(transport)
        try await api.checkHealth()
        #expect(transport.requests[0].url?.path == "/healthz" && transport.requests[0].timeoutInterval == 5)
        #expect(transport.requests[0].value(forHTTPHeaderField: "Authorization") == nil && transport.redirects == [.refuse])
        await #expect(throws: TriageAPIError.server(status: 503, code: "", message: "")) { try await api.checkHealth() }
        await #expect(throws: TriageAPIError.unreachable(.timedOut)) { try await api.checkHealth() }
        await #expect(throws: TriageAPIError.self) { try await api.checkHealth() } // somebody else's page
        #expect(transport.requests.count == 4) // no retries
    }

    /// `URLRequest` alone would wait as long as something trickles in.
    @Test(.timeLimit(.minutes(1))) func healthCheckEndsOnTimeWhateverHappens() async throws {
        struct Stuck: HTTPTransport {
            func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
                try await Task.sleep(for: .seconds(3600))
                throw URLError(.unknown)
            }
            func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.unknown) }
        }
        let api = TriageAPIClient(server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider(nil), transport: Stuck())
        await #expect(throws: TriageAPIError.unreachable(.timedOut)) { try await api.checkHealth(timeout: 0.05) }
        await #expect(throws: TriageAPIError.unreachable(.timedOut)) { try await WatchdogClient(config: config, transport: Stuck(), timeout: 0.05).fetchStatus() }
    }

    // MARK: Storage

    @Test func vaultKeepsTheWatchdogWithItsSessionOnly() async throws {
        let server = try ServerConfiguration(userInput: "triage.example.com")
        let store = InMemoryCredentialStore(), vault = CredentialVault(store: store)
        let first = StoredSession(server: server, credential: .apiToken("a")), second = StoredSession(server: server, credential: .apiToken("b"))
        try await vault.replace(with: first)
        try await vault.setWatchdog(config, for: first.identity)
        #expect(store.load()?.watchdog == config && store.load()?.credential == .apiToken("a"))

        try await vault.replace(with: second)
        try await vault.setWatchdog(config, for: first.identity) // too late
        #expect(store.load() == second)
        try await vault.setWatchdog(config, for: second.identity)
        try await vault.setWatchdog(nil, for: second.identity)
        #expect(store.load() == second)
        try await vault.clear()
        try await vault.setWatchdog(config, for: second.identity)
        #expect(store.load() == nil)
    }

    @Test func storedSessionsFromBeforeStillLoad() throws {
        let session = StoredSession(server: try ServerConfiguration(userInput: "triage.example.com"), credential: .apiToken("a"))
        let data = try JSONEncoder().encode(session)
        #expect(!String(decoding: data, as: UTF8.self).contains("watchdog")) // what an earlier version wrote
        #expect(try JSONDecoder().decode(StoredSession.self, from: data) == session)
        var with = session
        with.watchdog = config
        #expect(try JSONDecoder().decode(StoredSession.self, from: JSONEncoder().encode(with)) == with)
    }

    /// A Watchdog that changes during a token refresh must neither end the session nor get lost.
    @Test(.timeLimit(.minutes(1))) func watchdogMayChangeDuringATokenRefresh() async throws {
        let server = try ServerConfiguration(userInput: "triage.example.com")
        let tokens = OIDCTokens(
            bearerToken: "old", refreshToken: "r", expiresAt: .distantPast, tokenEndpoint: URL(string: "https://auth.example.com/token")!,
            clientID: "triage-ios", issuer: "https://auth.example.com"
        )
        let session = StoredSession(server: server, credential: .oidc(tokens))
        let store = InMemoryCredentialStore(session), vault = CredentialVault(store: store)
        let transport = GatedTransport(#"{"access_token":"new","token_type":"Bearer","expires_in":3600}"#)
        let provider = SessionTokenProvider(session: session, vault: vault, oidc: OIDCClient(identity: session.identity, transport: transport))
        async let token = provider.accessToken()
        await transport.started.wait()
        try await vault.setWatchdog(config, for: session.identity)
        transport.answer.open()
        #expect(try await token == "new")
        #expect(store.load()?.watchdog == config)
    }

    private struct GatedTransport: HTTPTransport {
        let started = Gate(), answer = Gate()
        let body: String
        init(_ body: String) { self.body = body }
        func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
            started.open()
            await answer.wait()
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.unsupportedURL) }
    }

    /// The first answer is whatever iOS says, so only the shape can be tested here.
    @Test(.timeLimit(.minutes(1))) func livePathMonitorReportsAtOnce() async {
        #expect(await LiveNetworkPathMonitor().currentStatus() != nil)
    }
}
