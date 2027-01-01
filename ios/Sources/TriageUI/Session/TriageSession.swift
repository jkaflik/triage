import Foundation
import Observation
import TriageKit

/// A sign-in the server has accepted, held back because it would leave this phone registered for the account
/// that was signed in before.
public struct PendingSwitch: Identifiable, Sendable {
    public let id = UUID()
    public let previous: DeviceOwner
    public let next: DeviceOwner
    fileprivate let session: StoredSession
    fileprivate let principal: Principal
}

public enum AccountSwitchError: Error, Hashable, Sendable {
    /// See ``TriageSession/pendingSwitch``.
    case needsConfirmation
}

/// Owns sign-in state and everything that depends on it.
@MainActor @Observable
public final class TriageSession {
    /// The parts of the app that exist only while signed in.
    @MainActor
    public struct Connected {
        public let api: TriageAPIClient
        public let store: IncidentStore
        public let push: PushRegistration
        public let health: APIHealthMonitor
        fileprivate let identity: SessionIdentity
        fileprivate let transport: SessionTransport

        /// Cancels everything still running for this session and ignores what comes back anyway.
        fileprivate func invalidate() {
            store.invalidate()
            push.invalidate()
            health.invalidate()
            transport.invalidate()
        }
    }

    public private(set) var connected: Connected?
    public private(set) var principal: Principal?
    public private(set) var server: ServerConfiguration?
    /// The server rejected our token. Incidents stay visible while the user signs in again.
    public private(set) var needsSignIn = false
    /// Absolute expiration date for the active durable session, when known.
    public private(set) var sessionAbsoluteExpiresAt: Date?
    /// Days remaining until the active durable session expires, when within 14 days.
    public var sessionExpiryWarningDays: Int? {
        sessionExpiryWarningDays(asOf: Date())
    }
    func sessionExpiryWarningDays(asOf now: Date) -> Int? {
        guard let expiresAt = sessionAbsoluteExpiresAt else { return nil }
        let remaining = expiresAt.timeIntervalSince(now)
        let fourteenDays: TimeInterval = 14 * 24 * 60 * 60
        guard remaining <= fourteenDays else { return nil }
        return max(0, Int(remaining / (24 * 60 * 60)))
    }
    public private(set) var isSetUp: Bool
    /// Waits for the user to choose ``confirm(_:)`` or ``cancelSwitch()``.
    public private(set) var pendingSwitch: PendingSwitch?
    public var isSigningOut: Bool { signingOut != nil }
    private var signingOut: Task<Void, any Error>?
    /// Checks on the server while the app is closed, if turned on.
    public let backgroundHealth: BackgroundHealthChecker
    /// Opt-in flag controlling whether the Notification Service Extension fetches local Frigate snapshots
    /// directly from the Triage server when a push arrives. Defaults to `false`.
    public private(set) var pushSnapshotsEnabled: Bool
    /// Incident ids on the navigation stack.
    public var path: [String] = []

    /// Names and avatars of people on this server, loaded with the session's refresh and when an incident opens.
    public var profiles: [UserProfile] { connected?.store.profiles ?? [] }
    /// The profile persisted with this sign-in, verified when it was saved from the server.
    private var storedProfile: UserProfile?

    /// The signed-in account's own profile. Never another person's: only the server's own answer for `me`, an
    /// exact owner-key/actor match for `me`, or the profile stored with this sign-in is returned.
    public var myProfile: UserProfile? {
        if let profile = principal?.profile { return profile }
        var candidates: [UserProfile] = []
        if let me = principal {
            candidates.append(contentsOf: profiles.filter { Self.belongsTo($0, principal: me) })
        }
        if let storedProfile { candidates.append(storedProfile) }
        var best: UserProfile?
        for candidate in candidates {
            if let current = best {
                if candidate.updatedAtMs > current.updatedAtMs { best = candidate }
            } else {
                best = candidate
            }
        }
        return best
    }

    private static func belongsTo(_ profile: UserProfile, principal me: Principal) -> Bool {
        let actor = me.actor.trimmingCharacters(in: .whitespacesAndNewlines)
        let email = me.email.trimmingCharacters(in: .whitespacesAndNewlines)
        if !profile.ownerKey.isEmpty {
            if !actor.isEmpty, profile.ownerKey == actor { return true }
            if !email.isEmpty, profile.ownerKey == email { return true }
        }
        if !profile.actor.isEmpty {
            if !actor.isEmpty, profile.actor.caseInsensitiveCompare(actor) == .orderedSame { return true }
            if !email.isEmpty, profile.actor.caseInsensitiveCompare(email) == .orderedSame { return true }
        }
        return false
    }

