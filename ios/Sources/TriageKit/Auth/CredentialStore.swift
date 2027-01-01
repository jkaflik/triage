import Foundation
import Security

public struct OIDCTokens: Codable, Hashable, Sendable {
    /// What this app sends to the Triage server: the ID token if the provider issued one, because that is the
    /// token made out to the client ID the server checks for. Access tokens may be opaque.
    public var bearerToken: String
    public var refreshToken: String?
    public var expiresAt: Date?
    public var tokenEndpoint: URL
    /// Decides where the refresh token goes: to `tokenEndpoint` or to the Triage server.
    public var exchangeMode: TokenExchangeMode
    public var clientID: String
    /// The issuer whose discovery document and ID token were verified at sign-in.
    public var issuer: String
    public var jwksURI: URL?
    /// `sub` and `nonce` of the sign-in's ID token. An ID token in a refresh reply has to repeat them.
    public var subject: String?
    public var nonce: String?

    public init(
        bearerToken: String, refreshToken: String?, expiresAt: Date?, tokenEndpoint: URL,
        exchangeMode: TokenExchangeMode = .direct, clientID: String, issuer: String, jwksURI: URL? = nil,
        subject: String? = nil, nonce: String? = nil
    ) {
        self.bearerToken = bearerToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
        self.tokenEndpoint = tokenEndpoint
        self.exchangeMode = exchangeMode
        self.clientID = clientID
        self.issuer = issuer
        self.jwksURI = jwksURI
        self.subject = subject
        self.nonce = nonce
    }
}

public struct SessionTokens: Codable, Hashable, Sendable {
    public var token: String
    public var issuer: String
    public var expiresAt: Date
    public var absoluteExpiresAt: Date

    public init(token: String, issuer: String, expiresAt: Date, absoluteExpiresAt: Date) {
        self.token = token
        self.issuer = issuer
        self.expiresAt = expiresAt
        self.absoluteExpiresAt = absoluteExpiresAt
    }
}

/// Names one sign-in on one server. Credentials are only ever handed out to the identity they belong to.
public struct SessionIdentity: Codable, Hashable, Sendable {
    public let serverURL: URL
    public let sessionID: String

    public init(server: ServerConfiguration, sessionID: String = UUID().uuidString) {
        serverURL = server.baseURL
        self.sessionID = sessionID
    }
}

/// How this device signs in, bound to the server it was issued for.
public struct StoredSession: Codable, Hashable, Sendable {
    public enum Credential: Codable, Hashable, Sendable {
        case apiToken(String)
        case oidc(OIDCTokens)
        case session(SessionTokens)
    }

    public let server: ServerConfiguration
    public let sessionID: String
    public var credential: Credential
    /// Kept here because it is needed when the server is down, holds a token, and must go when the session goes.
    public var watchdog: WatchdogConfig?
    /// The account's own name and avatar, so it can be shown before the server answers after a relaunch.
    public var profile: UserProfile?

    public init(
        server: ServerConfiguration, sessionID: String = UUID().uuidString, credential: Credential,
        watchdog: WatchdogConfig? = nil, profile: UserProfile? = nil
    ) {
        self.server = server
        self.sessionID = sessionID
        self.credential = credential
        self.watchdog = watchdog
        self.profile = profile
    }

    public var identity: SessionIdentity { SessionIdentity(server: server, sessionID: sessionID) }

    /// The verified OIDC issuer, or `nil` for an API token.
    public var issuer: String? {
        switch credential {
        case .oidc(let tokens): tokens.issuer
        case .session(let tokens): tokens.issuer
        case .apiToken: nil
        }
    }
}

public protocol CredentialStore: Sendable {
    func load() throws -> StoredSession?
    func save(_ session: StoredSession) throws
    func clear() throws
}

public struct KeychainError: Error, Equatable, LocalizedError {
    public let status: OSStatus
    public var errorDescription: String? { L("The sign-in could not be stored securely (\(Int(status))).") }
}

/// Keychain-backed session, readable after first unlock so lock-screen actions and notification
/// extensions work while the phone is locked, and never synced or restored to another device.
public struct KeychainCredentialStore: CredentialStore {
    private let service: String
    private let account = "session"
    private let accessGroup: String?
    private let allowInsecureLoopbackHTTP: Bool

    public init(
        service: String = "triage.session",
        accessGroup: String? = nil,
        allowInsecureLoopbackHTTP: Bool = false
    ) {
        self.service = service
        let cleanGroup = accessGroup?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.accessGroup = (cleanGroup?.isEmpty == false) ? cleanGroup : nil
        self.allowInsecureLoopbackHTTP = allowInsecureLoopbackHTTP
    }

    private func query(accessGroup group: String?) -> [CFString: Any] {
        var dict: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        if let group {
            dict[kSecAttrAccessGroup] = group
        }
        return dict
    }

    private func loadRaw(accessGroup group: String?) throws -> Data? {
        var lookup = query(accessGroup: group)
        lookup[kSecReturnData] = true
        lookup[kSecMatchLimit] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw KeychainError(status: status) }
        return data
    }

    public func load() throws -> StoredSession? {
        guard let data = try loadRaw(accessGroup: accessGroup) else { return nil }
        let decoder = JSONDecoder()
        decoder.userInfo[.allowInsecureLoopbackHTTP] = allowInsecureLoopbackHTTP
        return try decoder.decode(StoredSession.self, from: data)
    }

    public func save(_ session: StoredSession) throws {
        let data = try JSONEncoder().encode(session)
        let attributes: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let primaryQuery = query(accessGroup: accessGroup)
        var status = SecItemUpdate(primaryQuery as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(primaryQuery.merging(attributes) { $1 } as CFDictionary, nil)
            if status == errSecDuplicateItem {
                status = SecItemUpdate(primaryQuery as CFDictionary, attributes as CFDictionary)
            }
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear() throws {
        let status = SecItemDelete(query(accessGroup: accessGroup) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// Non-persistent store for tests and previews.
public final class InMemoryCredentialStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var session: StoredSession?

    public init(_ session: StoredSession? = nil) { self.session = session }
    public func load() -> StoredSession? { lock.withLock { session } }
    public func save(_ session: StoredSession) { lock.withLock { self.session = session } }
    public func clear() { lock.withLock { session = nil } }
}
