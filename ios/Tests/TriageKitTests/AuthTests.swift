import Foundation
import Testing
@testable import TriageKit

private let config = OidcPublicConfig(enabled: true, issuerURL: "https://auth.example.com", clientID: "triage-ios", scopes: "openid profile email")
private let metadata = OIDCProviderMetadata(
    issuer: "https://auth.example.com",
    authorizationEndpoint: URL(string: "https://auth.example.com/authorize?tenant=a")!,
    tokenEndpoint: URL(string: "https://auth.example.com/token")!,
    jwksURI: URL(string: "https://auth.example.com/jwks")!
)

@Suite struct PKCETests {
    @Test func matchesRFC7636AppendixB() throws {
        let pair = try #require(PKCEPair(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
        #expect(pair.challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        #expect(pair.method == "S256")
    }

    @Test func generatesValidUniqueVerifiers() {
        let pairs = (0..<50).map { _ in OIDCPKCEHelper.makePKCE() }
        #expect(Set(pairs.map(\.verifier)).count == 50)
        #expect(pairs.allSatisfy { $0.verifier.count == 43 && $0.challenge.count == 43 })
    }

    @Test func rejectsInvalidVerifiers() {
        #expect(PKCEPair(verifier: String(repeating: "a", count: 42)) == nil)
        #expect(PKCEPair(verifier: String(repeating: "a", count: 129)) == nil)
        #expect(PKCEPair(verifier: String(repeating: "a", count: 42) + "+") == nil)
    }

    @Test func buildsAuthorizationURL() throws {
        let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config)
        let items = try #require(URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems)
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        #expect(query == [
            "tenant": "a", "response_type": "code", "client_id": "triage-ios",
            "redirect_uri": "triage://auth/callback", "scope": "openid profile email",
            "state": request.state, "nonce": request.nonce, "code_challenge": request.pkce.challenge, "code_challenge_method": "S256",
        ])
        #expect(!request.url.absoluteString.contains(request.pkce.verifier))
    }

    @Test func everyAttemptHasItsOwnNonce() throws {
        let nonces = try (0..<20).map { _ in try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config).nonce }
        #expect(Set(nonces).count == 20 && nonces.allSatisfy { $0.count == 32 })
    }

    @Test func refusesInsecureProvider() throws {
        for issuer in ["http://auth.example.com", "http://192.0.2.1", "http://auth.local", "http://127.0.0.1:9000"] {
            #expect(throws: OIDCError.insecureEndpoint) { try OIDCPKCEHelper.discoveryURL(issuer: issuer) }
        }
        #expect(throws: OIDCError.insecureEndpoint) {
            try OIDCPKCEHelper.discoveryURL(issuer: "http://auth.example.com", allowInsecureLoopbackHTTP: true)
        }
        _ = try OIDCPKCEHelper.discoveryURL(issuer: "http://127.0.0.1:9000", allowInsecureLoopbackHTTP: true)
    }

    @Test func parsesCallback() throws {
        let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config, state: "s1")
        func parse(_ url: String) throws -> String { try OIDCPKCEHelper.code(from: URL(string: url)!, for: request) }

        #expect(try parse("triage://auth/callback?code=abc%2F1&state=s1") == "abc/1")
        #expect(throws: OIDCError.stateMismatch) { try parse("triage://auth/callback?code=abc&state=other") }
        #expect(throws: OIDCError.stateMismatch) { try parse("triage://auth/callback?code=abc") }
        #expect(throws: OIDCError.stateMismatch) { try parse("triage://elsewhere/callback?code=abc&state=s1") }
        #expect(throws: OIDCError.missingCode) { try parse("triage://auth/callback?state=s1") }
        #expect(throws: OIDCError.denied(code: "access_denied", description: "Not allowed")) {
            try parse("triage://auth/callback?error=access_denied&error_description=Not+allowed&state=s1")
        }
        for forged in [
            "triage://auth:8080/callback?code=abc&state=s1", "triage://user@auth/callback?code=abc&state=s1",
            "triage://user:pw@auth/callback?code=abc&state=s1", "triage://auth/callback?code=abc&state=s1#x",
            "triage://auth/callback?code=abc&code=def&state=s1", "triage://auth/callback?code=abc&state=s1&state=s1",
            "triage://auth/callback?code=abc&state=s1&state=other", "triage://auth/callback?error=a&error=b&state=s1",
        ] { #expect(throws: OIDCError.stateMismatch, "\(forged)") { try parse(forged) } }
    }
}

