import Foundation

/// Who talks to the identity provider's token endpoint.
public enum TokenExchangeMode: String, Codable, Hashable, Sendable {
    /// This app, as a public client.
    case direct
    /// The Triage server, for providers that insist on a client secret. The secret never reaches the phone.
    case server
}

/// Public sign-in settings from `GET /api/auth/config`.
public struct OidcPublicConfig: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var issuerURL: String
    public var clientID: String
    /// Space-separated OAuth scopes chosen by the server operator.
    public var scopes: String
    public var proxyAuthEnabled: Bool
    public var tokenExchangeMode: TokenExchangeMode

    enum CodingKeys: String, CodingKey {
        case enabled, scopes
        case tokenExchangeMode = "token_exchange_mode"
        case issuerURL = "issuer_url"
        case clientID = "client_id"
        case proxyAuthEnabled = "proxy_auth_enabled"
    }

    public init(
        enabled: Bool = false, issuerURL: String = "", clientID: String = "",
        scopes: String = "openid profile email groups", proxyAuthEnabled: Bool = false,
        tokenExchangeMode: TokenExchangeMode = .direct
    ) {
        self.enabled = enabled
        self.issuerURL = issuerURL
        self.clientID = clientID
        self.scopes = scopes
        self.proxyAuthEnabled = proxyAuthEnabled
        self.tokenExchangeMode = tokenExchangeMode
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.value(.enabled, default: false)
        issuerURL = try c.value(.issuerURL, default: "")
        clientID = try c.value(.clientID, default: "")
        scopes = try c.value(.scopes, default: "openid profile email groups")
        proxyAuthEnabled = try c.value(.proxyAuthEnabled, default: false)
        tokenExchangeMode = TokenExchangeMode(rawValue: try c.value(.tokenExchangeMode, default: "")) ?? .direct
    }

    /// True when the server published enough to start an Authorization Code + PKCE flow.
    public var isUsable: Bool { enabled && !issuerURL.isEmpty && !clientID.isEmpty }
}

public enum PrincipalRole: String, Codable, Hashable, Sendable {
    case admin
    case responder
}

/// The authenticated caller from `GET /api/auth/me`.
public struct Principal: Codable, Hashable, Sendable {
    public var actor: String
    public var email: String
    public var groups: [String]
    public var scopes: [PrincipalScope]
    public var role: PrincipalRole
    /// Contacts this account may register a phone for, with the server's own word on whether push is enabled.
    /// Empty when the server says there are none, `nil` when an older server says nothing about it.
    public var eligibleContacts: [Contact]?
    public var authMethod: String
    /// The external Watchdog that listens for this server, or `nil` if the operator has not published one.
    public var watchdog: WatchdogConfig?
    /// This account's name and avatar, when the server supports profiles.
    public var profile: UserProfile?
    /// Sliding session expiration timestamp (ms since epoch), when authenticated via a durable session.
    public var sessionExpiresAtMs: Int64?
    /// Absolute session expiration timestamp (ms since epoch), when authenticated via a durable session.
    public var sessionAbsoluteExpiresAtMs: Int64?

    enum CodingKeys: String, CodingKey {
        case actor, email, groups, scopes, role, watchdog, profile
        case eligibleContacts = "eligible_contacts"
        case authMethod = "auth_method"
        case sessionExpiresAtMs = "session_expires_at_ms"
        case sessionAbsoluteExpiresAtMs = "session_absolute_expires_at_ms"
    }

    public init(
        actor: String, email: String = "", groups: [String] = [],
        scopes: [PrincipalScope], role: PrincipalRole? = nil, eligibleContacts: [Contact]? = nil, authMethod: String,
        watchdog: WatchdogConfig? = nil, profile: UserProfile? = nil,
        sessionExpiresAtMs: Int64? = nil, sessionAbsoluteExpiresAtMs: Int64? = nil
    ) {
        self.actor = actor
        self.email = email
        self.groups = groups
        self.scopes = scopes
        self.role = role ?? (scopes.contains(.admin) ? .admin : .responder)
        self.eligibleContacts = eligibleContacts
        self.authMethod = authMethod
        self.watchdog = watchdog
        self.profile = profile
        self.sessionExpiresAtMs = sessionExpiresAtMs
        self.sessionAbsoluteExpiresAtMs = sessionAbsoluteExpiresAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            actor: try c.decode(String.self, forKey: .actor),
            email: try c.value(.email, default: ""),
            groups: try c.value(.groups, default: []),
            scopes: try c.value(.scopes, default: []),
            role: PrincipalRole(rawValue: try c.value(.role, default: "")),
            eligibleContacts: try c.decodeIfPresent([Contact].self, forKey: .eligibleContacts),
            authMethod: try c.value(.authMethod, default: ""),
            // An extra. Nobody may be locked out of the app because of it.
            watchdog: try? c.decodeIfPresent(WatchdogConfig.self, forKey: .watchdog),
            profile: try? c.decodeIfPresent(UserProfile.self, forKey: .profile),
            sessionExpiresAtMs: try c.decodeIfPresent(Int64.self, forKey: .sessionExpiresAtMs),
            sessionAbsoluteExpiresAtMs: try c.decodeIfPresent(Int64.self, forKey: .sessionAbsoluteExpiresAtMs)
        )
    }

    public func has(_ scope: PrincipalScope) -> Bool {
        scopes.contains(.admin) || scopes.contains(scope)
    }
}

