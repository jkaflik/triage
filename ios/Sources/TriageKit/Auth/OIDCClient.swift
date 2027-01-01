import Foundation

/// Result of completing an OIDC authorization-code exchange when requesting a durable session.
public enum OIDCExchangeOutcome: Hashable, Sendable {
    case session(SessionTokens)
    case oidc(OIDCTokens)
}

/// Signs one session in and keeps it signed in: discovery, code exchange, and token refresh.
///
/// Codes and refresh tokens go to the identity provider, or to the session's own Triage server when that holds
/// the client secret (``TokenExchangeMode/server``). ID tokens are verified here either way.
public struct OIDCClient: Sendable {
    /// The only session this client exchanges or refreshes tokens for.
    public let identity: SessionIdentity
    private let transport: any HTTPTransport
    private let allowInsecureLoopbackHTTP: Bool
    private let now: @Sendable () -> Date
    private let keys: JWKSCache

    private enum JWKSFetchFailure: Error {
        case transientConnectivity(URLError)
    }

    private static let transientConnectivityCodes: Set<URLError.Code> = [
        .timedOut,
        .notConnectedToInternet,
        .cannotFindHost,
        .cannotConnectToHost,
        .dnsLookupFailed,
        .networkConnectionLost,
        .internationalRoamingOff,
        .dataNotAllowed,
        .callIsActive,
    ]

    private static let maximumReplySize = 1024 * 1024

    public init(
        identity: SessionIdentity, transport: any HTTPTransport = URLSessionTransport(),
        allowInsecureLoopbackHTTP: Bool = false, now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.identity = identity
        self.transport = transport
        self.allowInsecureLoopbackHTTP = allowInsecureLoopbackHTTP
        self.now = now
        keys = JWKSCache()
    }

