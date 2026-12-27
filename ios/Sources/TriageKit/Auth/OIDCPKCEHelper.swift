import CryptoKit
import Foundation

/// RFC 7636 proof key. Only the challenge ever appears in a URL.
public struct PKCEPair: Hashable, Sendable {
    public let verifier: String
    public let challenge: String
    public var method: String { "S256" }

    /// Returns `nil` unless `verifier` is 43–128 characters from the RFC 7636 unreserved set.
    public init?(verifier: String) {
        guard (43...128).contains(verifier.utf8.count),
              verifier.utf8.allSatisfy(Self.isUnreserved)
        else { return nil }
        self.verifier = verifier
        challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncodedString()
    }

    private static func isUnreserved(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
             UInt8(ascii: "0")...UInt8(ascii: "9"),
             UInt8(ascii: "-"), UInt8(ascii: "."), UInt8(ascii: "_"), UInt8(ascii: "~"): true
        default: false
        }
    }
}

/// Subset of the OpenID Provider discovery document the app needs.
public struct OIDCProviderMetadata: Codable, Hashable, Sendable {
    public var issuer: String
    public var authorizationEndpoint: URL
    public var tokenEndpoint: URL
    /// Where the provider publishes its ID token signing keys.
    public var jwksURI: URL?

    enum CodingKeys: String, CodingKey {
        case issuer
        case authorizationEndpoint = "authorization_endpoint"
        case tokenEndpoint = "token_endpoint"
        case jwksURI = "jwks_uri"
    }

    public init(issuer: String, authorizationEndpoint: URL, tokenEndpoint: URL, jwksURI: URL? = nil) {
        self.issuer = issuer
        self.authorizationEndpoint = authorizationEndpoint
        self.tokenEndpoint = tokenEndpoint
        self.jwksURI = jwksURI
    }
}

/// Everything needed to finish one sign-in attempt after the browser returns.
public struct OIDCAuthorizationRequest: Hashable, Sendable {
    public let url: URL
    public let state: String
    /// Ties the ID token to this attempt, so a token from another sign-in cannot be replayed into it.
    public let nonce: String
    /// The `openid` scope was requested, so a reply without an ID token is not acceptable.
    public let requiresIDToken: Bool
    public let pkce: PKCEPair
    public let redirectURI: String
}

public enum OIDCError: Error, Equatable, LocalizedError, Sendable {
    case notConfigured
    case insecureEndpoint
    case issuerMismatch
    case stateMismatch
    case missingCode
    case invalidIDToken(IDTokenProblem)
    case denied(code: String, description: String)
    case discoveryFailed
    /// Carries the OAuth error code or HTTP status, for the operator.
    case tokenExchangeFailed(String)

    public var errorDescription: String? {
        switch self {
        case .notConfigured: L("Single sign-on isn’t set up on this server. Use an API token instead.")
        case .insecureEndpoint: L("The identity provider must use https://.")
        case .issuerMismatch: L("The identity provider’s details don’t match this server’s settings.")
        case .stateMismatch, .missingCode: L("Sign-in was interrupted. Try again.")
        case .invalidIDToken: L("The identity provider’s reply couldn’t be verified, so you weren’t signed in. Try again.")
        case .denied(_, let description): DisplayText.sanitize(description, limit: 200, fallback: L("Sign-in was declined."))
        case .discoveryFailed: L("The identity provider didn’t answer. Try again later.")
        case .tokenExchangeFailed(let code):
            L("Sign-in couldn’t be completed (\(DisplayText.sanitize(code, limit: 60, fallback: "?"))). Try again.")
        }
    }
}

/// Pure building blocks of the Authorization Code + PKCE flow used with `ASWebAuthenticationSession`.
public enum OIDCPKCEHelper {
    public static let callbackScheme = "triage"
    public static let redirectURI = "triage://auth/callback"

