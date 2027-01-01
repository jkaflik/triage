import Foundation

/// The only writer of the credential store.
///
/// Loading, refreshing, replacing, and clearing are serialized here, so a refresh that finishes late can
/// neither bring back a session the user signed out of nor overwrite the one that replaced it.
public actor CredentialVault {
    private struct Refresh {
        let id = UUID()
        let identity: SessionIdentity
        let task: Task<String, any Error>
    }

    private let store: any CredentialStore
    private let now: @Sendable () -> Date
    private var refreshing: Refresh?

    public init(store: any CredentialStore, now: @escaping @Sendable () -> Date = Date.init) {
        self.store = store
        self.now = now
    }

    public func replace(with session: StoredSession) throws {
        _ = try replaceReturningDisplaced(with: session)
    }

    /// Replaces the stored session and atomically returns the displaced session, if any.
    @discardableResult
    public func replaceReturningDisplaced(with session: StoredSession) throws -> StoredSession? {
        cancelRefresh()
        let displaced = try? store.load()
        try store.save(session)
        return displaced
    }

    public func clear() throws {
        _ = try clearReturningDisplaced()
    }

    /// Clears the store and atomically returns the displaced session, if any.
    @discardableResult
    public func clearReturningDisplaced() throws -> StoredSession? {
        cancelRefresh()
        let displaced = try? store.load()
        try store.clear()
        return displaced
    }

    /// Clears the store unless another session has taken it over.
    public func clear(ifHolding identity: SessionIdentity) throws {
        _ = try clearReturningDisplaced(ifHolding: identity)
    }

    /// Clears the store unless another session has taken it over, atomically returning the displaced session if cleared.
    @discardableResult
    public func clearReturningDisplaced(ifHolding identity: SessionIdentity) throws -> StoredSession? {
        guard let current = try store.load(), current.identity == identity else { return nil }
        cancelRefresh()
        try store.clear()
        return current
    }

    /// Remembers the Watchdog of a session, or forgets it. Does nothing once another session has taken over.
    public func setWatchdog(_ watchdog: WatchdogConfig?, for identity: SessionIdentity) throws {
        guard var session = try store.load(), session.identity == identity, session.watchdog != watchdog else { return }
        session.watchdog = watchdog
        try store.save(session)
    }

    /// Remembers the account's profile for a session. Like the Watchdog, it never interrupts a token refresh:
    /// only the credential identifies the session, so a profile changed meanwhile is not mistaken for a sign-out.
    public func setProfile(_ profile: UserProfile?, for identity: SessionIdentity) throws {
        guard var session = try store.load(), session.identity == identity, session.profile != profile else { return }
        session.profile = profile
        try store.save(session)
    }

    private func cancelRefresh() {
        refreshing?.task.cancel()
        refreshing = nil
    }

    /// The stored session, only if it is exactly the one the caller was created for.
    private func session(for identity: SessionIdentity, issuer: String?) throws -> StoredSession {
        guard let session = try store.load(), session.identity == identity, session.issuer == issuer else {
            throw TriageAPIError.unauthenticated
        }
        return session
    }

    /// Returns the current access token and refreshes it ahead of expiry.
    func accessToken(for identity: SessionIdentity, issuer: String?, oidc: OIDCClient) async throws -> String {
        let session = try session(for: identity, issuer: issuer)
        switch session.credential {
        case .apiToken(let token): return token
        case .session(let tokens): return tokens.token
        case .oidc(let tokens):
            guard let expiresAt = tokens.expiresAt, expiresAt.timeIntervalSince(now()) < 60,
                  tokens.refreshToken != nil
            else { return tokens.bearerToken }
            // If the provider is briefly unreachable, a token that is still valid keeps working.
            do { return try await refresh(session, oidc: oidc) } catch {
                let current = try self.session(for: identity, issuer: issuer)
                if expiresAt > now(), current.credential == session.credential { return tokens.bearerToken }
                throw error
            }
        }
    }

    func replacement(
        forRejected rejected: String, identity: SessionIdentity, issuer: String?, oidc: OIDCClient
    ) async throws -> String? {
        let session = try session(for: identity, issuer: issuer)
        switch session.credential {
        case .apiToken:
            return nil
        case .session(let current):
            return current.token != rejected ? current.token : nil
        case .oidc(let tokens):
            // Someone else already refreshed while this request was in flight.
            if tokens.bearerToken != rejected { return tokens.bearerToken }
            do { return try await refresh(session, oidc: oidc) } catch TriageAPIError.unauthenticated { return nil }
        }
    }

    /// Updates the cached expiry dates when the vault still holds `identity` with a durable session credential.
    public func updateSessionExpiry(
        expiresAt: Date, absoluteExpiresAt: Date, ifHolding identity: SessionIdentity
    ) async {
        guard var session = try? store.load(),
              session.identity == identity,
              case .session(var tokens) = session.credential,
              tokens.expiresAt != expiresAt || tokens.absoluteExpiresAt != absoluteExpiresAt
        else { return }
        tokens.expiresAt = expiresAt
        tokens.absoluteExpiresAt = absoluteExpiresAt
        session.credential = .session(tokens)
        try? store.save(session)
    }

    /// Atomically upgrades an `.oidc` credential to a durable `.session` if the vault still holds `identity`.
    public func upgradeToSession(_ sessionTokens: SessionTokens, ifHolding identity: SessionIdentity) async throws -> Bool {
        guard var session = try store.load(),
              session.identity == identity,
              case .oidc(let current) = session.credential,
              current.issuer == sessionTokens.issuer
        else { return false }
        cancelRefresh()
        session.credential = .session(sessionTokens)
        try store.save(session)
        return true
    }

    /// Concurrent callers share a single refresh, because refresh tokens are often single-use.
    private func refresh(_ session: StoredSession, oidc: OIDCClient) async throws -> String {
        if let refreshing, refreshing.identity == session.identity { return try await refreshing.task.value }
        let current = Refresh(identity: session.identity, task: Task {
            let fresh: OIDCTokens
            do { fresh = try await oidc.refresh(session) } catch OIDCError.invalidIDToken(let problem) where problem != .keysUnavailable {
                throw TriageAPIError.unauthenticated // The reply described another sign-in.
            }
            try Task.checkCancellation()
            return try self.commit(fresh, replacing: session)
        })
        refreshing = current
        defer { if refreshing?.id == current.id { refreshing = nil } }
        return try await current.task.value
    }

    private func commit(_ fresh: OIDCTokens, replacing old: StoredSession) throws -> String {
        // Only the credential has to be the one that was refreshed. The Watchdog may have changed meanwhile.
        guard fresh.issuer == old.issuer, var updated = try store.load(),
              updated.identity == old.identity, updated.credential == old.credential
        else { throw TriageAPIError.unauthenticated }
        updated.credential = .oidc(fresh)
        try store.save(updated)
        return fresh.bearerToken
    }
}

/// Serves access tokens for one session on one server, and for nothing else.
///
/// Once that session has been replaced or cleared, every call reports `unauthenticated`: the new session's
/// token is never handed to a client that still talks to the old server.
public struct SessionTokenProvider: AccessTokenProvider {
    public let identity: SessionIdentity
    private let issuer: String?
    private let vault: CredentialVault
    private let oidc: OIDCClient

    /// - Parameter oidc: Must be bound to the same identity as `session`, or refreshing fails.
    public init(session: StoredSession, vault: CredentialVault, oidc: OIDCClient) {
        identity = session.identity
        issuer = session.issuer
        self.vault = vault
        self.oidc = oidc
    }

    public func accessToken() async throws -> String? {
        try await vault.accessToken(for: identity, issuer: issuer, oidc: oidc)
    }

    public func replacement(forRejected rejected: String) async throws -> String? {
        try await vault.replacement(forRejected: rejected, identity: identity, issuer: issuer, oidc: oidc)
    }
}