@Suite struct IDTokenTests {
    private static let now = Date(timeIntervalSince1970: 1_798_000_000)
    private static let rsa = TestSigner.rs256()

    private func claims(_ changes: [String: Any?] = [:]) -> [String: Any] {
        var claims: [String: Any] = [
            "iss": "https://auth.example.com", "sub": "user-1", "aud": "triage-ios", "nonce": "n1",
            "iat": Self.now.timeIntervalSince1970, "exp": Self.now.timeIntervalSince1970 + 300,
        ]
        for (name, value) in changes { claims[name] = value }
        return claims
    }

    /// Runs a code exchange whose reply carries `idToken`.
    @discardableResult
    private func exchange(_ idToken: String?, jwks: String, scopes: String = "openid profile") async throws -> OIDCTokens {
        let field = idToken.map { #","id_token":"\#($0)""# } ?? ""
        let transport = MockTransport([.json(200, #"{"access_token":"at","expires_in":300\#(field)}"#), .json(200, jwks)])
        var config = config
        config.scopes = scopes
        let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config, nonce: "n1")
        return try await OIDCClient(identity: identity, transport: transport, now: { Self.now })
            .exchange(code: "c", request: request, metadata: metadata, clientID: "triage-ios")
    }

    private func problem(_ idToken: String?, jwks: String) async -> IDTokenProblem? {
        do { try await exchange(idToken, jwks: jwks) } catch OIDCError.invalidIDToken(let problem) { return problem } catch {
            Issue.record("unexpected \(error)")
        }
        return nil
    }

    @Test(arguments: [TestSigner.es256(), rsa])
    func acceptsValidTokens(signer: TestSigner) async throws {
        let tokens = try await exchange(try signer.token(claims()), jwks: signer.jwks)
        #expect(tokens.issuer == "https://auth.example.com" && tokens.subject == "user-1" && tokens.nonce == "n1")
        try await exchange(try signer.token(claims(["aud": ["other", "triage-ios"], "azp": "triage-ios"])), jwks: signer.jwks)
    }

    @Test func rejectsWrongClaims() async throws {
        let signer = TestSigner.es256()
        let now = Self.now.timeIntervalSince1970
        let cases: [([String: Any?], IDTokenProblem)] = [
            (["nonce": "other"], .nonce), (["nonce": nil], .nonce),
            (["iss": "https://auth.example.com/"], .issuer), (["iss": "https://evil.example.net"], .issuer),
            (["aud": "other"], .audience), (["aud": ["triage-ios", "other"]], .audience), (["azp": "other"], .audience),
            (["exp": now - 121], .expired), (["exp": nil], .malformed), (["iat": nil], .malformed),
            (["iat": now + 121], .issuedInFuture), (["nbf": now + 121], .issuedInFuture), (["sub": ""], .subject),
        ]
        for (changes, expected) in cases {
            #expect(await problem(try signer.token(claims(changes)), jwks: signer.jwks) == expected, "\(changes)")
        }
        // Within the tolerated clock difference.
        try await exchange(try signer.token(claims(["iat": now + 100, "exp": now - 100])), jwks: signer.jwks)
    }

    /// The configured, the discovered, and the token's issuer have to be the very same string.
    @Test func issuerMustMatchExactlyEverywhere() async throws {
        let signer = TestSigner.es256()
        let plain = "https://auth.example.com", slash = plain + "/"
        func signIn(configured: String, discovered: String, token: String) async throws -> String {
            let transport = MockTransport([
                .json(200, #"{"issuer":"\#(discovered)","authorization_endpoint":"https://auth.example.com/a","token_endpoint":"https://auth.example.com/t","jwks_uri":"https://auth.example.com/k"}"#),
                .json(200, #"{"id_token":"\#(try signer.token(claims(["iss": token])))"}"#), .json(200, signer.jwks),
            ])
            var config = config
            config.issuerURL = configured
            let client = OIDCClient(identity: identity, transport: transport, now: { Self.now })
            let metadata = try await client.discover(config)
            let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config, nonce: "n1")
            return try await client.exchange(code: "c", request: request, metadata: metadata, clientID: "triage-ios").issuer
        }
        for issuer in [plain, slash] { #expect(try await signIn(configured: issuer, discovered: issuer, token: issuer) == issuer) }
        for (configured, discovered) in [(plain, slash), (slash, plain)] {
            await #expect(throws: OIDCError.issuerMismatch) { try await signIn(configured: configured, discovered: discovered, token: discovered) }
        }
        await #expect(throws: OIDCError.invalidIDToken(.issuer)) { try await signIn(configured: slash, discovered: slash, token: plain) }
    }

    @Test func rejectsForgedSignatures() async throws {
        let signer = TestSigner.es256(), attacker = TestSigner.es256()
        #expect(await problem(try attacker.token(claims()), jwks: signer.jwks) == .signature)
        #expect(await problem(try TestSigner.rs256(bits: 1024).token(claims()), jwks: TestSigner.rs256(bits: 1024).jwks) == .signature)

        let parts = try signer.token(claims()).split(separator: ".")
        let forged = try JSONSerialization.data(withJSONObject: claims(["sub": "admin"])).base64URLEncodedString()
        #expect(await problem("\(parts[0]).\(forged).\(parts[2])", jwks: signer.jwks) == .signature)
        #expect(await problem(try signer.token(claims(), alg: "none"), jwks: signer.jwks) == .unsupportedAlgorithm)
        #expect(await problem(try signer.token(claims(), alg: "HS256"), jwks: signer.jwks) == .unsupportedAlgorithm)
        #expect(await problem(try signer.token(claims(), alg: "RS256"), jwks: signer.jwks) == .signature)
        #expect(await problem(try signer.token(claims()), jwks: "nonsense") == .keysUnavailable)
        #expect(await problem("a.b", jwks: signer.jwks) == .malformed)
    }

    @Test func openIDScopeRequiresAnIDToken() async throws {
        #expect(await problem(nil, jwks: "{}") == .missing)
        #expect(try await exchange(nil, jwks: "{}", scopes: "profile").subject == nil)
    }
}

private let server = try! ServerConfiguration(userInput: "triage.example.com")
private let identity = SessionIdentity(server: server, sessionID: "s1")

@Suite struct OIDCSessionTests {
    private let now = Date(timeIntervalSince1970: 1_000)

    private func session(expiresIn: TimeInterval = 10, server: ServerConfiguration = server, id: String = "s1") -> StoredSession {
        StoredSession(server: server, sessionID: id, credential: .oidc(OIDCTokens(
            bearerToken: "old", refreshToken: "r1", expiresAt: now.addingTimeInterval(expiresIn),
            tokenEndpoint: metadata.tokenEndpoint, clientID: "triage-ios", issuer: metadata.issuer,
            jwksURI: metadata.jwksURI, subject: "user-1", nonce: "n1"
        )))
    }

    private func vault(_ store: any CredentialStore) -> CredentialVault { CredentialVault(store: store, now: { [now] in now }) }

    private func provider(_ session: StoredSession, _ vault: CredentialVault, _ transport: any HTTPTransport) -> SessionTokenProvider {
        SessionTokenProvider(session: session, vault: vault, oidc: OIDCClient(identity: session.identity, transport: transport, now: { [now] in now }))
    }

    @Test func exchangesCodeWithVerifier() async throws {
        let transport = MockTransport([.json(200, #"{"access_token":"at","refresh_token":"rt","expires_in":300}"#)])
        var config = config
        config.scopes = "profile"
        let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config)
        let tokens = try await OIDCClient(identity: identity, transport: transport, now: { [now] in now })
            .exchange(code: "a&b", request: request, metadata: metadata, clientID: "triage-ios")
        #expect(tokens.bearerToken == "at" && tokens.refreshToken == "rt")
        #expect(tokens.expiresAt == now.addingTimeInterval(300))
        let body = String(decoding: transport.requests[0].httpBody ?? Data(), as: UTF8.self)
        #expect(body.contains("code=a%26b") && body.contains("code_verifier=\(request.pkce.verifier)"))
    }

    @Test func discoveryRejectsForeignIssuerAndInsecureEndpoints() async {
        func discover(_ json: String) async throws {
            _ = try await OIDCClient(identity: identity, transport: MockTransport([.json(200, json)])).discover(config)
        }
        await #expect(throws: OIDCError.issuerMismatch) {
            try await discover(#"{"issuer":"https://evil.example.net","authorization_endpoint":"https://evil.example.net/a","token_endpoint":"https://evil.example.net/t"}"#)
        }
        await #expect(throws: OIDCError.insecureEndpoint) {
            try await discover(#"{"issuer":"https://auth.example.com","authorization_endpoint":"https://auth.example.com/a","token_endpoint":"https://auth.example.com/t","jwks_uri":"http://auth.example.com/k"}"#)
        }
    }

    @Test func refreshesOnceForConcurrentCallers() async throws {
        let store = InMemoryCredentialStore(session())
        let transport = MockTransport([.json(200, #"{"access_token":"new","expires_in":300}"#)])
        let provider = provider(session(), vault(store), transport)
        let tokens = try await withThrowingTaskGroup(of: String?.self) { group in
            for _ in 0..<8 { group.addTask { try await provider.accessToken() } }
            return try await group.reduce(into: []) { $0.append($1) }
        }
        #expect(tokens.allSatisfy { $0 == "new" })
        #expect(transport.requests.count == 1)
        guard case .oidc(let saved)? = store.load()?.credential else { Issue.record("session lost"); return }
        #expect(saved.refreshToken == "r1") // kept when the provider does not rotate it
        #expect(saved.issuer == metadata.issuer && store.load()?.identity == identity)
    }

    @Test func keepsValidTokenWhenProviderIsDown() async throws {
        let provider = provider(session(), vault(InMemoryCredentialStore(session())), MockTransport([.failure(.cannotConnectToHost)]))
        #expect(try await provider.accessToken() == "old")
    }

    @Test func recoversFromUnauthorizedByRefreshing() async throws {
        let session = session(expiresIn: 3600)
        let idp = MockTransport([.json(200, #"{"access_token":"new","expires_in":300}"#)])
        let transport = MockTransport([.json(401, "{}"), .json(200, Fixtures.ackedIncident)])
        let api = TriageAPIClient(server: server, tokens: provider(session, vault(InMemoryCredentialStore(session)), idp), transport: transport)
        try await api.ack(incidentID: "inc_1")
        #expect(transport.requests.map { $0.value(forHTTPHeaderField: "Authorization") } == ["Bearer old", "Bearer new"])
        #expect(Set(transport.requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }).count == 1)
    }

    /// An unreachable identity provider is an outage, not a reason to sign the user out.
    @Test func providerOutageIsNotASignOut() async throws {
        let session = session(expiresIn: 3600)
        let provider = provider(session, vault(InMemoryCredentialStore(session)), MockTransport([.failure(.timedOut)]))
        let api = TriageAPIClient(server: server, tokens: provider, transport: MockTransport([.json(401, "{}")]), retry: .none)
        await #expect(throws: TriageAPIError.unreachable(.timedOut)) { try await api.fetchMe() }
    }

    // MARK: Session binding

    @Test func tokensNeverCrossServersOrSessions() async throws {
        let foreign = [
            session(expiresIn: 3600, server: try ServerConfiguration(userInput: "other.example.com")),
            session(expiresIn: 3600, id: "s2"),
            StoredSession(server: server, sessionID: "s1", credential: .apiToken("secret")), // no issuer
        ]
        for stored in foreign {
            let transport = MockTransport([])
            let provider = provider(session(expiresIn: 3600), vault(InMemoryCredentialStore(stored)), transport)
            await #expect(throws: TriageAPIError.unauthenticated) { try await provider.accessToken() }
            await #expect(throws: TriageAPIError.unauthenticated) { try await provider.replacement(forRejected: "old") }

            let api = TriageAPIClient(server: server, tokens: provider, transport: transport)
            await #expect(throws: TriageAPIError.unauthenticated) { try await api.fetchMe() }
            #expect(transport.requests.isEmpty) // nothing left the phone
        }
    }

    @Test func changedIssuerIsRejectedOnLoad() async throws {
        var stored = session(expiresIn: 3600)
        guard case .oidc(var tokens) = stored.credential else { return }
        tokens.issuer = "https://evil.example.net"
        stored.credential = .oidc(tokens)
        let provider = provider(session(expiresIn: 3600), vault(InMemoryCredentialStore(stored)), MockTransport([]))
        await #expect(throws: TriageAPIError.unauthenticated) { try await provider.accessToken() }
    }

    @Test func clientRefreshesOnlyItsOwnSession() async throws {
        let transport = MockTransport([])
        let client = OIDCClient(identity: identity, transport: transport)
        await #expect(throws: TriageAPIError.unauthenticated) { try await client.refresh(session(id: "s2")) }
        #expect(transport.requests.isEmpty)
    }

    /// Token endpoint that answers when told to, ignoring cancellation like a reply already on the wire.
    private struct SlowProvider: HTTPTransport {
        let started = Gate(), release = Gate()
        func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
            started.open()
            await Task.detached { [release] in await release.wait() }.value
            return (Data(#"{"access_token":"new","expires_in":300}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.unsupportedURL) }
    }

    @Test func lateRefreshCannotUndoSignOutOrReplacement() async throws {
        let replacement = StoredSession(server: try ServerConfiguration(userInput: "other.example.com"), credential: .apiToken("t"))
        for next in [nil, replacement] {
            let store = InMemoryCredentialStore(session())
            let vault = vault(store), idp = SlowProvider()
            let provider = provider(session(), vault, idp)
            let refreshing = Task { try await provider.accessToken() }
            await idp.started.wait()
            if let next { try await vault.replace(with: next) } else { try await vault.clear() }
            idp.release.open()
            await #expect(throws: (any Error).self) { try await refreshing.value }
            #expect(store.load() == next)
        }
    }

    @Test func refreshRejectsAnIDTokenFromAnotherSignIn() async throws {
        let signer = TestSigner.es256()
        func refresh(_ changes: [String: Any]) async throws {
            let claims: [String: Any] = ["iss": metadata.issuer, "sub": "user-1", "aud": "triage-ios", "iat": 1000, "exp": 1300]
            let idToken = try signer.token(claims.merging(changes) { $1 })
            let transport = MockTransport([.json(200, #"{"access_token":"new","id_token":"\#(idToken)"}"#), .json(200, signer.jwks)])
            _ = try await OIDCClient(identity: identity, transport: transport, now: { [now] in now }).refresh(session())
        }
        try await refresh([:]) // the nonce is optional here
        try await refresh(["nonce": "n1"])
        await #expect(throws: OIDCError.invalidIDToken(.issuer)) { try await refresh(["iss": "https://evil.example.net"]) }
        await #expect(throws: OIDCError.invalidIDToken(.subject)) { try await refresh(["sub": "user-2"]) }
        await #expect(throws: OIDCError.invalidIDToken(.nonce)) { try await refresh(["nonce": "n2"]) }
    }

    // MARK: Exchange through the Triage server

    private func claims(nonce: String? = "n1", expiresAt: TimeInterval = 1300) -> [String: Any] {
        var claims: [String: Any] = ["iss": metadata.issuer, "sub": "user-1", "aud": "triage-ios", "iat": 1000, "exp": expiresAt]
        claims["nonce"] = nonce
        return claims
    }

    private func body(_ request: URLRequest) -> [String: String]? {
        request.httpBody.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
    }

    @Test func serverModeExchangesTheCodeThroughTriage() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(claims())
        let transport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","access_token":"opaque","refresh_token":"rt","expires_in":9999,"token_type":"Bearer"}"#),
            .json(200, signer.jwks),
        ])
        let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config, nonce: "n1")
        let home = SessionIdentity(server: try ServerConfiguration(userInput: "https://example.com/triage"))
        let tokens = try await OIDCClient(identity: home, transport: transport, now: { [now] in now })
            .exchange(code: "c", request: request, metadata: metadata, clientID: "triage-ios", mode: .server)

        #expect(transport.requests.map { $0.url?.absoluteString } == ["https://example.com/triage/api/auth/oidc/exchange", "https://auth.example.com/jwks"])
        #expect(body(transport.requests[0]) == [
            "code": "c", "code_verifier": request.pkce.verifier, "redirect_uri": "triage://auth/callback", "nonce": "n1",
        ])
        #expect(transport.redirects[0] == .refuse)
        // The ID token is what the server can check, so it is what gets sent, for as long as it is valid.
        #expect(tokens.bearerToken == idToken && tokens.expiresAt == Date(timeIntervalSince1970: 1300))
        #expect(tokens.exchangeMode == .server && tokens.refreshToken == "rt" && tokens.subject == "user-1")
    }

    @Test func serverModeStillVerifiesTheIDToken() async throws {
        let signer = TestSigner.es256()
        func problem(_ idToken: String?) async throws -> IDTokenProblem? {
            let field = idToken.map { #""id_token":"\#($0)","# } ?? ""
            let transport = MockTransport([.json(200, #"{\#(field)"access_token":"at"}"#), .json(200, signer.jwks)])
            var config = config
            config.scopes = "profile" // even then the server owes an ID token
            let request = try OIDCPKCEHelper.authorizationRequest(metadata: metadata, config: config, nonce: "n1")
            do {
                _ = try await OIDCClient(identity: identity, transport: transport, now: { [now] in now })
                    .exchange(code: "c", request: request, metadata: metadata, clientID: "triage-ios", mode: .server)
            } catch OIDCError.invalidIDToken(let problem) { return problem }
            return nil
        }
        #expect(try await problem(signer.token(claims())) == nil)
        #expect(try await problem(signer.token(claims(nonce: "other"))) == .nonce)
        #expect(try await problem(signer.token(claims(nonce: nil))) == .nonce)
        #expect(try await problem(signer.token(claims(expiresAt: 800))) == .expired)
        #expect(try await problem(TestSigner.es256().token(claims())) == .signature)
        #expect(try await problem(nil) == .missing)
    }

    @Test func serverModeRefreshesThroughTriageAndKeepsTheRefreshToken() async throws {
        var stored = session()
        guard case .oidc(var tokens) = stored.credential else { return }
        tokens.exchangeMode = .server
        stored.credential = .oidc(tokens)
        let signer = TestSigner.es256()
        let idToken = try signer.token(claims(nonce: nil, expiresAt: 5000))
        let store = InMemoryCredentialStore(try JSONDecoder().decode(StoredSession.self, from: JSONEncoder().encode(stored)))
        let transport = MockTransport([.json(200, #"{"id_token":"\#(idToken)","refresh_token":""}"#), .json(200, signer.jwks)])
        #expect(try await provider(stored, vault(store), transport).accessToken() == idToken)

        #expect(transport.requests[0].url?.absoluteString == "https://triage.example.com/api/auth/oidc/refresh")
        #expect(body(transport.requests[0]) == ["refresh_token": "r1"])
        guard case .oidc(let saved)? = store.load()?.credential else { Issue.record("session lost"); return }
        #expect(saved.refreshToken == "r1" && saved.exchangeMode == .server && saved.bearerToken == idToken)
        #expect(saved.expiresAt == Date(timeIntervalSince1970: 5000))
    }

    /// Only a refusal is a reason to sign in again. An outage is not.
    @Test func serverModeTellsRefusalFromOutage() async throws {
        var stored = session(expiresIn: -1)
        guard case .oidc(var tokens) = stored.credential else { return }
        tokens.exchangeMode = .server
        stored.credential = .oidc(tokens)
        func refresh(_ status: Int, _ code: String) async throws {
            let transport = MockTransport([.json(status, #"{"error":"\#(code)"}"#)])
            _ = try await OIDCClient(identity: identity, transport: transport).refresh(stored)
        }
        await #expect(throws: TriageAPIError.unauthenticated) { try await refresh(400, "invalid_grant") }
        await #expect(throws: TriageAPIError.unauthenticated) { try await refresh(400, "upstream_error") }
        await #expect(throws: TriageAPIError.unauthenticated) { try await refresh(401, "invalid_id_token") }
        await #expect(throws: OIDCError.tokenExchangeFailed("upstream_unavailable")) { try await refresh(502, "upstream_unavailable") }
        await #expect(throws: OIDCError.tokenExchangeFailed("oidc_exchange_disabled")) { try await refresh(503, "oidc_exchange_disabled") }
    }

    @Test func serverModeRefreshPreservesRotatedTokenWhenJWKSIsUnreachable() async throws {
        var stored = session(expiresIn: -1)
        guard case .oidc(var tokens) = stored.credential else { return }
        tokens.exchangeMode = .server
        stored.credential = .oidc(tokens)
        let signer = TestSigner.es256()
        let idToken = try signer.token(claims(nonce: nil, expiresAt: 5000))
        let store = InMemoryCredentialStore(try JSONDecoder().decode(StoredSession.self, from: JSONEncoder().encode(stored)))
        let transport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#),
            .failure(.timedOut),
        ])
        #expect(try await provider(stored, vault(store), transport).accessToken() == idToken)
        guard case .oidc(let saved)? = store.load()?.credential else { Issue.record("session lost"); return }
        #expect(saved.refreshToken == "r2" && saved.bearerToken == idToken)

        // Still rejects wrong subject even when JWKS is unreachable in server mode!
        let wrongSubToken = try signer.token(claims(nonce: nil, expiresAt: 5000).merging(["sub": "other-user"]) { $1 })
        let badTransport = MockTransport([
            .json(200, #"{"id_token":"\#(wrongSubToken)","refresh_token":"r3"}"#),
            .failure(.cannotFindHost),
        ])
        await #expect(throws: OIDCError.invalidIDToken(.subject)) {
            _ = try await OIDCClient(identity: identity, transport: badTransport, now: { [now] in now }).refresh(stored)
        }
    }

    @Test func serverModeRefreshRejectsNonConnectivityJWKSFailuresAndDirectModeRejectsTimeout() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(claims(nonce: nil, expiresAt: 5000))

        func makeSession(mode: TokenExchangeMode, jwksURI: URL? = metadata.jwksURI) -> StoredSession {
            var stored = session(expiresIn: -1)
            guard case .oidc(var tokens) = stored.credential else { return stored }
            tokens.exchangeMode = mode
            tokens.jwksURI = jwksURI
            stored.credential = .oidc(tokens)
            return stored
        }

        // Missing jwksURI in server mode must NOT fall back.
        let missingJWKSTransport = MockTransport([.json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#)])
        await #expect(throws: OIDCError.invalidIDToken(.keysUnavailable)) {
            _ = try await OIDCClient(identity: identity, transport: missingJWKSTransport, now: { [now] in now })
                .refresh(makeSession(mode: .server, jwksURI: nil))
        }

        // Malformed JWKS JSON (HTTP 200) in server mode must NOT fall back.
        let malformedJWKSTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#),
            .json(200, "{not-json"),
        ])
        await #expect(throws: OIDCError.invalidIDToken(.keysUnavailable)) {
            _ = try await OIDCClient(identity: identity, transport: malformedJWKSTransport, now: { [now] in now })
                .refresh(makeSession(mode: .server))
        }

        // HTTP 500 from JWKS endpoint in server mode must NOT fall back.
        let http500Transport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#),
            .json(500, #"{"error":"internal"}"#),
        ])
        await #expect(throws: OIDCError.invalidIDToken(.keysUnavailable)) {
            _ = try await OIDCClient(identity: identity, transport: http500Transport, now: { [now] in now })
                .refresh(makeSession(mode: .server))
        }

        // TLS trust failure in server mode must NOT fall back.
        let tlsTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#),
            .failure(.serverCertificateUntrusted),
        ])
        await #expect(throws: OIDCError.invalidIDToken(.keysUnavailable)) {
            _ = try await OIDCClient(identity: identity, transport: tlsTransport, now: { [now] in now })
                .refresh(makeSession(mode: .server))
        }

        // Direct mode with transient timeout must NOT fall back.
        let directTimeoutTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"r2"}"#),
            .failure(.timedOut),
        ])
        await #expect(throws: OIDCError.invalidIDToken(.keysUnavailable)) {
            _ = try await OIDCClient(identity: identity, transport: directTimeoutTransport, now: { [now] in now })
                .refresh(makeSession(mode: .direct))
        }
    }

    @Test func rejectedAPITokenNeedsSignIn() async throws {
        await #expect(throws: TriageAPIError.unauthenticated) {
            try await makeClient(MockTransport([.json(401, "{}")])).fetchMe()
        }
    }

    @Test func storedSessionRoundTrips() throws {
        let session = session()
        #expect(try JSONDecoder().decode(StoredSession.self, from: JSONEncoder().encode(session)) == session)
    }
}