    public static func makePKCE() -> PKCEPair {
        PKCEPair(verifier: randomURLSafeString(byteCount: 32))! // 32 bytes encode to 43 valid characters
    }

    public static func randomURLSafeString(byteCount: Int) -> String {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<byteCount).map { _ in UInt8.random(in: .min ... .max, using: &generator) }).base64URLEncodedString()
    }

    public static func discoveryURL(issuer: String, allowInsecureLoopbackHTTP: Bool = false) throws -> URL {
        var trimmed = issuer
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard let url = URL(string: trimmed + "/.well-known/openid-configuration") else { throw OIDCError.notConfigured }
        try requireSecure(url, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        return url
    }

    public static func authorizationRequest(
        metadata: OIDCProviderMetadata,
        config: OidcPublicConfig,
        pkce: PKCEPair = makePKCE(),
        state: String = randomURLSafeString(byteCount: 24),
        nonce: String = randomURLSafeString(byteCount: 24),
        redirectURI: String = redirectURI,
        allowInsecureLoopbackHTTP: Bool = false
    ) throws -> OIDCAuthorizationRequest {
        guard config.isUsable else { throw OIDCError.notConfigured }
        try requireSecure(metadata.authorizationEndpoint, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        guard var components = URLComponents(url: metadata.authorizationEndpoint, resolvingAgainstBaseURL: false) else {
            throw OIDCError.notConfigured
        }
        let parameters = [
            ("response_type", "code"),
            ("client_id", config.clientID),
            ("redirect_uri", redirectURI),
            ("scope", config.scopes),
            ("state", state),
            ("nonce", nonce),
            ("code_challenge", pkce.challenge),
            ("code_challenge_method", pkce.method),
        ]
        let existing = components.percentEncodedQuery.map { $0 + "&" } ?? ""
        components.percentEncodedQuery = existing + formEncode(parameters)
        guard let url = components.url else { throw OIDCError.notConfigured }
        return OIDCAuthorizationRequest(
            url: url, state: state, nonce: nonce,
            requiresIDToken: config.scopes.split(whereSeparator: \.isWhitespace).contains("openid"),
            pkce: pkce, redirectURI: redirectURI
        )
    }

    /// Extracts the authorization code, rejecting callbacks that do not belong to `request`.
    public static func code(from callback: URL, for request: OIDCAuthorizationRequest) throws -> String {
        guard let components = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              let expected = URLComponents(string: request.redirectURI),
              components.scheme?.lowercased() == expected.scheme?.lowercased(),
              components.host == expected.host, components.path == expected.path,
              components.port == nil, components.user == nil, components.password == nil, components.fragment == nil
        else { throw OIDCError.stateMismatch }
        // With two values, whoever checks one and whoever uses one may not mean the same.
        for name in ["code", "state", "error"] where (components.queryItems ?? []).count(where: { $0.name == name }) > 1 {
            throw OIDCError.stateMismatch
        }

        func value(_ name: String) -> String? { components.queryItems?.first { $0.name == name }?.value }
        guard value("state") == request.state else { throw OIDCError.stateMismatch }
        if let error = value("error") {
            let description = (value("error_description") ?? "").replacingOccurrences(of: "+", with: " ")
            throw OIDCError.denied(code: error, description: description)
        }
        guard let code = value("code"), !code.isEmpty else { throw OIDCError.missingCode }
        return code
    }

    static func requireSecure(_ url: URL, allowInsecureLoopbackHTTP: Bool = false) throws {
        guard ServerConfiguration.isSecure(url, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP) else {
            throw OIDCError.insecureEndpoint
        }
    }

    /// `application/x-www-form-urlencoded`, also safe inside a query string (`+` and `&` are escaped).
    static func formEncode(_ parameters: [(String, String)]) -> String {
        parameters
            .map { "\(ServerConfiguration.encodeSegment($0.0))=\(ServerConfiguration.encodeSegment($0.1))" }
            .joined(separator: "&")
    }
}

extension Data {
    func base64URLEncodedString() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