    /// Finds a person's profile for an incident or timeline actor.
    public func profile(forActor actor: String) -> UserProfile? {
        resolveProfile(forActor: actor, in: profiles, fallbackMe: principal)
    }

    @ObservationIgnored public weak var activitySink: (any IncidentActivitySink)? {
        didSet { connected?.store.activitySink = activitySink }
    }

    /// For reading at launch only. Every change goes through `vault`.
    private let credentials: any CredentialStore
    private let vault: CredentialVault
    private let transport: any HTTPTransport
    private let pushSystem: PushSystem
    private let network: any NetworkPathMonitoring
    private let environment: APNsEnvironment
    private let defaults: UserDefaults
    private let sharedDefaults: UserDefaults
    private let device: DeviceState
    private let allowInsecureLoopbackHTTP: Bool
    /// The refresh that ``principal`` comes from, as numbered by the current `PushRegistration`.
    @ObservationIgnored private var principalRefresh = 0
    /// Changes whenever a sign-in starts or the user signs out, so an abandoned sign-in cannot take effect.
    @ObservationIgnored private var signInAttempt = 0

    /// Orders the attempts to store the Watchdog. Only the latest one says whether the stored one is current.
    @ObservationIgnored private var watchdogWrites = 0
    /// Deduplicates delayed 401 confirmations for durable sessions.
    @ObservationIgnored private var unauthenticatedCheck: Task<Void, Never>?
    /// Avoids repeatedly calling `/api/auth/session` for the same `.oidc` bearer token in memory.
    @ObservationIgnored private var lastUpgradeAttemptedToken: String?
    /// Retry delays when verifying a newly minted `.session` via `/api/auth/me` encounters HTTP 503.
    @ObservationIgnored var establishRetryDelays: [Duration] = [.seconds(1), .seconds(2), .seconds(2)]
    @ObservationIgnored var establishSleep: @Sendable (Duration) async throws -> Void = {
        try await Task.sleep(for: $0)
    }

    private static let setUpKey = "triage.setup-complete"
    private static let staleWatchdogKey = "triage.stale-watchdog-session"
    private static let pagingRetryInterval: Duration = .seconds(30)
    private static let unauthenticatedConfirmDelay: Duration = .milliseconds(1500)

