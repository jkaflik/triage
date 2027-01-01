import Foundation

/// Supplies the bearer token for each request and gets one chance to refresh it after a 401.
public protocol AccessTokenProvider: Sendable {
    func accessToken() async throws -> String?
    /// Returns a replacement for `rejected`, or `nil` when the user has to sign in again. Throws when that
    /// could not be found out, for example because the identity provider is unreachable.
    func replacement(forRejected rejected: String) async throws -> String?
}

/// A fixed API token.
public struct StaticTokenProvider: AccessTokenProvider {
    private let token: String?
    public init(_ token: String?) { self.token = token }
    public func accessToken() async throws -> String? { token }
    public func replacement(forRejected rejected: String) async throws -> String? { nil }
}

/// Open incidents the server knew about at one moment.
public struct OpenIncidents: Hashable, Sendable {
    public var incidents: [Incident]
    /// False when there may be more than the server returned. Then an incident missing from ``incidents``
    /// says nothing about whether it is closed.
    public var isComplete: Bool

    public init(incidents: [Incident], isComplete: Bool) {
        self.incidents = incidents
        self.isComplete = isComplete
    }
}

/// Which incidents the caller takes part in: those that page them, reached them, or that they acted on.
public struct Involvement: Hashable, Sendable {
    public let incidents: [Incident]
    public let incidentIDs: Set<String>
    /// False when there may be more open ones than the server returned.
    public var isComplete: Bool

    public init(incidents: [Incident], isComplete: Bool) {
        self.incidents = incidents
        self.incidentIDs = Set(incidents.map(\.id))
        self.isComplete = isComplete
    }
}

/// Creates the value of the `Idempotency-Key` header.
public struct IdempotencyKey: Hashable, Sendable, ExpressibleByStringLiteral {
    public let rawValue: String
    public init(_ rawValue: String) { self.rawValue = rawValue }
    public init(stringLiteral value: String) { rawValue = value }
    public static func random() -> IdempotencyKey { IdempotencyKey(UUID().uuidString.lowercased()) }
}

/// Typed client for the Triage HTTP API.
///
/// Every command carries an `Idempotency-Key`. Transient failures are retried with the *same* key, so a
/// lost response can never acknowledge, escalate, or notify twice.
public struct TriageAPIClient: Sendable {
    public struct RetryPolicy: Sendable {
        public var delays: [Duration]
        public init(delays: [Duration]) { self.delays = delays }
        public static let standard = RetryPolicy(delays: [.milliseconds(400), .milliseconds(1200)])
        public static let none = RetryPolicy(delays: [])
        /// For actions that iOS runs in the background: one quick second try.
        public static let background = RetryPolicy(delays: [.milliseconds(300)])
    }

    public let server: ServerConfiguration
    let tokens: any AccessTokenProvider
    let transport: any HTTPTransport
    private let retry: RetryPolicy
    private let timeout: TimeInterval
    private let makeKey: @Sendable () -> IdempotencyKey

    public init(
        server: ServerConfiguration,
        tokens: any AccessTokenProvider,
        transport: any HTTPTransport = URLSessionTransport(),
        retry: RetryPolicy = .standard,
        timeout: TimeInterval = 8,
        makeKey: @escaping @Sendable () -> IdempotencyKey = IdempotencyKey.random
    ) {
        self.server = server
        self.tokens = tokens
        self.transport = transport
        self.retry = retry
        self.timeout = timeout
        self.makeKey = makeKey
    }

    /// The same session with different patience.
    public func with(retry: RetryPolicy, timeout: TimeInterval) -> TriageAPIClient {
        TriageAPIClient(server: server, tokens: tokens, transport: transport, retry: retry, timeout: timeout, makeKey: makeKey)
    }

    // MARK: Health

