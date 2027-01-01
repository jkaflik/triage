import Foundation
import Testing
@testable import TriageKit

@Suite struct SessionAuthTests {
    private static let now = Date(timeIntervalSince1970: 1_700_000_000)
    private static let expiresAt = Date(timeIntervalSince1970: 1_700_003_600)
    private static let absoluteExpiresAt = Date(timeIntervalSince1970: 1_702_592_000)

    private static let oidcConfig = OidcPublicConfig(
        enabled: true,
        issuerURL: "https://auth.example.com",
        clientID: "triage-ios",
        scopes: "openid profile email"
    )
    private static let oidcMetadata = OIDCProviderMetadata(
        issuer: "https://auth.example.com",
        authorizationEndpoint: URL(string: "https://auth.example.com/authorize")!,
        tokenEndpoint: URL(string: "https://auth.example.com/token")!,
        jwksURI: URL(string: "https://auth.example.com/jwks")!
    )

    private func makeServer(_ urlString: String = "https://triage.example.com") throws -> ServerConfiguration {
        try ServerConfiguration(userInput: urlString)
    }

    private func makeSessionTokens(
        token: String = "tsb_initial_token",
        issuer: String = "https://auth.example.com",
        expiresAt: Date = Self.expiresAt,
        absoluteExpiresAt: Date = Self.absoluteExpiresAt
    ) -> SessionTokens {
        SessionTokens(
            token: token,
            issuer: issuer,
            expiresAt: expiresAt,
            absoluteExpiresAt: absoluteExpiresAt
        )
    }

    private func makeOIDCTokens(
        bearer: String = "id-token-1",
        issuer: String = "https://auth.example.com"
    ) -> OIDCTokens {
        OIDCTokens(
            bearerToken: bearer,
            refreshToken: "rt-1",
            expiresAt: Self.now.addingTimeInterval(300),
            tokenEndpoint: Self.oidcMetadata.tokenEndpoint,
            clientID: "triage-ios",
            issuer: issuer,
            jwksURI: Self.oidcMetadata.jwksURI,
            subject: "user-1",
            nonce: "n1"
        )
    }

    private func idClaims(nonce: String? = "n1", issuer: String = "https://auth.example.com") -> [String: Any] {
        var claims: [String: Any] = [
            "iss": issuer,
            "sub": "user-1",
            "aud": "triage-ios",
            "iat": Self.now.timeIntervalSince1970 - 10,
            "exp": Self.now.timeIntervalSince1970 + 300,
        ]
        if let nonce { claims["nonce"] = nonce }
        return claims
    }

    private func jsonBody(_ request: URLRequest) -> [String: String]? {
        request.httpBody.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
    }

    // MARK: Models & CredentialStore

    @Test func principalDecodesOptionalSessionExpiryFields() throws {
        let withExpiry = try decode(
            #"{"actor":"alice","scopes":["IncidentsRead"],"auth_method":"session","session_expires_at_ms":1700003600000,"session_absolute_expires_at_ms":1702592000000}"#,
            as: Principal.self
        )
        #expect(withExpiry.sessionExpiresAtMs == 1_700_003_600_000)
        #expect(withExpiry.sessionAbsoluteExpiresAtMs == 1_702_592_000_000)

        let withoutExpiry = try decode(
            #"{"actor":"alice","scopes":["IncidentsRead"],"auth_method":"oidc"}"#,
            as: Principal.self
        )
        #expect(withoutExpiry.sessionExpiresAtMs == nil)
        #expect(withoutExpiry.sessionAbsoluteExpiresAtMs == nil)

        let manual = Principal(actor: "alice", scopes: [.incidentsRead], authMethod: "api_token")
        #expect(manual.sessionExpiresAtMs == nil)
        #expect(manual.sessionAbsoluteExpiresAtMs == nil)
    }

    @Test func storedSessionRoundTripsSessionCredentialAndIssuer() throws {
        let server = try makeServer()
        let tokens = makeSessionTokens()
        let stored = StoredSession(server: server, sessionID: "s-1", credential: .session(tokens))

        let encoded = try JSONEncoder().encode(stored)
        let decoded = try JSONDecoder().decode(StoredSession.self, from: encoded)
        #expect(decoded == stored)
        #expect(decoded.issuer == "https://auth.example.com")
    }

