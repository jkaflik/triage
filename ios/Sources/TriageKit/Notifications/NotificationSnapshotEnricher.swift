import Foundation

/// Atomic session-bound state written by the main app into the shared App Group so the Notification
/// Service Extension can verify opt-in consent and account identity without cross-account races.
public struct SharedExtensionState: Codable, Hashable, Sendable {
    public var sessionID: String
    public var serverURL: String
    public var deviceID: String
    public var actor: String
    public var snapshotsEnabled: Bool

    public init(
        sessionID: String,
        serverURL: String,
        deviceID: String,
        actor: String,
        snapshotsEnabled: Bool
    ) {
        self.sessionID = sessionID
        self.serverURL = serverURL
        self.deviceID = deviceID
        self.actor = actor
        self.snapshotsEnabled = snapshotsEnabled
    }
}

/// Shared App Group and Keychain configuration read by both the main app and its extensions.
public enum TriageSharedConfig {
    /// Atomic JSON key holding `SharedExtensionState` bound to the active session.
    /// Absent (or `snapshotsEnabled == false`) means opted out.
    public static let extensionStateKey = "triage.shared-extension-state"

    public static func appGroupID(in bundle: Bundle = .main) -> String? {
        resolvedInfoValue(forKey: "TriageAppGroup", in: bundle)
    }

    public static func keychainAccessGroup(in bundle: Bundle = .main) -> String? {
        resolvedInfoValue(forKey: "TriageKeychainAccessGroup", in: bundle)
    }

    public static func sharedDefaults(appGroupID: String? = appGroupID()) -> UserDefaults {
        if let appGroupID, let suite = UserDefaults(suiteName: appGroupID) {
            return suite
        }
        return .standard
    }

    public static func loadExtensionState(in defaults: UserDefaults) -> SharedExtensionState? {
        guard let data = defaults.data(forKey: extensionStateKey) else { return nil }
        return try? JSONDecoder().decode(SharedExtensionState.self, from: data)
    }

    public static func saveExtensionState(_ state: SharedExtensionState?, in defaults: UserDefaults) {
        guard let state, let data = try? JSONEncoder().encode(state) else {
            defaults.removeObject(forKey: extensionStateKey)
            return
        }
        defaults.set(data, forKey: extensionStateKey)
    }

    public static func isPushSnapshotsEnabled(in defaults: UserDefaults) -> Bool {
        loadExtensionState(in: defaults)?.snapshotsEnabled == true
    }

    private static func resolvedInfoValue(forKey key: String, in bundle: Bundle) -> String? {
        guard let raw = bundle.object(forInfoDictionaryKey: key) as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("$(") else { return nil }
        return trimmed
    }
}

public struct NotificationSnapshotAttachment: Hashable, Sendable {
    public let data: Data
    public let fileExtension: String

    public init(data: Data, fileExtension: String) {
        self.data = data
        self.fileExtension = fileExtension
    }
}

/// Fetches a local Frigate camera snapshot directly from the user's Triage server on-device when an
/// APNs push arrives. Strictly read-only with respect to Keychain credentials (never refreshes or
/// mutates tokens from the extension process), gated on explicit session-bound opt-in consent and
/// positive `LocalAccount` origin matching.
public struct NotificationSnapshotEnricher: Sendable {
    /// Conservative per-snapshot ceiling suitable for iOS's 24 MiB Notification Service Extension budget.
    public static let maximumAttachmentBytes = 2 * 1024 * 1024

    public enum Result: Hashable, Sendable {
        /// User has not opted in to camera snapshots in notifications (the default).
        case skippedOptOut
        /// Notification is not a Frigate incident push.
        case skippedNotEligible
        /// No active signed-in session is readable from Keychain.
        case skippedNoSession
        /// Notification origin or active session does not positively match the opted-in account/device.
        case skippedOtherAccount
        /// Snapshot could not be fetched or validated within the time and size budget.
        case unavailable
        /// Validated local image bytes ready to attach to the notification.
        case attached(NotificationSnapshotAttachment)
    }

    public static func fetchSnapshot(
        userInfo: [AnyHashable: Any],
        stateProvider: @escaping @Sendable () -> SharedExtensionState?,
        credentials: any CredentialStore,
        transport: any HTTPTransport = URLSessionTransport(),
        timeout: Duration = .seconds(6),
        maxBytes: Int = maximumAttachmentBytes,
        now: @escaping @Sendable () -> Date = Date.init
    ) async -> Result {
        // Gate 1: Explicit session-bound opt-in checked BEFORE parsing or touching Keychain/network.
        guard let initialState = stateProvider(), initialState.snapshotsEnabled else {
            return .skippedOptOut
        }
        guard !initialState.sessionID.isEmpty, !initialState.deviceID.isEmpty else {
            return .skippedOtherAccount
        }
        guard let payload = TriageNotificationPayload(userInfo: userInfo) else {
            return .skippedNotEligible
        }
        return await fetchSnapshot(
            payload: payload,
            stateProvider: stateProvider,
            credentials: credentials,
            transport: transport,
            timeout: timeout,
            maxBytes: maxBytes,
            now: now
        )
    }