    /// Asks `GET /healthz` whether the server is up. Returns only if Triage itself says so.
    ///
    /// Sent once, without a token, and without following redirects, so that neither an expired sign-in nor a
    /// login page in front of the server decides the answer.
    public func checkHealth(timeout: TimeInterval = 5) async throws {
        var request = URLRequest(url: server.url(path: ["healthz"]), timeoutInterval: timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let data = try await Self.probe(request, using: transport, timeout: timeout)
        let health: HealthBody = try decode(data)
        guard health.status == "ok" else { throw TriageAPIError.invalidResponse("health status \(health.status)") }
    }

    private struct HealthBody: Decodable { let status: String }

    /// One small `GET` that has to be answered with 200 within `timeout`, everything included.
    static func probe(_ request: URLRequest, using transport: any HTTPTransport, timeout: TimeInterval) async throws -> Data {
        do {
            // `timeoutInterval` starts over with every byte that arrives. This one does not.
            let (data, response) = try await withDeadline(.seconds(timeout)) {
                try await transport.data(for: request, maximumBytes: 64 * 1024, redirects: .refuse)
            }
            guard response.statusCode == 200 else { throw error(status: response.statusCode, data: data) }
            return data
        } catch is DeadlineExceededError {
            throw TriageAPIError.unreachable(.timedOut)
        } catch { throw map(error) }
    }

    // MARK: Account

    /// Public sign-in settings. Works without a token.
    public func fetchAuthConfig() async throws -> OidcPublicConfig {
        try await get(["api", "auth", "config"], authenticated: false)
    }

    public func fetchMe() async throws -> Principal {
        try await get(["api", "auth", "me"])
    }

    public func fetchContacts() async throws -> [Contact] {
        try await get(["api", "contacts"])
    }

    // MARK: Profiles

    public func fetchProfile() async throws -> UserProfile {
        try await get(["api", "profile"])
    }

    public func listProfiles() async throws -> [UserProfile] {
        try await get(["api", "profiles"])
    }

    /// Updates the signed-in account's name and avatar. Fields left out stay as they are; `clearAvatar` removes
    /// an existing photo.
    @discardableResult
    public func updateProfile(
        displayName: String?, avatarDataURL: String?, clearAvatar: Bool = false, key: IdempotencyKey? = nil
    ) async throws -> UserProfile {
        let body = ProfileUpdateBody(
            displayName: displayName, avatarDataURL: clearAvatar ? nil : avatarDataURL, clearAvatar: clearAvatar
        )
        return try await command("PUT", ["api", "profile"], body: body, key: key)
    }

    // MARK: Incidents

    /// The most the server returns for one list request.
    public static let maximumPageSize = 500

    /// - Parameter limit: Newest first. The server returns 100 when this is `nil`, and never more than
    ///   ``maximumPageSize``.
    public func fetchIncidents(
        status: IncidentStatus? = nil, includeTest: Bool = true, limit: Int? = nil
    ) async throws -> [Incident] {
        try await fetchIncidents(status: status, includeTest: includeTest, limit: limit, extra: [])
    }

    private func fetchIncidents(
        status: IncidentStatus?, includeTest: Bool, limit: Int?, extra: [URLQueryItem]
    ) async throws -> [Incident] {
        var query = [URLQueryItem(name: "include_test", value: includeTest ? "true" : "false")]
        if let status { query.append(URLQueryItem(name: "status", value: status.snakeCaseValue)) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await get(["api", "incidents"], query: query + extra)
    }

    /// Asks the server which real incidents involve the caller. A server that doesn't know the question answers
    /// with everything, and then nothing counts as someone else's.
    ///
    /// - Parameter contactID: Who this phone rings for, which an API token alone does not say.
    public func fetchInvolvement(contactID: String?) async throws -> Involvement {
        var extra = [URLQueryItem(name: "mine", value: "true")]
        if let contactID { extra.append(URLQueryItem(name: "contact_id", value: contactID)) }
        // One after the other: an incident acknowledged in between shows up twice instead of not at all.
        let new = try await fetchIncidents(status: .new, includeTest: false, limit: Self.maximumPageSize, extra: extra)
        let acked = try await fetchIncidents(status: .acked, includeTest: false, limit: Self.maximumPageSize, extra: extra)
        let recent = try await fetchIncidents(status: nil, includeTest: false, limit: Self.maximumPageSize, extra: extra)
        return Involvement(
            incidents: Array(Dictionary((new + acked + recent).map { ($0.id, $0) }) { $0.updatedAtMs > $1.updatedAtMs ? $0 : $1 }.values),
            isComplete: max(new.count, acked.count) < Self.maximumPageSize
        )
    }

    /// Real open incidents, asked for by status. Neither closed incidents nor drills have a part in this, so
    /// they can neither push a real emergency out of view nor delay it.
    public func fetchOpenIncidents() async throws -> OpenIncidents { try await fetchOpen(includeTest: false) }

    /// Open test incidents. The server cannot list drills alone, so a flood of real incidents can crowd them
    /// out, never the other way round.
    public func fetchOpenDrills() async throws -> OpenIncidents {
        var open = try await fetchOpen(includeTest: true)
        open.incidents.removeAll { !$0.isTest }
        return open
    }

    private func fetchOpen(includeTest: Bool) async throws -> OpenIncidents {
        // One after the other: an incident acknowledged in between shows up twice instead of not at all.
        let new = try await fetchIncidents(status: .new, includeTest: includeTest, limit: Self.maximumPageSize)
        let acked = try await fetchIncidents(status: .acked, includeTest: includeTest, limit: Self.maximumPageSize)
        return OpenIncidents(incidents: new + acked, isComplete: max(new.count, acked.count) < Self.maximumPageSize)
    }

    public func fetchIncident(id: String) async throws -> IncidentDetail {
        try await get(["api", "incidents", id])
    }

    /// Every alert that belongs to the main incident `rootID`, those hidden from the ordinary list included.
    public func fetchGroup(rootID: String) async throws -> [Incident] {
        let alerts: [Incident] = try await get(["api", "incidents"], query: [
            URLQueryItem(name: "group_id", value: rootID),
            URLQueryItem(name: "limit", value: String(Self.maximumPageSize)),
        ])
        return alerts.filter { $0.group.rootID == rootID }
    }

    public func fetchTimeline(incidentID: String) async throws -> [IncidentEvent] {
        try await get(["api", "incidents", incidentID, "timeline"])
    }

    public func fetchIncidentPromql(incidentID: String, range: PromqlRange = .h1) async throws -> PromqlIncidentResponse {
        try await get(
            ["sources", "alertmanager", "incidents", incidentID, "promql"],
            query: [URLQueryItem(name: "range", value: range.rawValue)]
        )
    }

    public func fetchClickHouseContext(
        incidentID: String, refresh: Bool = false
    ) async throws -> ClickHouseIncidentContext {
        let query = refresh ? [URLQueryItem(name: "refresh", value: "1")] : []
        return try await get(["api", "incidents", incidentID, "clickhouse"], query: query)
    }

    @discardableResult
    public func ack(incidentID: String, note: String = "", key: IdempotencyKey? = nil) async throws -> Incident {
        try await command("POST", ["api", "incidents", incidentID, "ack"], body: NoteBody(note), key: key)
    }

    /// Closes the incident and tells everyone who was already paged to stand down.
    @discardableResult
    public func markFalseAlarm(
        incidentID: String, note: String = "", key: IdempotencyKey? = nil
    ) async throws -> FalseAlarmResult {
        try await command("POST", ["api", "incidents", incidentID, "false-alarm"], body: NoteBody(note), key: key)
    }

    @discardableResult
    public func resolve(incidentID: String, note: String = "", key: IdempotencyKey? = nil) async throws -> Incident {
        try await command("POST", ["api", "incidents", incidentID, "resolve"], body: NoteBody(note), key: key)
    }

    /// Runs the next escalation step immediately.
    @discardableResult
    public func escalateNow(
        incidentID: String, note: String = "", key: IdempotencyKey? = nil
    ) async throws -> IncidentDetail {
        try await command("POST", ["api", "incidents", incidentID, "escalate"], body: NoteBody(note), key: key)
    }

    @discardableResult
    public func addNote(incidentID: String, note: String, key: IdempotencyKey? = nil) async throws -> IncidentEvent {
        try await command("POST", ["api", "incidents", incidentID, "notes"], body: NoteBody(note), key: key)
    }

    /// Takes an alert out of its group for good. If it is still active, it pages right away.
    @discardableResult
    public func ungroup(incidentID: String, key: IdempotencyKey? = nil) async throws -> Incident {
        try await command("POST", ["api", "ops", "incidents_ungroup"], body: IncidentBody(incidentID: incidentID), key: key)
    }

    /// Silences the alert behind an Alertmanager incident through the generic operation route.
    ///
    /// The server refuses other incidents with 400, and answers 502 or 503 when Alertmanager refused or is
    /// not configured. Servers without the adapter answer `unknown_operation`; see
    /// ``TriageAPIError/isUnsupportedOperation``.
    public func createSilence(
        incidentID: String, duration: SilenceDuration, note: String = "", key: IdempotencyKey? = nil
    ) async throws {
        let body = SilenceBody(incidentID: incidentID, durationSec: duration.seconds, comment: note.isEmpty ? nil : note)
        let result: SilenceResult = try await command(
            "POST", ["api", "ops", "alertmanager_create_silence"], body: body, key: key
        )
        // Older servers answered 200 without having reached Alertmanager.
        guard result.dispatched else {
            throw TriageAPIError.server(status: 200, code: "silence_not_dispatched", message: "")
        }
    }

    // MARK: Replay

    /// Asks what intelligent triage would have made of past or made-up alerts. A `POST` that only reads: it
    /// pages nobody and changes nothing, so it carries no `Idempotency-Key` and may be repeated freely.
    ///
    /// - Parameter period: Counts for ``ReplayScenario/history`` only.
    public func replayIntelligence(
        _ scenario: ReplayScenario, period: ReplayPeriod = .day, now: Date = .now
    ) async throws -> IncidentReplay {
        let window = scenario == .history ? period.window(until: now) : nil
        var request = URLRequest(url: server.url(path: ["api", "ops", "intelligence_replay"]), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(
            ReplayBody(scenario: scenario, fromMs: window?.from, untilMs: window?.until)
        )
        return try decode(await send(request, authenticated: true))
    }

    // MARK: Incident AI

    public func fetchIncidentAiBrief(incidentID: String) async throws -> IncidentAiBriefView {
        try await get(["api", "incidents", incidentID, "ai", "brief"])
    }

    @discardableResult
    public func refreshIncidentAiBrief(
        incidentID: String, idempotencyKey: IdempotencyKey? = nil
    ) async throws -> AiArtifact {
        try await command(
            "POST", ["api", "incidents", incidentID, "ai", "brief", "refresh"], body: NoBody?.none, key: idempotencyKey
        )
    }

    public func fetchIncidentAiSession(incidentID: String) async throws -> IncidentAiSessionView {
        try await get(["api", "incidents", incidentID, "ai", "session"])
    }

    @discardableResult
    public func sendIncidentAiPrompt(
        incidentID: String, prompt: String, idempotencyKey: IdempotencyKey? = nil
    ) async throws -> IncidentAiPromptResult {
        let body = AiPromptBody(incidentID: incidentID, prompt: prompt)
        return try await command("POST", ["api", "incidents", incidentID, "ai", "prompt"], body: body, key: idempotencyKey)
    }

    @discardableResult
    public func abortIncidentAiSession(incidentID: String) async throws -> IncidentAiAbortResult {
        try await command("POST", ["api", "incidents", incidentID, "ai", "abort"], body: NoBody?.none, key: nil)
    }

    @discardableResult
    public func resetIncidentAiSession(incidentID: String) async throws -> IncidentAiResetResult {
        try await command("POST", ["api", "incidents", incidentID, "ai", "reset"], body: NoBody?.none, key: nil)
    }

    public func fetchIncidentAiApprovals(incidentID: String) async throws -> [AiPendingApproval] {
        try await get(["api", "incidents", incidentID, "ai", "approvals"])
    }

    @discardableResult
    public func respondIncidentAiApproval(
        incidentID: String, approvalID: String, decision: String, note: String = "",
        answersJSON: String = "{}", idempotencyKey: IdempotencyKey? = nil
    ) async throws -> AiPendingApproval {
        let body = AiApprovalResponseBody(decision: decision, note: note, answersJSON: answersJSON)
        return try await command(
            "POST", ["api", "incidents", incidentID, "ai", "approvals", approvalID, "respond"],
            body: body, key: idempotencyKey
        )
    }

    // MARK: Devices

    public func fetchDevices(contactID: String? = nil) async throws -> [DeviceRecord] {
        let query = contactID.map { [URLQueryItem(name: "contact_id", value: $0)] } ?? []
        return try await get(["api", "devices"], query: query)
    }

    @discardableResult
    public func registerDevice(_ device: DeviceRegistration, key: IdempotencyKey? = nil) async throws -> DeviceRecord {
        try await command("POST", ["api", "devices"], body: device, key: key)
    }

    @discardableResult
    public func unregisterDevice(id: String, key: IdempotencyKey? = nil) async throws -> DeletionResult {
        try await command("DELETE", ["api", "devices", id], body: NoBody?.none, key: key)
    }

    @discardableResult
    public func testPush(deviceID: String, critical: Bool = false, key: IdempotencyKey? = nil) async throws -> TestPushResult {
        try await command("POST", ["api", "devices", deviceID, "test-push"], body: TestPushBody(critical: critical), key: key)
    }

    // MARK: Authenticated requests for sibling clients

    /// Opens a long-lived response body (`/events`, MJPEG) with the same credentials and 401 handling.
    func openStream(
        _ url: URL, accept: String, idleTimeout: TimeInterval, headers: [String: String] = [:],
        redirects: RedirectPolicy = .sameOrigin
    ) async throws -> HTTPStream {
        var request = URLRequest(url: url, timeoutInterval: idleTimeout)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        return try await authorized(request, status: { $0.response.statusCode }) {
            try await transport.stream(for: $0, redirects: redirects)
        }
    }

    func rawData(
        _ url: URL, accept: String, maximumBytes: Int, redirects: RedirectPolicy = .sameOrigin
    ) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        return try await authorized(request, status: { $0.1.statusCode }) {
            try await transport.data(for: $0, maximumBytes: maximumBytes, redirects: redirects)
        }
    }

    // MARK: Plumbing

    private static let maximumJSONSize = 16 * 1024 * 1024

    private struct NoBody: Encodable, Sendable {}
    private struct NoteBody: Encodable, Sendable {
        let note: String
        init(_ note: String) { self.note = note }
    }
    private struct ReplayBody: Encodable, Sendable {
        let scenario: ReplayScenario
        let fromMs: Int64?
        let untilMs: Int64?
        enum CodingKeys: String, CodingKey {
            case scenario
            case fromMs = "from_ms"
            case untilMs = "until_ms"
        }
    }
    private struct TestPushBody: Encodable, Sendable { let critical: Bool }
    private struct IncidentBody: Encodable, Sendable {
        let incidentID: String
        enum CodingKeys: String, CodingKey { case incidentID = "incident_id" }
    }
    private struct SilenceBody: Encodable, Sendable {
        let incidentID: String
        let durationSec: Int
        let comment: String?
        enum CodingKeys: String, CodingKey {
            case incidentID = "incident_id"
            case durationSec = "duration_sec"
            case comment
        }
    }
    private struct ProfileUpdateBody: Encodable, Sendable {
        let displayName: String?
        let avatarDataURL: String?
        let clearAvatar: Bool?
        enum CodingKeys: String, CodingKey {
            case displayName = "display_name"
            case avatarDataURL = "avatar_data_url"
            case clearAvatar = "clear_avatar"
        }
        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(displayName, forKey: .displayName)
            try c.encodeIfPresent(avatarDataURL, forKey: .avatarDataURL)
            if clearAvatar == true { try c.encode(true, forKey: .clearAvatar) }
        }
    }
    private struct AiPromptBody: Encodable, Sendable {
        let incidentID: String
        let prompt: String
        enum CodingKeys: String, CodingKey {
            case incidentID = "incident_id"
            case prompt
        }
    }
    private struct AiApprovalResponseBody: Encodable, Sendable {
        let decision: String
        let note: String
        let answersJSON: String
        enum CodingKeys: String, CodingKey {
            case decision, note
            case answersJSON = "answers_json"
        }
    }
    private struct SilenceResult: Decodable, Sendable { let dispatched: Bool }
    private struct ErrorBody: Decodable { let error: String?; let message: String? }

    private func get<T: Decodable>(
        _ path: [String], query: [URLQueryItem] = [], authenticated: Bool = true
    ) async throws -> T {
        let request = URLRequest(url: server.url(path: path, query: query), timeoutInterval: timeout)
        return try decode(await send(request, authenticated: authenticated))
    }

    private func command<T: Decodable>(
        _ method: String, _ path: [String], body: (some Encodable & Sendable)?, key: IdempotencyKey?
    ) async throws -> T {
        try decode(await sendCommand(method, path, body: body, key: key))
    }

    private func sendCommand(
        _ method: String, _ path: [String], body: (some Encodable & Sendable)?, key: IdempotencyKey?
    ) async throws -> Data {
        var request = URLRequest(url: server.url(path: path), timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue((key ?? makeKey()).rawValue, forHTTPHeaderField: "Idempotency-Key")
        if let body {
            // The server fingerprints the raw body per key, so its bytes must be stable across retries.
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            request.httpBody = try encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return try await send(request, authenticated: true)
    }

    private func send(_ original: URLRequest, authenticated: Bool) async throws -> Data {
        var request = original
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        var attempt = 0
        while true {
            do {
                let (data, response) = authenticated
                    ? try await authorized(request, status: { $0.1.statusCode }) {
                        try await transport.data(for: $0, maximumBytes: Self.maximumJSONSize)
                    }
                    : try await transport.data(for: request, maximumBytes: Self.maximumJSONSize)
                if (200..<300).contains(response.statusCode) { return data }
                throw Self.error(status: response.statusCode, data: data)
            } catch {
                try Task.checkCancellation()
                let mapped = Self.map(error)
                guard attempt < retry.delays.count, Self.isTransient(mapped) else { throw mapped }
                try await Task.sleep(for: retry.delays[attempt])
                attempt += 1
            }
        }
    }

    /// Attaches the bearer token and, after a 401, retries once with a refreshed token.
    private func authorized<Reply>(
        _ request: URLRequest, status: (Reply) -> Int, perform: (URLRequest) async throws -> Reply
    ) async throws -> Reply {
        var request = request
        let token = try await tokens.accessToken()
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        do {
            let reply = try await perform(request)
            guard status(reply) == 401 else { return reply }
        } catch let error as URLError {
            throw Self.map(error)
        }
        guard let token, let fresh = try await tokens.replacement(forRejected: token) else {
            throw TriageAPIError.unauthenticated
        }
        request.setValue("Bearer \(fresh)", forHTTPHeaderField: "Authorization")
        do {
            let reply = try await perform(request)
            guard status(reply) != 401 else { throw TriageAPIError.unauthenticated }
            return reply
        } catch let error as URLError {
            throw Self.map(error)
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw TriageAPIError.invalidResponse(String(describing: error))
        }
    }

    static func error(status: Int, data: Data) -> TriageAPIError {
        if status == 401 { return .unauthenticated }
        let body = try? JSONDecoder().decode(ErrorBody.self, from: data)
        return .server(status: status, code: body?.error ?? "", message: body?.message ?? "")
    }

    private static func map(_ error: any Error) -> any Error {
        if let error = error as? URLError {
            return error.code == .cancelled ? CancellationError() : TriageAPIError.unreachable(error.code)
        }
        return error
    }

    private static func isTransient(_ error: any Error) -> Bool {
        switch error as? TriageAPIError {
        case .unreachable(let code):
            [.timedOut, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
             .notConnectedToInternet, .badServerResponse].contains(code)
        case .server(let status, _, _):
            status == 502 || status == 503 || status == 504 || status == 500
        default:
            false
        }
    }
}