    public func discover(_ config: OidcPublicConfig) async throws -> OIDCProviderMetadata {
        guard config.isUsable else { throw OIDCError.notConfigured }
        let url = try OIDCPKCEHelper.discoveryURL(issuer: config.issuerURL, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        let (data, response) = try await transport.data(
            for: URLRequest(url: url, timeoutInterval: 10), maximumBytes: Self.maximumReplySize
        )
        guard response.statusCode == 200,
              let metadata = try? JSONDecoder().decode(OIDCProviderMetadata.self, from: data)
        else { throw OIDCError.discoveryFailed }
        // Exactly, trailing slash included (OpenID Connect Discovery 4.3). ID tokens have to repeat it too.
        guard metadata.issuer == config.issuerURL else { throw OIDCError.issuerMismatch }
        for endpoint in [metadata.authorizationEndpoint, metadata.tokenEndpoint, metadata.jwksURI].compactMap({ $0 }) {
            try requireSecure(endpoint)
        }
        return metadata
    }

    public func exchange(
        code: String, request: OIDCAuthorizationRequest, metadata: OIDCProviderMetadata, clientID: String,
        mode: TokenExchangeMode = .direct
    ) async throws -> OIDCTokens {
        let reply: TokenReply
        switch mode {
        case .direct:
            reply = try await providerRequest([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", request.redirectURI),
                ("client_id", clientID),
                ("code_verifier", request.pkce.verifier),
            ], endpoint: metadata.tokenEndpoint, isRefresh: false)
        case .server:
            reply = try await serverRequest("exchange", [
                "code": code, "code_verifier": request.pkce.verifier, "redirect_uri": request.redirectURI,
                "nonce": request.nonce,
            ], isRefresh: false)
        }

        return try await verifyAndBuildOIDCTokens(
            reply: reply, request: request, metadata: metadata, clientID: clientID, mode: mode
        )
    }

    /// Exchanges an authorization code while requesting a durable native Bearer session (`session_mode: "token"`).
    /// Falls back to `.oidc(tokens)` when the server does not support durable Bearer sessions.
    public func exchangeForSession(
        code: String, request: OIDCAuthorizationRequest, metadata: OIDCProviderMetadata, clientID: String,
        mode: TokenExchangeMode = .direct
    ) async throws -> OIDCExchangeOutcome {
        switch mode {
        case .server:
            let reply = try await serverRequest("exchange", [
                "code": code, "code_verifier": request.pkce.verifier, "redirect_uri": request.redirectURI,
                "nonce": request.nonce, "session_mode": "token",
            ], isRefresh: false, throwForbidden: true)
            if let sessionToken = reply.sessionToken {
                let tokens: OIDCTokens
                do {
                    tokens = try await verifyAndBuildOIDCTokens(
                        reply: reply, request: request, metadata: metadata, clientID: clientID, mode: .server
                    )
                } catch {
                    await revokeSession(token: sessionToken)
                    throw error
                }
                guard let expiresMs = reply.sessionExpiresAtMs, expiresMs > 0,
                      let absoluteMs = reply.sessionAbsoluteExpiresAtMs, absoluteMs > 0
                else {
                    await revokeSession(token: sessionToken)
                    throw OIDCError.tokenExchangeFailed("invalid_response")
                }
                return .session(SessionTokens(
                    token: sessionToken,
                    issuer: tokens.issuer,
                    expiresAt: Date(epochMilliseconds: expiresMs),
                    absoluteExpiresAt: Date(epochMilliseconds: absoluteMs)
                ))
            }
            return .oidc(try await verifyAndBuildOIDCTokens(
                reply: reply, request: request, metadata: metadata, clientID: clientID, mode: .server
            ))
        case .direct:
            let reply = try await providerRequest([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", request.redirectURI),
                ("client_id", clientID),
                ("code_verifier", request.pkce.verifier),
            ], endpoint: metadata.tokenEndpoint, isRefresh: false)
            let tokens = try await verifyAndBuildOIDCTokens(
                reply: reply, request: request, metadata: metadata, clientID: clientID, mode: .direct
            )
            if let idToken = reply.idToken,
               let sessionTokens = try await createSession(idToken: idToken, issuer: metadata.issuer)
            {
                return .session(sessionTokens)
            }
            return .oidc(tokens)
        }
    }

    /// Exchanges a verified OIDC ID token for a durable native Bearer session via `POST /api/auth/session`.
    /// Returns `nil` when the server does not support token sessions (or rejects the origin check).
    /// Rethrows `TriageAPIError.server(status: 403, code: "forbidden", ...)` when access is denied.
    public func createSession(idToken: String, issuer: String) async throws -> SessionTokens? {
        guard !idToken.isEmpty else { return nil }
        let url = identity.serverURL.appending(path: "api/auth/session")
        try requireSecure(url)
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("Bearer \(idToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(#"{"session_mode":"token"}"#.utf8)
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await transport.data(
                for: request, maximumBytes: Self.maximumReplySize, redirects: .refuse
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return nil
        }
        if response.statusCode == 200 {
            guard let reply = try? JSONDecoder().decode(SessionReply.self, from: data),
                  let token = reply.sessionToken,
                  let expiresMs = reply.expiresAtMs, expiresMs > 0,
                  let absoluteMs = reply.absoluteExpiresAtMs, absoluteMs > 0
            else { return nil }
            return SessionTokens(
                token: token,
                issuer: issuer,
                expiresAt: Date(epochMilliseconds: expiresMs),
                absoluteExpiresAt: Date(epochMilliseconds: absoluteMs)
            )
        }
        if response.statusCode == 403,
           let failure = try? JSONDecoder().decode(TokenFailure.self, from: data),
           failure.error == "forbidden"
        {
            throw TriageAPIError.server(status: 403, code: "forbidden", message: failure.message ?? "")
        }
        return nil
    }

    /// Best-effort revocation of a durable native Bearer session. Never throws.
    public func revokeSession(token: String) async {
        guard !token.isEmpty else { return }
        let url = identity.serverURL.appending(path: "api/auth/session/logout")
        guard (try? requireSecure(url)) != nil else { return }
        var request = URLRequest(url: url, timeoutInterval: 5)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data("{}".utf8)
        _ = try? await transport.data(for: request, maximumBytes: Self.maximumReplySize, redirects: .refuse)
    }

    private func verifyAndBuildOIDCTokens(
        reply: TokenReply, request: OIDCAuthorizationRequest, metadata: OIDCProviderMetadata,
        clientID: String, mode: TokenExchangeMode
    ) async throws -> OIDCTokens {
        var claims: OIDCIDTokenVerifier.Claims?
        if let idToken = reply.idToken {
            claims = try await verify(
                idToken, issuer: metadata.issuer, clientID: clientID, jwksURI: metadata.jwksURI,
                nonce: .required(request.nonce)
            )
        } else if request.requiresIDToken || mode == .server {
            throw OIDCError.invalidIDToken(.missing)
        }
        return OIDCTokens(
            bearerToken: try bearer(reply), refreshToken: reply.refreshToken, expiresAt: expiry(reply, claims),
            tokenEndpoint: metadata.tokenEndpoint, exchangeMode: mode, clientID: clientID, issuer: metadata.issuer,
            jwksURI: metadata.jwksURI, subject: claims?.subject, nonce: claims == nil ? nil : request.nonce
        )
    }

    public func refresh(_ session: StoredSession) async throws -> OIDCTokens {
        guard session.identity == identity, case .oidc(let tokens) = session.credential,
              let refreshToken = tokens.refreshToken
        else { throw TriageAPIError.unauthenticated }
        let reply = switch tokens.exchangeMode {
        case .direct:
            try await providerRequest([
                ("grant_type", "refresh_token"),
                ("refresh_token", refreshToken),
                ("client_id", tokens.clientID),
            ], endpoint: tokens.tokenEndpoint, isRefresh: true)
        case .server:
            try await serverRequest("refresh", ["refresh_token": refreshToken], isRefresh: true)
        }

        // Optional in a refresh reply (OpenID Connect Core 12.2), but it must describe the same sign-in.
        var claims: OIDCIDTokenVerifier.Claims?
        if let idToken = reply.idToken {
            do {
                claims = try await verify(
                    idToken, issuer: tokens.issuer, clientID: tokens.clientID, jwksURI: tokens.jwksURI,
                    nonce: .ifPresent(tokens.nonce),
                    propagateConnectivityError: tokens.exchangeMode == .server
                )
            } catch JWKSFetchFailure.transientConnectivity {
                // In server exchange mode, Triage's HTTPS /api/auth/oidc/refresh endpoint already
                // verified the ID token signature against the provider's JWKS. If the device cannot
                // directly reach jwksURI due to a transient connectivity error (e.g. a network/VPN
                // transition), validate all claims locally so a newly rotated single-use refresh
                // token is never discarded.
                let parsed = try OIDCIDTokenVerifier.parse(idToken)
                claims = try parsed.validateClaims(
                    issuer: tokens.issuer, clientID: tokens.clientID,
                    nonce: .ifPresent(tokens.nonce), now: now()
                )
            }
            if let subject = tokens.subject, subject != claims?.subject { throw OIDCError.invalidIDToken(.subject) }
        }
        var fresh = tokens
        fresh.bearerToken = try bearer(reply)
        fresh.refreshToken = reply.refreshToken ?? refreshToken
        fresh.expiresAt = expiry(reply, claims)
        return fresh
    }

    private func bearer(_ reply: TokenReply) throws -> String {
        guard let token = reply.idToken ?? reply.accessToken else { throw OIDCError.tokenExchangeFailed("invalid_response") }
        return token
    }

    /// `expires_in` describes the access token, so it counts only if that is the token in use.
    private func expiry(_ reply: TokenReply, _ claims: OIDCIDTokenVerifier.Claims?) -> Date? {
        if let claims { return Date(timeIntervalSince1970: claims.expiresAt) }
        return reply.expiresIn.map { now().addingTimeInterval($0) }
    }

    private func requireSecure(_ url: URL) throws {
        try OIDCPKCEHelper.requireSecure(url, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
    }

    // MARK: ID token

    private func verify(
        _ idToken: String, issuer: String, clientID: String, jwksURI: URL?, nonce: OIDCIDTokenVerifier.NonceRule,
        propagateConnectivityError: Bool = false
    ) async throws -> OIDCIDTokenVerifier.Claims {
        guard let jwksURI else { throw OIDCError.invalidIDToken(.keysUnavailable) }
        let token = try OIDCIDTokenVerifier.parse(idToken)
        // If the known keys don't fit, the provider has probably rotated them, so look once more.
        let cached = await keys.keys(from: jwksURI) ?? []
        if (try? token.verifySignature(with: cached)) == nil {
            let fetched: [JSONWebKey]
            do {
                fetched = try await fetchKeys(jwksURI)
            } catch JWKSFetchFailure.transientConnectivity where !propagateConnectivityError {
                throw OIDCError.invalidIDToken(.keysUnavailable)
            }
            try token.verifySignature(with: fetched)
        }
        return try token.validateClaims(issuer: issuer, clientID: clientID, nonce: nonce, now: now())
    }

    private func fetchKeys(_ url: URL) async throws -> [JSONWebKey] {
        try requireSecure(url)
        let (data, response): (Data, HTTPURLResponse)
        do {
            (data, response) = try await transport.data(
                for: URLRequest(url: url, timeoutInterval: 10), maximumBytes: Self.maximumReplySize
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where Self.transientConnectivityCodes.contains(error.code) {
            throw JWKSFetchFailure.transientConnectivity(error)
        } catch {
            throw OIDCError.invalidIDToken(.keysUnavailable)
        }
        guard response.statusCode == 200, let set = try? JSONDecoder().decode(JSONWebKeySet.self, from: data) else {
            throw OIDCError.invalidIDToken(.keysUnavailable)
        }
        await keys.store(set.keys, from: url)
        return set.keys
    }

    // MARK: Token requests

    /// Empty strings count as absent, because not every server leaves unknown fields out.
    private struct TokenReply: Decodable {
        let accessToken: String?
        let refreshToken: String?
        let idToken: String?
        let expiresIn: Double?
        let sessionToken: String?
        let sessionExpiresAtMs: Int64?
        let sessionAbsoluteExpiresAtMs: Int64?

        enum CodingKeys: String, CodingKey {
            case accessToken = "access_token"
            case refreshToken = "refresh_token"
            case idToken = "id_token"
            case expiresIn = "expires_in"
            case sessionToken = "session_token"
            case sessionExpiresAtMs = "session_expires_at_ms"
            case sessionAbsoluteExpiresAtMs = "session_absolute_expires_at_ms"
        }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            func text(_ key: CodingKeys) throws -> String? {
                try c.decodeIfPresent(String.self, forKey: key).flatMap { $0.isEmpty ? nil : $0 }
            }
            accessToken = try text(.accessToken)
            refreshToken = try text(.refreshToken)
            idToken = try text(.idToken)
            expiresIn = try c.decodeIfPresent(Double.self, forKey: .expiresIn).flatMap { $0 > 0 ? $0 : nil }
            sessionToken = try text(.sessionToken)
            sessionExpiresAtMs = try c.decodeIfPresent(Int64.self, forKey: .sessionExpiresAtMs)
            sessionAbsoluteExpiresAtMs = try c.decodeIfPresent(Int64.self, forKey: .sessionAbsoluteExpiresAtMs)
        }
    }

    private struct SessionReply: Decodable {
        let sessionToken: String?
        let expiresAtMs: Int64?
        let absoluteExpiresAtMs: Int64?

        enum CodingKeys: String, CodingKey {
            case sessionToken = "session_token"
            case expiresAtMs = "expires_at_ms"
            case absoluteExpiresAtMs = "absolute_expires_at_ms"
        }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            sessionToken = try c.decodeIfPresent(String.self, forKey: .sessionToken).flatMap { $0.isEmpty ? nil : $0 }
            expiresAtMs = try c.decodeIfPresent(Int64.self, forKey: .expiresAtMs)
            absoluteExpiresAtMs = try c.decodeIfPresent(Int64.self, forKey: .absoluteExpiresAtMs)
        }
    }

    private struct TokenFailure: Decodable {
        let error: String
        let message: String?
    }

    private func providerRequest(
        _ parameters: [(String, String)], endpoint: URL, isRefresh: Bool
    ) async throws -> TokenReply {
        var request = URLRequest(url: endpoint, timeoutInterval: 10)
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(OIDCPKCEHelper.formEncode(parameters).utf8)
        return try await tokenRequest(request) { _, code in isRefresh && code == "invalid_grant" }
    }

    /// `POST /api/auth/oidc/<action>` on the server this session belongs to, and on no other.
    private func serverRequest(
        _ action: String, _ body: [String: String], isRefresh: Bool, throwForbidden: Bool = false
    ) async throws -> TokenReply {
        // The server waits for the provider in turn, so it gets more time.
        var request = URLRequest(
            url: identity.serverURL.appending(path: "api/auth/oidc/\(action)"), timeoutInterval: 20
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        // It passes on every refusal by the provider as 400, whatever words the provider used.
        return try await tokenRequest(request, throwForbidden: throwForbidden) { status, _ in
            isRefresh && [400, 401].contains(status)
        }
    }

    /// - Parameter needsSignIn: Whether a failure means that only a new sign-in helps.
    private func tokenRequest(
        _ original: URLRequest, throwForbidden: Bool = false,
        needsSignIn: (_ status: Int, _ code: String?) -> Bool
    ) async throws -> TokenReply {
        var request = original
        try requireSecure(request.url!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        // The body holds a code or a refresh token. No redirect may carry it elsewhere.
        let (data, response) = try await transport.data(
            for: request, maximumBytes: Self.maximumReplySize, redirects: .refuse
        )
        if response.statusCode == 200, let reply = try? JSONDecoder().decode(TokenReply.self, from: data) { return reply }
        let failure = try? JSONDecoder().decode(TokenFailure.self, from: data)
        if response.statusCode == 403, throwForbidden, let failure, failure.error == "forbidden" {
            throw TriageAPIError.server(status: 403, code: "forbidden", message: failure.message ?? "")
        }
        if needsSignIn(response.statusCode, failure?.error) { throw TriageAPIError.unauthenticated }
        throw OIDCError.tokenExchangeFailed(failure?.error ?? String(response.statusCode))
    }
}

/// Signing keys by the URL they came from.
private actor JWKSCache {
    private var entries: [URL: [JSONWebKey]] = [:]
    func keys(from url: URL) -> [JSONWebKey]? { entries[url] }
    func store(_ keys: [JSONWebKey], from url: URL) { entries[url] = keys }
}
