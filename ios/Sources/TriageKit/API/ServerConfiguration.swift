import Foundation

/// A validated Triage server address.
///
/// HTTPS only, because every request carries a bearer token. For local development and tests a caller can
/// opt in to plain HTTP with `allowInsecureLoopbackHTTP`, and then only for this very machine.
public struct ServerConfiguration: Codable, Hashable, Sendable {
    public enum ValidationError: Error, Equatable, LocalizedError {
        case empty
        case malformed
        case insecureHTTP

        public var errorDescription: String? {
            switch self {
            case .empty: L("Enter your Triage server address.")
            case .malformed: L("That doesn’t look like a server address. Try https://triage.example.com.")
            case .insecureHTTP: L("Use https:// for this server. Triage never sends your sign-in over plain http://.")
            }
        }
    }

    public let baseURL: URL

    /// Accepts what people type: a missing scheme becomes `https`, and trailing slashes are dropped.
    public init(userInput: String, allowInsecureLoopbackHTTP: Bool = false) throws {
        var text = userInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ValidationError.empty }
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil
        else { throw ValidationError.malformed }

        if scheme == "http", !(allowInsecureLoopbackHTTP && Self.isLoopback(host)) { throw ValidationError.insecureHTTP }

        components.scheme = scheme
        components.query = nil
        components.fragment = nil
        while components.path.hasSuffix("/") { components.path.removeLast() }
        guard let url = components.url else { throw ValidationError.malformed }
        baseURL = url
    }

    /// Set ``Swift/CodingUserInfoKey/allowInsecureLoopbackHTTP`` on the decoder to opt in here as well.
    public init(from decoder: any Decoder) throws {
        try self.init(
            userInput: decoder.singleValueContainer().decode(String.self),
            allowInsecureLoopbackHTTP: decoder.userInfo[.allowInsecureLoopbackHTTP] as? Bool ?? false
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(baseURL.absoluteString)
    }

    /// Builds a URL below the server from raw path segments, percent-encoding each one.
    public func url(path segments: [String], query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.percentEncodedPath += "/" + segments.map(Self.encodeSegment).joined(separator: "/")
        if !query.isEmpty { components.queryItems = query }
        return components.url!
    }

    /// True when `url` has the same scheme, host, and port as this server.
    public func isSameOrigin(_ url: URL) -> Bool {
        Self.origin(url) == Self.origin(baseURL)
    }

    static func origin(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        return "\(scheme)://\(url.host()?.lowercased() ?? ""):\(port)"
    }

    static func encodeSegment(_ segment: String) -> String {
        var allowed = CharacterSet.alphanumerics.intersection(CharacterSet(charactersIn: "\u{0}"..."\u{7F}"))
        allowed.insert(charactersIn: "-._~")
        return segment.addingPercentEncoding(withAllowedCharacters: allowed) ?? segment
    }

    public func isPermitted(allowInsecureLoopbackHTTP: Bool) -> Bool {
        Self.isSecure(baseURL, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
    }

    static func isSecure(_ url: URL, allowInsecureLoopbackHTTP: Bool) -> Bool {
        switch url.scheme?.lowercased() {
        case "https": true
        case "http": allowInsecureLoopbackHTTP && isLoopback(url.host() ?? "")
        default: false
        }
    }

    private static func isLoopback(_ host: String) -> Bool {
        ["localhost", "127.0.0.1", "::1"].contains(host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")))
    }
}

extension CodingUserInfoKey {
    public static let allowInsecureLoopbackHTTP = CodingUserInfoKey(rawValue: "triage.allow-insecure-loopback-http")!
}