/// A responder who can be paged. A device receives pushes only for the contact it is registered to.
public struct Contact: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var role: String
    public var pushEnabled: Bool
    public var isExternal: Bool

    // The phone number is deliberately not decoded: the app has no use for it.
    enum CodingKeys: String, CodingKey {
        case id, name, role
        case pushEnabled = "push_enabled"
        case isExternal = "is_external"
    }

    public init(id: String, name: String, role: String = "responder", pushEnabled: Bool = true, isExternal: Bool = false) {
        self.id = id
        self.name = name
        self.role = role
        self.pushEnabled = pushEnabled
        self.isExternal = isExternal
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        role = try c.value(.role, default: "responder")
        // Never promise a page the server has not promised.
        pushEnabled = try c.value(.pushEnabled, default: false)
        isExternal = try c.value(.isExternal, default: false)
    }
}

public enum APNsEnvironment: String, Codable, Hashable, Sendable {
    case development
    case production
}

public struct DeviceRecord: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var contactID: String
    public var name: String
    public var platform: String
    public var apnsToken: String
    public var environment: String
    public var criticalAlertsEnabled: Bool
    public var liveActivitiesEnabled: Bool
    public var pushToStartToken: String
    public var registeredAtMs: Int64
    public var lastSeenAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case id, name, platform, environment
        case contactID = "contact_id"
        case apnsToken = "apns_token"
        case criticalAlertsEnabled = "critical_alerts_enabled"
        case liveActivitiesEnabled = "live_activities_enabled"
        case pushToStartToken = "push_to_start_token"
        case registeredAtMs = "registered_at_ms"
        case lastSeenAtMs = "last_seen_at_ms"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        contactID = try c.decode(String.self, forKey: .contactID)
        name = try c.value(.name, default: "")
        platform = try c.value(.platform, default: "ios")
        apnsToken = try c.value(.apnsToken, default: "")
        environment = try c.value(.environment, default: "production")
        criticalAlertsEnabled = try c.value(.criticalAlertsEnabled, default: false)
        liveActivitiesEnabled = try c.value(.liveActivitiesEnabled, default: false)
        pushToStartToken = try c.value(.pushToStartToken, default: "")
        registeredAtMs = try c.value(.registeredAtMs, default: 0)
        lastSeenAtMs = try c.value(.lastSeenAtMs, default: 0)
    }

    public var lastSeenAt: Date { Date(epochMilliseconds: lastSeenAtMs) }
}

/// Body of `POST /api/devices`. Registering the same `id` again updates the record.
public struct DeviceRegistration: Codable, Hashable, Sendable {
    public var id: String
    public var contactID: String
    public var name: String
    public var platform: String
    public var apnsToken: String
    public var environment: APNsEnvironment
    public var criticalAlertsEnabled: Bool
    public var liveActivitiesEnabled: Bool
    /// Left out of the request while unknown or unchanged. The server then keeps the one it has.
    public var pushToStartToken: String?

    enum CodingKeys: String, CodingKey {
        case id, name, platform, environment
        case contactID = "contact_id"
        case apnsToken = "apns_token"
        case criticalAlertsEnabled = "critical_alerts_enabled"
        case liveActivitiesEnabled = "live_activities_enabled"
        case pushToStartToken = "push_to_start_token"
    }

    public init(
        id: String, contactID: String, name: String, platform: String = "ios", apnsToken: String,
        environment: APNsEnvironment, criticalAlertsEnabled: Bool = false,
        liveActivitiesEnabled: Bool = false, pushToStartToken: String? = nil
    ) {
        self.id = id
        self.contactID = contactID
        self.name = name
        self.platform = platform
        self.apnsToken = apnsToken
        self.environment = environment
        self.criticalAlertsEnabled = criticalAlertsEnabled
        self.liveActivitiesEnabled = liveActivitiesEnabled
        self.pushToStartToken = pushToStartToken
    }

    /// Hex form of the token handed to `didRegisterForRemoteNotificationsWithDeviceToken`.
    public static func hexToken(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }
}

public struct DeletionResult: Codable, Hashable, Sendable {
    /// False when the server had nothing to delete under this ID.
    public var deleted: Bool
    public var id: String
}

/// What the server did with a test push.
public struct TestPushResult: Codable, Hashable, Sendable {
    public var channel: ChannelKind
    public var title: String
    public var body: String
    public var dryRun: Bool
    public var status: DeliveryStatus
    public var error: String

    enum CodingKeys: String, CodingKey {
        case channel, title, body, status, error
        case dryRun = "dry_run"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        channel = try c.decode(ChannelKind.self, forKey: .channel)
        title = try c.value(.title, default: "")
        body = try c.value(.body, default: "")
        dryRun = try c.value(.dryRun, default: false)
        status = try c.decode(DeliveryStatus.self, forKey: .status)
        error = try c.value(.error, default: "")
    }
}

public enum SilenceDuration: Int, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case thirtyMinutes = 1_800
    case twoHours = 7_200
    case eightHours = 28_800

    public var id: Int { rawValue }
    public var seconds: Int { rawValue }

    public var label: String {
        switch self {
        case .thirtyMinutes: L("30 minutes")
        case .twoHours: L("2 hours")
        case .eightHours: L("8 hours")
        }
    }
}