    /// - Parameter allowInsecureLoopbackHTTP: For local development and tests. Lets servers and identity
    ///   providers on this very machine use plain HTTP. The shipped app never sets it.
    public init(
        credentials: (any CredentialStore)? = nil,
        transport: any HTTPTransport = URLSessionTransport(),
        pushSystem: PushSystem = .live(),
        network: any NetworkPathMonitoring = LiveNetworkPathMonitor(),
        backgroundHealth: BackgroundHealthSystem = .live(),
        environment: APNsEnvironment = .production,
        defaults: UserDefaults = .standard,
        sharedDefaults: UserDefaults? = nil,
        allowInsecureLoopbackHTTP: Bool = false
    ) {
        let credentials = credentials ?? KeychainCredentialStore(allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        self.credentials = credentials
        vault = CredentialVault(store: credentials)
        self.transport = transport
        self.pushSystem = pushSystem
        self.network = network
        self.backgroundHealth = BackgroundHealthChecker(system: backgroundHealth, defaults: defaults)
        self.environment = environment
        self.defaults = defaults
        let resolvedShared = sharedDefaults ?? defaults
        self.sharedDefaults = resolvedShared
        device = DeviceState(defaults: defaults)
        self.allowInsecureLoopbackHTTP = allowInsecureLoopbackHTTP
        isSetUp = defaults.bool(forKey: Self.setUpKey)
        pushSnapshotsEnabled = TriageSharedConfig.isPushSnapshotsEnabled(in: resolvedShared)
        restore()
    }

    public var api: TriageAPIClient? { connected?.api }

    /// Picks up the stored session. The Keychain is unreadable between a reboot and the first unlock, so a
    /// launch in that window has to try again later instead of looking signed out.
    public func restore() {
        guard connected == nil, let stored = try? credentials.load(),
              stored.server.isPermitted(allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        else { return }
        var session = stored
        if hasStaleWatchdog(session.identity) { session.watchdog = nil }
        let savedState = TriageSharedConfig.loadExtensionState(in: sharedDefaults)
        pushSnapshotsEnabled = savedState?.sessionID == session.sessionID
            && savedState?.serverURL == session.server.baseURL.absoluteString
            && savedState?.snapshotsEnabled == true
        connect(session)
        syncSharedExtensionAccount()
    }

    // MARK: Watchdog

    /// Writes the Watchdog in use to the Keychain. If that fails, what is stored there is marked as out of date, so
    /// not even a relaunch brings it back, and the next refresh tries again.
    private func storeWatchdog(of connected: Connected) async {
        watchdogWrites += 1
        let write = watchdogWrites
        let isStored: Bool
        do {
            try await vault.setWatchdog(connected.health.watchdogConfig, for: connected.identity)
            isStored = true
        } catch { isStored = false }
        guard write == watchdogWrites, connected.health === self.connected?.health else { return }
        // Only the session's random ID, never the address or the token.
        defaults.set(isStored ? nil : connected.identity.sessionID, forKey: Self.staleWatchdogKey)
    }

    private func hasStaleWatchdog(_ identity: SessionIdentity) -> Bool {
        defaults.string(forKey: Self.staleWatchdogKey) == identity.sessionID
    }

    /// Runs a notification or Live Activity button in the background and reports a failure, all within `budget`.
    /// Returns as soon as both are done. Follow up with ``reconcile(after:)``.
    ///
    /// - Parameter report: Tells the user. Abandoned if it is still not done when the budget is used up.
    public func runLockScreenAction(
        _ identifier: String, payload: TriageNotificationPayload?, notificationID: String, budget: BackgroundBudget,
        report: @escaping @Sendable (
            TriageNotificationContract.Action, _ incidentID: String, NotificationActionDispatcher.Failure
        ) async throws -> Void
    ) async -> NotificationActionDispatcher.Outcome {
        let outcome = await performLockScreenAction(
            identifier, payload: payload, notificationID: notificationID, limit: budget.forAction
        )
        if case .failed(let action, let incidentID, let failure) = outcome {
            try? await withDeadline(budget.remaining) { try await report(action, incidentID, failure) }
        }
        return outcome
    }

    func performLockScreenAction(
        _ identifier: String, payload: TriageNotificationPayload?, notificationID: String,
        limit: Duration = BackgroundBudget().forAction
    ) async -> NotificationActionDispatcher.Outcome {
        let deadline = ContinuousClock.now + limit
        guard let action = TriageNotificationContract.Action(rawValue: identifier), let payload else { return .ignored }
        restore()
        guard let api else { return .failed(action, incidentID: payload.incidentID, .signedOut) }
        guard isOurs(payload.origin) else { return .failed(action, incidentID: payload.incidentID, .otherAccount) }
        return await NotificationActionDispatcher(api: api.with(retry: .background, timeout: 6))
            .handle(actionIdentifier: identifier, payload: payload, notificationID: notificationID, limit: deadline - .now)
    }

    /// Who is signed in, as far as this phone has written it down. Known without asking the server.
    private var account: LocalAccount? {
        guard let server, let owner = device.owner, owner.server == server.baseURL.absoluteString else { return nil }
        let earlier = device.leftovers.filter { $0.owner == owner }.map(\.deviceID)
        return LocalAccount(serverURL: server.baseURL, actor: owner.account, deviceIDs: Set(earlier + [device.deviceID]))
    }

    /// Whether a button on the Lock Screen may act for the current account.
    ///
    /// One that does not say whose it is gets the benefit of the doubt only while no other account can still
    /// ring this phone.
    private func isOurs(_ origin: IncidentOrigin) -> Bool {
        guard let account else { return origin == IncidentOrigin() && device.leftovers.isEmpty }
        switch account.verdict(on: origin) {
        case .same:
            // A bare actor match without server or device binding is ambiguous when another server still has a
            // leftover registration for an identically named actor.
            if origin.deviceID == nil, origin.serverOrigin == nil, origin.accountID != account.fingerprint {
                return !device.leftovers.contains {
                    $0.owner.server != device.owner?.server && $0.owner.account == account.actor
                }
            }
            return true
        case .other: return false
        case .unknown:
            return !device.leftovers.contains { leftover in
                guard leftover.owner != device.owner else { return false }
                // Naming the server rules out accounts elsewhere, but not another one on the same server.
                return origin.serverOrigin == nil || leftover.owner.server == device.owner?.server
            }
        }
    }

    /// Brings the Live Activity and the incident up to date after a lock-screen action.
    public func reconcile(after outcome: NotificationActionDispatcher.Outcome) async {
        switch outcome {
        case .completed(.ack, let id), .completed(.falseAlarm, let id), .alreadyClosed(let id):
            await activitySink?.end([id])
            await connected?.store.loadContext(id)
        case .failed(_, let id, .unconfirmed): await connected?.store.loadContext(id)
        case .completed(.silence2h, _), .failed, .ignored: break
        }
    }

    private func connect(_ session: StoredSession) {
        connected?.invalidate()
        server = session.server
        let transport = SessionTransport(transport)
        let oidc = OIDCClient(
            identity: session.identity, transport: transport, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        let api = TriageAPIClient(
            server: session.server, tokens: SessionTokenProvider(session: session, vault: vault, oidc: oidc), transport: transport
        )
        let store = IncidentStore(api: api)
        store.activitySink = activitySink
        store.account = account
        // This stored profile belongs to the session just connected, never to a previous one.
        storedProfile = session.profile
        if let profile = session.profile { store.upsertProfile(profile) }
        store.onUnauthenticated = { [weak self] in self?.markUnauthenticated() }
        let health = APIHealthMonitor(
            api: api, transport: transport, network: network, watchdog: session.watchdog,
            allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        health.onContact = { [backgroundHealth] in backgroundHealth.recovered() }
        store.onContact = { [weak health] in health?.recordContact() }
        store.onFailure = { [weak health] in health?.reportFailure() }
        let push = PushRegistration(api: api, system: pushSystem, device: device, environment: environment)
        store.contactID = { [weak push] in push?.contactID }
        connected = Connected(
            api: api, store: store,
            push: push,
            health: health, identity: session.identity, transport: transport
        )
        principalRefresh = 0
        cancelUnauthenticatedConfirmation()
        lastUpgradeAttemptedToken = nil
        needsSignIn = false
        if case .session(let tokens) = session.credential {
            sessionAbsoluteExpiresAt = tokens.absoluteExpiresAt
        } else {
            sessionAbsoluteExpiresAt = nil
        }
    }

    private func markUnauthenticated() {
        guard let connected else { return }
        let isDurableSession: Bool
        if case .session = (try? credentials.load())?.credential {
            isDurableSession = true
        } else {
            isDurableSession = false
        }
        guard isDurableSession else {
            needsSignIn = true
            return
        }
        // Durable sessions confirm a single transient 401 once after a short delay, deduplicated across callers.
        guard unauthenticatedCheck == nil else { return }
        let expectedPush = connected.push
        let expectedIdentity = connected.identity
        let api = connected.api
        unauthenticatedCheck = Task { [weak self] in
            defer { self?.unauthenticatedCheck = nil }
            do {
                try await Task.sleep(for: Self.unauthenticatedConfirmDelay)
            } catch {
                return
            }
            guard let self, self.connected?.push === expectedPush, !Task.isCancelled else { return }
            do {
                let me = try await api.fetchMe()
                guard self.connected?.push === expectedPush, !Task.isCancelled else { return }
                let shouldResume = self.needsSignIn || self.connected?.store.accessProblem == .unauthenticated
                self.needsSignIn = false
                self.connected?.health.recordContact()
                if shouldResume {
                    self.connected?.store.resumeFromUnauthenticated()
                }
                await self.applySessionExpiry(from: me, for: expectedIdentity)
            } catch TriageAPIError.unauthenticated {
                guard self.connected?.push === expectedPush, !Task.isCancelled else { return }
                self.needsSignIn = true
            } catch {
                // Transient transport failure does not confirm that the session was revoked.
            }
        }
    }

    private func cancelUnauthenticatedConfirmation() {
        unauthenticatedCheck?.cancel()
        unauthenticatedCheck = nil
    }

    private func applySessionExpiry(from me: Principal, for identity: SessionIdentity) async {
        guard connected?.identity == identity else { return }
        if let expiresMs = me.sessionExpiresAtMs, expiresMs > 0,
           let absoluteMs = me.sessionAbsoluteExpiresAtMs, absoluteMs > 0
        {
            let expiresAt = Date(timeIntervalSince1970: Double(expiresMs) / 1000)
            let absoluteExpiresAt = Date(timeIntervalSince1970: Double(absoluteMs) / 1000)
            await vault.updateSessionExpiry(
                expiresAt: expiresAt, absoluteExpiresAt: absoluteExpiresAt, ifHolding: identity
            )
            guard connected?.identity == identity, !Task.isCancelled else { return }
            sessionAbsoluteExpiresAt = absoluteExpiresAt
        } else if let absoluteMs = me.sessionAbsoluteExpiresAtMs, absoluteMs > 0 {
            sessionAbsoluteExpiresAt = Date(timeIntervalSince1970: Double(absoluteMs) / 1000)
        }
    }

    /// Best-effort revocation using the base transport so invalidated session transports cannot drop it.
    private func revokeSession(of session: StoredSession) {
        guard case .session(let tokens) = session.credential else { return }
        let client = OIDCClient(
            identity: session.identity, transport: transport, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        Task { await client.revokeSession(token: tokens.token) }
    }

    private static func sharesSessionToken(_ lhs: StoredSession, _ rhs: StoredSession) -> Bool {
        if case .session(let left) = lhs.credential,
           case .session(let right) = rhs.credential
        {
            return left.token == right.token
        }
        return false
    }

    /// Upgrades an existing `.oidc` credential to a durable `.session` at most once per bearer token in memory.
    public func maybeUpgradeOIDCSession() async {
        guard let connected,
              let stored = try? credentials.load(),
              stored.identity == connected.identity,
              case .oidc(let tokens) = stored.credential,
              !tokens.bearerToken.isEmpty,
              tokens.bearerToken != lastUpgradeAttemptedToken
        else { return }
        if let expiresAt = tokens.expiresAt, expiresAt.timeIntervalSinceNow <= 30 {
            return
        }
        let attemptedToken = tokens.bearerToken
        lastUpgradeAttemptedToken = attemptedToken
        let expectedIdentity = connected.identity
        // Use the base transport so invalidating connected.transport during sign-out cannot drop a minted token before cleanup.
        let client = OIDCClient(
            identity: expectedIdentity, transport: transport,
            allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        do {
            guard let sessionTokens = try await client.createSession(
                idToken: attemptedToken, issuer: tokens.issuer
            ) else { return }
            guard self.connected?.identity == expectedIdentity, !Task.isCancelled else {
                await client.revokeSession(token: sessionTokens.token)
                return
            }
            if (try? await vault.upgradeToSession(sessionTokens, ifHolding: expectedIdentity)) == true {
                if self.connected?.identity == expectedIdentity {
                    sessionAbsoluteExpiresAt = sessionTokens.absoluteExpiresAt
                }
            } else {
                await client.revokeSession(token: sessionTokens.token)
            }
        } catch {
            // Non-fatal: keep using the existing OIDC session until a later token rotation.
        }
    }

    // MARK: Paging

    /// Asks the server who this phone may ring for and brings the registration up to date.
    public func refreshPaging() async {
        guard let connected else { return }
        let number = connected.push.beginRefresh()
        // Profiles are an extra: never let them delay or fail the paging setup.
        async let listedProfiles: Void = connected.store.loadProfiles()
        let me = try? await connected.api.fetchMe()
        guard connected.push === self.connected?.push, !Task.isCancelled else { return }
        if me != nil {
            cancelUnauthenticatedConfirmation()
            let shouldResume = needsSignIn || connected.store.accessProblem == .unauthenticated
            needsSignIn = false
            connected.health.recordContact()
            if shouldResume {
                connected.store.resumeFromUnauthenticated()
            }
        }
        if let me, number > principalRefresh {
            principalRefresh = number
            principal = me
            await applySessionExpiry(from: me, for: connected.identity)
            // Normally known since sign-in. Without it a registration left behind could not be told apart, so
            // it must be there before a contact is chosen.
            if device.owner == nil, let server { device.owner = DeviceOwner(server: server, account: me.actor) }
            connected.store.account = account
            connected.health.setWatchdog(me.watchdog)
            await storeWatchdog(of: connected)
            if let profile = me.profile, connected.push === self.connected?.push {
                storedProfile = profile
                connected.store.upsertProfile(profile)
                try? await vault.setProfile(profile, for: connected.identity)
            }
        } else if hasStaleWatchdog(connected.identity) {
            await storeWatchdog(of: connected)
        }
        await connected.push.refresh(principal: me, number: number)
        if me != nil, connected.push === self.connected?.push, !Task.isCancelled {
            await maybeUpgradeOIDCSession()
        }
        await listedProfiles
        // A refresh may have brought a newer own profile through the list after the answer above.
        if let profile = principal?.profile, connected.push === self.connected?.push {
            connected.store.upsertProfile(profile)
        }
    }

    // MARK: Profile

    /// Changes the signed-in account's name and avatar on the server, then reflects the reply everywhere.
    @discardableResult
    public func updateMyProfile(
        displayName: String, avatarDataURL: String?, clearAvatar: Bool
    ) async throws -> UserProfile {
        guard let connected else { throw TriageAPIError.unauthenticated }
        let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let profile = try await connected.api.updateProfile(
            displayName: name, avatarDataURL: clearAvatar ? nil : avatarDataURL, clearAvatar: clearAvatar
        )
        guard connected.push === self.connected?.push else { throw CancellationError() }
        if var me = principal {
            me.profile = profile
            principal = me
        }
        storedProfile = profile
        connected.store.upsertProfile(profile)
        try? await vault.setProfile(profile, for: connected.identity)
        return profile
    }

    /// Shows the system prompt if iOS still allows it.
    public func requestNotifications() async {
        await connected?.push.requestPermission()
        await refreshPaging()
    }

    // MARK: Server health

    public func setBackgroundHealthEnabled(_ isEnabled: Bool) {
        backgroundHealth.setEnabled(isEnabled, isSignedIn: connected != nil)
    }

    /// Opt-in control for fetching local Frigate snapshots in the Notification Service Extension.
    /// Scoped strictly to the currently active session and reset on sign-out or account switch.
    public func setPushSnapshotsEnabled(_ isEnabled: Bool) {
        pushSnapshotsEnabled = isEnabled
        syncSharedExtensionAccount()
    }

    private func syncSharedExtensionAccount() {
        guard let connected else {
            TriageSharedConfig.saveExtensionState(nil, in: sharedDefaults)
            return
        }
        let state = SharedExtensionState(
            sessionID: connected.identity.sessionID,
            serverURL: connected.identity.serverURL.absoluteString,
            deviceID: device.deviceID,
            actor: device.owner?.account ?? principal?.actor ?? "",
            snapshotsEnabled: pushSnapshotsEnabled
        )
        TriageSharedConfig.saveExtensionState(state, in: sharedDefaults)
    }

    /// Call when the app goes to the background, which is when iOS starts to count.
    public func scheduleBackgroundHealthCheck() {
        // Before the first unlock nobody knows whether someone is signed in. Then what is scheduled stays.
        guard connected != nil || isSignedOut else { return }
        backgroundHealth.updateSchedule(isSignedIn: connected != nil)
    }

    /// Runs the check iOS has launched the app for, and asks for the next one. Cancel the surrounding task when
    /// the time is up.
    @discardableResult
    public func runBackgroundHealthCheck() async -> BackgroundHealthChecker.Outcome {
        restore()
        // First of all, because there may be no time for it later.
        backgroundHealth.updateSchedule(isSignedIn: connected != nil || !isSignedOut)
        guard let health = connected?.health else { return .skipped }
        return await backgroundHealth.run(health)
    }

    /// Known for certain. The Keychain cannot always be read.
    private var isSignedOut: Bool {
        do { return try credentials.load() == nil } catch { return false }
    }

    // MARK: Push tokens

    /// Tokens may arrive before sign-in. They are kept and sent once there is a server to send them to.
    public func didReceive(deviceToken: Data) async {
        guard !deviceToken.isEmpty else { return }
        device.apnsToken = DeviceRegistration.hexToken(deviceToken)
        await connected?.push.register()
    }

    public func didReceive(pushToStartToken: Data) async {
        guard !pushToStartToken.isEmpty else { return }
        device.pushToStartToken = DeviceRegistration.hexToken(pushToStartToken)
        await connected?.push.register()
    }

    public func didFailToRegister(_ error: any Error) { connected?.push.didFail(error) }

    public func setLiveActivitiesEnabled(_ isEnabled: Bool) { device.liveActivitiesEnabled = isEnabled }

    // MARK: Sign-in

    /// Checks that a Triage server answers at this address and returns its sign-in options.
    public func probe(_ server: ServerConfiguration) async throws -> OidcPublicConfig {
        try await TriageAPIClient(server: server, tokens: StaticTokenProvider(nil), transport: transport).fetchAuthConfig()
    }

    public func signIn(server: ServerConfiguration, apiToken: String) async throws {
        let token = apiToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { throw TriageAPIError.unauthenticated }
        let attempt = await beginSignIn()
        try await establish(StoredSession(server: server, credential: .apiToken(token)), bearerToken: token, attempt: attempt)
    }

    /// Runs Authorization Code + PKCE. `authenticate` opens the system browser sheet and returns the callback.
    public func signIn(
        server: ServerConfiguration, oidc config: OidcPublicConfig,
        authenticate: @MainActor (_ url: URL, _ callbackScheme: String) async throws -> URL
    ) async throws {
        let attempt = await beginSignIn()
        let identity = SessionIdentity(server: server)
        let client = OIDCClient(
            identity: identity, transport: transport, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        let metadata = try await client.discover(config)
        let request = try OIDCPKCEHelper.authorizationRequest(
            metadata: metadata, config: config, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP
        )
        let callback = try await authenticate(request.url, OIDCPKCEHelper.callbackScheme)
        let code = try OIDCPKCEHelper.code(from: callback, for: request)
        let outcome = try await client.exchangeForSession(
            code: code, request: request, metadata: metadata, clientID: config.clientID, mode: config.tokenExchangeMode
        )
        let credential: StoredSession.Credential
        let bearerToken: String
        switch outcome {
        case .session(let sessionTokens):
            credential = .session(sessionTokens)
            bearerToken = sessionTokens.token
        case .oidc(let tokens):
            credential = .oidc(tokens)
            bearerToken = tokens.bearerToken
        }
        try await establish(
            StoredSession(server: server, sessionID: identity.sessionID, credential: credential),
            bearerToken: bearerToken, attempt: attempt
        )
    }

    private func beginSignIn(preserving pendingID: UUID? = nil) async -> Int {
        // A sign-out still under way would take the new session down with it.
        _ = try? await signingOut?.value
        signInAttempt += 1
        if let discarded = pendingSwitch, discarded.id != pendingID {
            revokeSession(of: discarded.session)
        }
        pendingSwitch = nil
        return signInAttempt
    }

    private func checkCurrent(_ attempt: Int) throws { if attempt != signInAttempt { throw CancellationError() } }

    /// Verifies a newly minted credential via `/api/auth/me`. Durable sessions retry bounded HTTP 503 responses
    /// to tolerate brief follower replication lag before abandoning and revoking the session.
    private func fetchMeForEstablish(
        using candidate: TriageAPIClient, session: StoredSession, attempt: Int
    ) async throws -> Principal {
        guard case .session = session.credential else {
            return try await candidate.fetchMe()
        }
        let noRetryClient = candidate.with(retry: .none, timeout: 8)
        var retryIndex = 0
        while true {
            try checkCurrent(attempt)
            do {
                return try await noRetryClient.fetchMe()
            } catch let error as TriageAPIError {
                guard case .server(status: 503, _, _) = error,
                      retryIndex < establishRetryDelays.count
                else { throw error }
                let delay = establishRetryDelays[retryIndex]
                retryIndex += 1
                try await establishSleep(delay)
            }
        }
    }

    /// Takes the session on only after the server has accepted it, and once this phone no longer rings for
    /// anyone else.
    private func establish(_ session: StoredSession, bearerToken: String, attempt: Int) async throws {
        let candidate = TriageAPIClient(
            server: session.server, tokens: StaticTokenProvider(bearerToken), transport: transport
        )
        let me: Principal
        do {
            me = try await fetchMeForEstablish(using: candidate, session: session, attempt: attempt)
            try checkCurrent(attempt)
        } catch {
            revokeSession(of: session)
            throw error
        }

        // Signing in again keeps the paging setup. Anyone else, or another server, starts from scratch.
        let next = DeviceOwner(server: session.server, account: me.actor)
        let startsOver = device.owner != next && (device.owner != nil || device.contactID != nil)
        if let previous = device.owner, previous != next {
            do {
                try await leavePreviousAccount(force: false, successor: previous.server == next.server ? candidate : nil)
            } catch {
                do {
                    try checkCurrent(attempt)
                } catch {
                    revokeSession(of: session)
                    throw error
                }
                pendingSwitch = PendingSwitch(previous: previous, next: next, session: session, principal: me)
                throw AccountSwitchError.needsConfirmation
            }
        }
        try await adopt(session, principal: me, owner: next, startsOver: startsOver, attempt: attempt)
    }

    /// Goes ahead with a ``pendingSwitch`` although the previous registration may still ring this phone. It is
    /// remembered and shown until it is gone; see ``PushRegistration/leftovers``.
    ///
    /// Does nothing and returns false unless `pending` is still the question being asked. A sign-in the user
    /// has cancelled, or replaced with another, cannot come back.
    @discardableResult
    public func confirm(_ pending: PendingSwitch) async throws -> Bool {
        guard pendingSwitch?.id == pending.id else { return false }
        let attempt = await beginSignIn(preserving: pending.id)
        do {
            try await leavePreviousAccount(force: true, successor: nil)
        } catch {
            revokeSession(of: pending.session)
            throw error
        }
        try await adopt(pending.session, principal: pending.principal, owner: pending.next, startsOver: true, attempt: attempt)
        return true
    }

    /// Stays with the previous account.
    public func cancelSwitch() {
        if let discarded = pendingSwitch {
            revokeSession(of: discarded.session)
        }
        pendingSwitch = nil
    }

    /// Takes this phone off the server it is registered with. Throws if that is impossible, unless `force` is
    /// set; then the registration is remembered instead.
    private func leavePreviousAccount(force: Bool, successor: TriageAPIClient?) async throws {
        if let push = connected?.push { return try await push.signOut(force: force, successor: successor) }
        guard device.mayBeRegistered else { return }
        do {
            try await PushRegistration.remove(device.deviceID, using: [successor].compactMap(\.self))
        } catch {
            guard force else { throw error }
            device.leaveRegistrationBehind()
        }
    }

    private func adopt(
        _ session: StoredSession, principal me: Principal, owner: DeviceOwner, startsOver: Bool, attempt: Int
    ) async throws {
        var session = session
        session.watchdog = me.watchdog // from the new account's own reply, never what the last one left
        session.profile = me.profile
        let previousSession: StoredSession?
        do {
            try checkCurrent(attempt)
            if startsOver {
                forgetDevice()
                await activitySink?.endAll(except: [])
                try checkCurrent(attempt)
            }
            previousSession = try await vault.replaceReturningDisplaced(with: session)
        } catch {
            revokeSession(of: session)
            // The previous session can no longer register this phone, so start over with whatever is stored.
            connected?.invalidate()
            connected = nil
            restore()
            throw error
        }
        if let previousSession, !Self.sharesSessionToken(previousSession, session) {
            revokeSession(of: previousSession)
        }
        guard attempt == signInAttempt else {
            if let displaced = try await vault.clearReturningDisplaced(ifHolding: session.identity),
               !Self.sharesSessionToken(displaced, session)
            {
                revokeSession(of: displaced)
            }
            revokeSession(of: session)
            throw CancellationError()
        }
        device.owner = owner
        principal = me
        connect(session)
        syncSharedExtensionAccount()
        connected?.health.recordContact()
    }

    private func forgetDevice() {
        device.reset()
        pushSnapshotsEnabled = false
        TriageSharedConfig.saveExtensionState(nil, in: sharedDefaults)
        pushSystem.stopNotifications()
        path = []
    }

    public func completeSetup() {
        isSetUp = true
        defaults.set(true, forKey: Self.setUpKey)
    }

    /// Unregisters this phone first. If that fails the session is kept, because the server would go on
    /// paging a phone that can no longer respond. `force` signs out regardless: iOS then drops the pushes until
    /// someone signs in again, and the registration is remembered as a leftover.
    ///
    /// Concurrent calls share one attempt, and a forced one follows up if that fails.
    public func signOut(force: Bool = false) async throws {
        if let signingOut {
            do { return try await signingOut.value } catch { if !force { throw error } }
            return try await signOut(force: force)
        }
        signInAttempt += 1
        if let discarded = pendingSwitch {
            revokeSession(of: discarded.session)
        }
        pendingSwitch = nil
        let task = Task {
            defer { signingOut = nil }
            try await leave(force: force)
        }
        signingOut = task
        try await task.value
    }

    private func leave(force: Bool) async throws {
        try await leavePreviousAccount(force: force, successor: nil)
        let previousSession = try await vault.clearReturningDisplaced()
        connected?.invalidate()
        connected = nil
        principal = nil
        storedProfile = nil
        server = nil
        needsSignIn = false
        sessionAbsoluteExpiresAt = nil
        lastUpgradeAttemptedToken = nil
        cancelUnauthenticatedConfirmation()
        isSetUp = false
        defaults.removeObject(forKey: Self.setUpKey)
        defaults.removeObject(forKey: Self.staleWatchdogKey)
        backgroundHealth.updateSchedule(isSignedIn: false)
        backgroundHealth.recovered()
        forgetDevice()
        await activitySink?.endAll(except: [])
        if let previousSession {
            revokeSession(of: previousSession)
        }
    }

    // MARK: Lifecycle

    /// Follows live updates while the scene is active.
    public func runWhileActive() async {
        guard let connected else { return }
        async let updates: Void = connected.store.run()
        await refreshPaging()
        // Whatever kept this phone from being ready may pass, for example when the network comes back.
        while connected.push.isWorthRetrying, connected.store.accessProblem == nil {
            do { try await Task.sleep(for: Self.pagingRetryInterval) } catch { break }
            await refreshPaging()
        }
        await updates
    }

    // MARK: Navigation

    public func open(incidentID: String) {
        if path.last != incidentID { path = [incidentID] }
    }

    /// Handles `triage://incidents/<id>`, used by Live Activities.
    public func open(_ url: URL) {
        guard url.scheme == OIDCPKCEHelper.callbackScheme, url.host() == "incidents" else { return }
        let id = url.lastPathComponent
        if !id.isEmpty, id != "/" { open(incidentID: id) }
    }

    public nonisolated static func deepLink(incidentID: String) -> URL {
        var components = URLComponents()
        components.scheme = OIDCPKCEHelper.callbackScheme
        components.host = "incidents"
        components.path = "/" + incidentID
        return components.url!
    }
}