    // MARK: OIDCClient.createSession

    @Test func createSessionHandlesSuccessFallbackAndForbidden() async throws {
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")

        // 200 with session token
        let okTransport = MockTransport([
            .json(200, #"{"session_token":"tsb_abc","expires_at_ms":1700003600000,"absolute_expires_at_ms":1702592000000}"#),
        ])
        let okResult = try await OIDCClient(identity: identity, transport: okTransport, now: { Self.now })
            .createSession(idToken: "idt-1", issuer: "https://auth.example.com")
        #expect(okResult == makeSessionTokens(token: "tsb_abc"))
        #expect(okTransport.requests.count == 1)
        let req = okTransport.requests[0]
        #expect(req.url?.absoluteString == "https://triage.example.com/api/auth/session")
        #expect(req.httpMethod == "POST")
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer idt-1")
        #expect(req.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(req.value(forHTTPHeaderField: "Origin") == nil)
        #expect(req.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(jsonBody(req) == ["session_mode": "token"])
        #expect(okTransport.redirects[0] == .refuse)

        // 200 without session_token (old server)
        let noTokenTransport = MockTransport([.json(200, #"{"authenticated":true}"#)])
        #expect(try await OIDCClient(identity: identity, transport: noTokenTransport)
            .createSession(idToken: "idt-1", issuer: "https://auth.example.com") == nil)

        // 403 forbidden throws TriageAPIError.server
        let forbiddenTransport = MockTransport([
            .json(403, #"{"error":"forbidden","message":"Not authorized"}"#),
        ])
        await #expect(throws: TriageAPIError.server(status: 403, code: "forbidden", message: "Not authorized")) {
            try await OIDCClient(identity: identity, transport: forbiddenTransport)
                .createSession(idToken: "idt-1", issuer: "https://auth.example.com")
        }

        // 403 forbidden_origin falls back to nil
        let originTransport = MockTransport([
            .json(403, #"{"error":"forbidden_origin","message":"Untrusted origin"}"#),
        ])
        #expect(try await OIDCClient(identity: identity, transport: originTransport)
            .createSession(idToken: "idt-1", issuer: "https://auth.example.com") == nil)

        // 404, 415, 503, and network failure all fall back to nil
        for reply: MockTransport.Reply in [
            .json(404, #"{"error":"not_found"}"#),
            .json(415, #"{"error":"unsupported_media_type"}"#),
            .json(503, #"{"error":"unavailable"}"#),
            .failure(.timedOut),
        ] {
            let transport = MockTransport([reply])
            #expect(try await OIDCClient(identity: identity, transport: transport)
                .createSession(idToken: "idt-1", issuer: "https://auth.example.com") == nil)
        }
    }

    // MARK: OIDCClient.exchangeForSession

    @Test func serverModeExchangeForSessionReturnsSessionAndRequestsTokenMode() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(idClaims())
        let server = try makeServer("https://example.com/triage")
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )
        let transport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","session_token":"tsb_srv","session_expires_at_ms":1700003600000,"session_absolute_expires_at_ms":1702592000000}"#),
            .json(200, signer.jwks),
        ])

        let outcome = try await OIDCClient(identity: identity, transport: transport, now: { Self.now })
            .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)

        #expect(outcome == .session(makeSessionTokens(token: "tsb_srv")))
        #expect(transport.requests.count == 2)
        #expect(transport.requests[0].url?.absoluteString == "https://example.com/triage/api/auth/oidc/exchange")
        #expect(jsonBody(transport.requests[0]) == [
            "code": "c",
            "code_verifier": request.pkce.verifier,
            "redirect_uri": "triage://auth/callback",
            "nonce": "n1",
            "session_mode": "token",
        ])
    }

    @Test func serverModeExchangeForSessionRevokesWhenIDTokenValidationFails() async throws {
        let signer = TestSigner.es256()
        let badIDToken = try signer.token(idClaims(nonce: "wrong-nonce"))
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )
        let transport = MockTransport([
            .json(200, #"{"id_token":"\#(badIDToken)","session_token":"tsb_leaked","session_expires_at_ms":1700003600000,"session_absolute_expires_at_ms":1702592000000}"#),
            .json(200, signer.jwks),
            .json(200, #"{}"#),
        ])

        await #expect(throws: OIDCError.invalidIDToken(.nonce)) {
            try await OIDCClient(identity: identity, transport: transport, now: { Self.now })
                .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)
        }

        #expect(transport.requests.count == 3)
        let logout = transport.requests[2]
        #expect(logout.url?.absoluteString == "https://triage.example.com/api/auth/session/logout")
        #expect(logout.httpMethod == "POST")
        #expect(logout.value(forHTTPHeaderField: "Authorization") == "Bearer tsb_leaked")
        #expect(logout.httpBody == Data("{}".utf8))
    }

    @Test func serverModeExchangeForSessionRevokesWhenIDTokenIsMissing() async throws {
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )
        let transport = MockTransport([
            .json(200, #"{"session_token":"tsb_no_id","session_expires_at_ms":1700003600000,"session_absolute_expires_at_ms":1702592000000}"#),
            .json(200, #"{}"#),
        ])

        await #expect(throws: OIDCError.invalidIDToken(.missing)) {
            try await OIDCClient(identity: identity, transport: transport, now: { Self.now })
                .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)
        }

        #expect(transport.requests.count == 2)
        let logout = transport.requests[1]
        #expect(logout.url?.absoluteString == "https://triage.example.com/api/auth/session/logout")
        #expect(logout.httpMethod == "POST")
        #expect(logout.value(forHTTPHeaderField: "Authorization") == "Bearer tsb_no_id")
        #expect(logout.httpBody == Data("{}".utf8))
    }

    @Test func serverModeExchangeForSessionRevokesWhenSessionExpiryIsInvalid() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(idClaims())
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )
        let transport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","session_token":"tsb_bad_exp","session_expires_at_ms":0,"session_absolute_expires_at_ms":1702592000000}"#),
            .json(200, signer.jwks),
            .json(200, #"{}"#),
        ])

        await #expect(throws: OIDCError.tokenExchangeFailed("invalid_response")) {
            try await OIDCClient(identity: identity, transport: transport, now: { Self.now })
                .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)
        }

        #expect(transport.requests.count == 3)
        let logout = transport.requests[2]
        #expect(logout.url?.absoluteString == "https://triage.example.com/api/auth/session/logout")
        #expect(logout.value(forHTTPHeaderField: "Authorization") == "Bearer tsb_bad_exp")
    }

    @Test func serverModeExchangeForSessionFallsBackToOIDCAndPropagatesForbidden() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(idClaims())
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )

        let fallbackTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"rt-1"}"#),
            .json(200, signer.jwks),
        ])
        let outcome = try await OIDCClient(identity: identity, transport: fallbackTransport, now: { Self.now })
            .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)
        guard case .oidc(let tokens) = outcome else {
            Issue.record("expected .oidc fallback, got \(outcome)")
            return
        }
        #expect(tokens.bearerToken == idToken)
        #expect(tokens.refreshToken == "rt-1")
        #expect(tokens.exchangeMode == .server)

        let forbiddenTransport = MockTransport([
            .json(403, #"{"error":"forbidden","message":"Blocked"}"#),
        ])
        await #expect(throws: TriageAPIError.server(status: 403, code: "forbidden", message: "Blocked")) {
            try await OIDCClient(identity: identity, transport: forbiddenTransport, now: { Self.now })
                .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .server)
        }
    }

    @Test func directModeExchangeForSessionCreatesSessionFallsBackAndPropagatesForbidden() async throws {
        let signer = TestSigner.es256()
        let idToken = try signer.token(idClaims())
        let server = try makeServer()
        let identity = SessionIdentity(server: server, sessionID: "s-1")
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: Self.oidcMetadata, config: Self.oidcConfig, nonce: "n1"
        )

        // Direct exchange + /api/auth/session success
        let okTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"rt-1"}"#),
            .json(200, signer.jwks),
            .json(200, #"{"session_token":"tsb_dir","expires_at_ms":1700003600000,"absolute_expires_at_ms":1702592000000}"#),
        ])
        let okOutcome = try await OIDCClient(identity: identity, transport: okTransport, now: { Self.now })
            .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .direct)
        #expect(okOutcome == .session(makeSessionTokens(token: "tsb_dir")))

        // Direct exchange + /api/auth/session 404 fallback
        let fallbackTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"rt-1"}"#),
            .json(200, signer.jwks),
            .json(404, #"{"error":"not_found"}"#),
        ])
        let fallbackOutcome = try await OIDCClient(identity: identity, transport: fallbackTransport, now: { Self.now })
            .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .direct)
        guard case .oidc(let tokens) = fallbackOutcome else {
            Issue.record("expected .oidc fallback, got \(fallbackOutcome)")
            return
        }
        #expect(tokens.bearerToken == idToken)

        // Direct exchange + /api/auth/session 403 forbidden rethrows
        let forbiddenTransport = MockTransport([
            .json(200, #"{"id_token":"\#(idToken)","refresh_token":"rt-1"}"#),
            .json(200, signer.jwks),
            .json(403, #"{"error":"forbidden","message":"Denied"}"#),
        ])
        await #expect(throws: TriageAPIError.server(status: 403, code: "forbidden", message: "Denied")) {
            try await OIDCClient(identity: identity, transport: forbiddenTransport, now: { Self.now })
                .exchangeForSession(code: "c", request: request, metadata: Self.oidcMetadata, clientID: "triage-ios", mode: .direct)
        }
    }

    // MARK: CredentialVault

    @Test func vaultSupportsSessionAccessReplacementExpiryAndUpgrade() async throws {
        let server = try makeServer()
        let oidcSession = StoredSession(server: server, sessionID: "s-1", credential: .oidc(makeOIDCTokens()))
        let store = InMemoryCredentialStore(oidcSession)
        let vault = CredentialVault(store: store, now: { Self.now })
        let oidcClient = OIDCClient(identity: oidcSession.identity, transport: MockTransport([]), now: { Self.now })

        // Upgrade fails for wrong identity or wrong issuer
        let wrongIdentity = SessionIdentity(server: server, sessionID: "other")
        #expect(try await vault.upgradeToSession(makeSessionTokens(), ifHolding: wrongIdentity) == false)
        #expect(try await vault.upgradeToSession(makeSessionTokens(issuer: "https://other.example.com"), ifHolding: oidcSession.identity) == false)
        #expect(store.load() == oidcSession)

        // Upgrade succeeds for matching identity and issuer
        let initial = makeSessionTokens(token: "tsb_one")
        #expect(try await vault.upgradeToSession(initial, ifHolding: oidcSession.identity) == true)
        guard case .session(let upgraded)? = store.load()?.credential else {
            Issue.record("expected .session after upgrade")
            return
        }
        #expect(upgraded == initial)

        // Subsequent upgrade returns false once already .session
        #expect(try await vault.upgradeToSession(makeSessionTokens(token: "tsb_two"), ifHolding: oidcSession.identity) == false)

        // accessToken returns session token
        let provider = SessionTokenProvider(session: store.load()!, vault: vault, oidc: oidcClient)
        #expect(try await provider.accessToken() == "tsb_one")

        // replacement returns nil when rejected matches current
        #expect(try await provider.replacement(forRejected: "tsb_one") == nil)

        // replaceReturningDisplaced returns the exact previous session
        let rotated = StoredSession(server: server, sessionID: "s-1", credential: .session(makeSessionTokens(token: "tsb_rotated")))
        let displacedByReplace = try await vault.replaceReturningDisplaced(with: rotated)
        #expect(displacedByReplace?.credential == .session(initial))
        #expect(try await provider.replacement(forRejected: "tsb_one") == "tsb_rotated")

        // updateSessionExpiry ignores mismatched identity and updates matching identity
        let newExpires = Self.expiresAt.addingTimeInterval(3600)
        let newAbsolute = Self.absoluteExpiresAt.addingTimeInterval(86_400)
        await vault.updateSessionExpiry(
            expiresAt: newExpires, absoluteExpiresAt: newAbsolute, ifHolding: wrongIdentity
        )
        guard case .session(let unchanged)? = store.load()?.credential else {
            Issue.record("expected .session after ignored expiry update")
            return
        }
        #expect(unchanged.expiresAt == Self.expiresAt)
        #expect(unchanged.absoluteExpiresAt == Self.absoluteExpiresAt)

        await vault.updateSessionExpiry(
            expiresAt: newExpires, absoluteExpiresAt: newAbsolute, ifHolding: rotated.identity
        )
        guard case .session(let updated)? = store.load()?.credential else {
            Issue.record("expected .session after expiry update")
            return
        }
        #expect(updated.expiresAt == newExpires)
        #expect(updated.absoluteExpiresAt == newAbsolute)
        #expect(updated.token == "tsb_rotated")

        // clearReturningDisplaced(ifHolding:) ignores wrong identity and returns cleared session on match
        #expect(try await vault.clearReturningDisplaced(ifHolding: wrongIdentity) == nil)
        #expect(store.load()?.identity == rotated.identity)
        let displacedByClear = try await vault.clearReturningDisplaced(ifHolding: rotated.identity)
        #expect(displacedByClear?.credential == .session(updated))
        #expect(store.load() == nil)

        // clearReturningDisplaced() returns the displaced session
        let finalSession = StoredSession(server: server, sessionID: "s-2", credential: .session(makeSessionTokens(token: "tsb_final")))
        #expect(try await vault.replaceReturningDisplaced(with: finalSession) == nil)
        let displacedFinal = try await vault.clearReturningDisplaced()
        #expect(displacedFinal == finalSession)
        #expect(store.load() == nil)
    }

    // MARK: NotificationSnapshotEnricher

    @Test func enricherUsesAbsoluteExpiryOnlyForSessionCredentials() async throws {
        let server = try makeServer()
        let state = SharedExtensionState(
            sessionID: "sess-1",
            serverURL: "https://triage.example.com",
            deviceID: "dev-1",
            actor: "alice",
            snapshotsEnabled: true
        )
        let userInfo: [AnyHashable: Any] = [
            "incident_id": "inc_fr_1",
            "source_type": "frigate",
            "device_id": "dev-1",
        ]
        let sampleJPEG = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02])
        let detailJSON = #"""
        {
          "incident": {
            "id": "inc_fr_1",
            "source_type": "frigate",
            "source_id": "default",
            "correlation_key": "frigate:perimeter",
            "title": "Person detected",
            "summary": "Front entrance",
            "severity": "Critical",
            "status": "New",
            "activity_state": "Live",
            "attributes": {"camera": "front_door"},
            "evidence_refs": [
              {"kind": "camera_snapshot", "id": "evt-1", "label": "Front", "local_path": "/sources/frigate/events/evt-1/snapshot.jpg"}
            ],
            "created_at_ms": 1700000000000
          },
          "delivery_attempts": []
        }
        """#

        // Sliding expiresAt is in the past, but absoluteExpiresAt is still valid -> allowed
        let slidingExpired = makeSessionTokens(
            token: "tsb_valid_abs",
            expiresAt: Self.now.addingTimeInterval(-60),
            absoluteExpiresAt: Self.now.addingTimeInterval(3600)
        )
        let okStore = InMemoryCredentialStore(StoredSession(server: server, sessionID: "sess-1", credential: .session(slidingExpired)))
        let okTransport = MockTransport([
            .json(200, detailJSON),
            .body(200, sampleJPEG, contentType: "image/jpeg"),
        ])
        let okResult = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: okStore,
            transport: okTransport,
            now: { Self.now }
        )
        #expect(okResult == .attached(NotificationSnapshotAttachment(data: sampleJPEG, fileExtension: "jpg")))
        #expect(okTransport.requests.first?.value(forHTTPHeaderField: "Authorization") == "Bearer tsb_valid_abs")

        // absoluteExpiresAt expired -> skipped with zero network calls
        let absExpired = makeSessionTokens(
            token: "tsb_expired_abs",
            expiresAt: Self.now.addingTimeInterval(3600),
            absoluteExpiresAt: Self.now
        )
        let expiredStore = InMemoryCredentialStore(StoredSession(server: server, sessionID: "sess-1", credential: .session(absExpired)))
        let emptyTransport = MockTransport([])
        let expiredResult = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: expiredStore,
            transport: emptyTransport,
            now: { Self.now }
        )
        #expect(expiredResult == .unavailable)
        #expect(emptyTransport.requests.isEmpty)
    }
}