    public static func fetchSnapshot(
        payload: TriageNotificationPayload,
        stateProvider: @escaping @Sendable () -> SharedExtensionState?,
        credentials: any CredentialStore,
        transport: any HTTPTransport = URLSessionTransport(),
        timeout: Duration = .seconds(6),
        maxBytes: Int = maximumAttachmentBytes,
        now: @escaping @Sendable () -> Date = Date.init
    ) async -> Result {
        // Gate 1: Explicit session-bound opt-in checked BEFORE touching Keychain or network.
        guard let initialState = stateProvider(), initialState.snapshotsEnabled else {
            return .skippedOptOut
        }
        guard !initialState.sessionID.isEmpty, !initialState.deviceID.isEmpty else {
            return .skippedOtherAccount
        }

        // Gate 2: Only enrich Frigate pushes with a non-empty incident ID.
        guard payload.sourceType?.lowercased() == "frigate",
              !payload.incidentID.isEmpty else {
            return .skippedNotEligible
        }

        do {
            return try await withDeadline(timeout) {
                try Task.checkCancellation()

                // Gate 3: Strictly read-only Keychain lookup bound to the exact opted-in session.
                guard let stored = try? credentials.load() else { return .skippedNoSession }
                guard stored.sessionID == initialState.sessionID,
                      stored.server.baseURL.absoluteString == initialState.serverURL else {
                    return .skippedOtherAccount
                }

                // Gate 4: Require a POSITIVE `.same` verdict (never enrich unknown/missing origins).
                let local = LocalAccount(
                    serverURL: stored.server.baseURL,
                    actor: initialState.actor,
                    deviceIDs: [initialState.deviceID]
                )
                guard local.verdict(on: payload.origin) == .same else {
                    return .skippedOtherAccount
                }

                // Gate 5: Use existing bearer token read-only (never refresh/write Keychain in extension).
                guard let bearer = usableReadOnlyToken(from: stored.credential, now: now()) else {
                    return .unavailable
                }

                let api = TriageAPIClient(
                    server: stored.server,
                    tokens: StaticTokenProvider(bearer),
                    transport: transport
                )
                let media = CameraMediaClient(api: api)

                let detail = try await api.fetchIncident(id: payload.incidentID)
                try Task.checkCancellation()

                let incident = detail.incident
                guard incident.id == payload.incidentID,
                      incident.sourceType.lowercased() == "frigate" else {
                    return .unavailable
                }

                var imageData: Data?
                if let ref = incident.snapshotEvidence.first {
                    do {
                        imageData = try await media.fetchEvidence(ref)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        imageData = nil
                    }
                }
                try Task.checkCancellation()

                if imageData == nil, let camera = incident.cameras.first {
                    do {
                        imageData = try await media.fetchSnapshot(camera: camera.id)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        imageData = nil
                    }
                }
                try Task.checkCancellation()

                guard let data = imageData,
                      data.count <= maxBytes,
                      let ext = detectImageExtension(data) else {
                    return .unavailable
                }

                // Gate 6: Revalidate consent and active session right before returning attachment bytes.
                guard let currentState = stateProvider(),
                      currentState.snapshotsEnabled,
                      currentState.sessionID == initialState.sessionID,
                      currentState.serverURL == initialState.serverURL,
                      let currentStored = try? credentials.load(),
                      currentStored.sessionID == initialState.sessionID else {
                    return .skippedOtherAccount
                }

                return .attached(NotificationSnapshotAttachment(data: data, fileExtension: ext))
            }
        } catch {
            return .unavailable
        }
    }

    private static func usableReadOnlyToken(from credential: StoredSession.Credential, now: Date) -> String? {
        switch credential {
        case .apiToken(let token):
            let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        case .oidc(let tokens):
            let trimmed = tokens.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            if let expiresAt = tokens.expiresAt, expiresAt <= now {
                return nil
            }
            return trimmed
        case .session(let tokens):
            let trimmed = tokens.token.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, tokens.absoluteExpiresAt > now else { return nil }
            return trimmed
        }
    }

    /// Validates image magic bytes so HTML proxy pages or corrupt responses are never attached.
    public static func detectImageExtension(_ data: Data) -> String? {
        guard data.count >= 12 else { return nil }
        let bytes = [UInt8](data.prefix(12))
        // JPEG: FF D8 FF
        if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
            return "jpg"
        }
        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47
            && bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A && bytes[7] == 0x0A {
            return "png"
        }
        // WebP: RIFF....WEBP
        if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 {
            return "webp"
        }
        // HEIC/HEIF: ....ftyp(heic|heix|mif1|msf1)
        if bytes[4] == 0x66 && bytes[5] == 0x74 && bytes[6] == 0x79 && bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)
            if brand == "heic" || brand == "heix" || brand == "mif1" || brand == "msf1" {
                return "heic"
            }
        }
        return nil
    }
}
