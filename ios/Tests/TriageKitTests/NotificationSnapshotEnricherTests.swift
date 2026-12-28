import Foundation
import Testing
@testable import TriageKit

private final class CountingCredentialStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: StoredSession?
    private var _loadCount = 0
    private var _saveCount = 0
    private var _clearCount = 0

    init(_ session: StoredSession? = nil) { self.stored = session }

    var loadCount: Int { lock.withLock { _loadCount } }
    var saveCount: Int { lock.withLock { _saveCount } }
    var clearCount: Int { lock.withLock { _clearCount } }

    func replace(_ session: StoredSession?) { lock.withLock { stored = session } }

    func load() throws -> StoredSession? {
        lock.withLock {
            _loadCount += 1
            return stored
        }
    }

    func save(_ session: StoredSession) throws {
        lock.withLock {
            _saveCount += 1
            stored = session
        }
    }

    func clear() throws {
        lock.withLock {
            _clearCount += 1
            stored = nil
        }
    }
}

@Suite struct NotificationSnapshotEnricherTests {
    private static let sampleJPEG = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02])
    private static let samplePNG = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
    private static let sampleWebP = Data([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56])
    private static let sampleHEIC = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00])

    private func makeStoredSession(
        sessionID: String = "sess-1",
        credential: StoredSession.Credential = .apiToken("tok-123")
    ) throws -> StoredSession {
        let server = try ServerConfiguration(userInput: "https://triage.example.com")
        return StoredSession(server: server, sessionID: sessionID, credential: credential)
    }

    private func makeState(
        sessionID: String = "sess-1",
        deviceID: String = "dev-1",
        actor: String = "jan.kowalski",
        enabled: Bool = true
    ) -> SharedExtensionState {
        SharedExtensionState(
            sessionID: sessionID,
            serverURL: "https://triage.example.com",
            deviceID: deviceID,
            actor: actor,
            snapshotsEnabled: enabled
        )
    }

    @Test func optOutDefaultMakesZeroKeychainOrNetworkCalls() async throws {
        let transport = MockTransport([])
        let store = CountingCredentialStore(try makeStoredSession())
        let state = makeState(enabled: false)
        let userInfo: [AnyHashable: Any] = [
            "incident_id": "inc_fr_1",
            "source_type": "frigate",
            "device_id": "dev-1",
            "aps": ["mutable-content": 1],
        ]

        let result = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: transport
        )
        #expect(result == .skippedOptOut)
        #expect(store.loadCount == 0)
        #expect(store.saveCount == 0)
        #expect(transport.requests.isEmpty)
    }

    @Test func skipsNonFrigateIncidentsEvenWhenOptedIn() async throws {
        let transport = MockTransport([])
        let store = CountingCredentialStore(try makeStoredSession())
        let state = makeState()
        let userInfo: [AnyHashable: Any] = [
            "incident_id": "inc_am_1",
            "source_type": "alertmanager",
            "device_id": "dev-1",
        ]

        let result = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: transport
        )
        #expect(result == .skippedNotEligible)
        #expect(store.loadCount == 0)
        #expect(transport.requests.isEmpty)
    }

    @Test func requiresPositiveOriginMatchAndMatchingSessionID() async throws {
        let transport = MockTransport([])
        let store = CountingCredentialStore(try makeStoredSession(sessionID: "sess-1"))
        let state = makeState(sessionID: "sess-1", deviceID: "dev-mine")

        // Missing origin (unknown verdict) MUST NOT enrich
        let missingOrigin = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: ["incident_id": "inc_fr_1", "source_type": "frigate"],
            stateProvider: { state },
            credentials: store,
            transport: transport
        )
        #expect(missingOrigin == .skippedOtherAccount)

        // Wrong device_id MUST NOT enrich
        let wrongDevice = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: ["incident_id": "inc_fr_1", "source_type": "frigate", "device_id": "dev-other"],
            stateProvider: { state },
            credentials: store,
            transport: transport
        )
        #expect(wrongDevice == .skippedOtherAccount)

        // Mismatched sessionID between shared state and Keychain MUST NOT enrich
        let mismatchedState = makeState(sessionID: "sess-old", deviceID: "dev-mine")
        let staleSession = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: ["incident_id": "inc_fr_1", "source_type": "frigate", "device_id": "dev-mine"],
            stateProvider: { mismatchedState },
            credentials: store,
            transport: transport
        )
        #expect(staleSession == .skippedOtherAccount)
        #expect(transport.requests.isEmpty)
    }

    @Test func expiredOIDCTokenSkipsWithoutWritingKeychainOrCallingNetwork() async throws {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let expiredTokens = OIDCTokens(
            bearerToken: "expired-jwt",
            refreshToken: "rt-single-use",
            expiresAt: now.addingTimeInterval(-60),
            tokenEndpoint: URL(string: "https://idp.example.com/token")!,
            clientID: "triage-ios",
            issuer: "https://idp.example.com"
        )
        let store = CountingCredentialStore(try makeStoredSession(credential: .oidc(expiredTokens)))
        let transport = MockTransport([])
        let state = makeState()

        let result = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: ["incident_id": "inc_fr_1", "source_type": "frigate", "device_id": "dev-1"],
            stateProvider: { state },
            credentials: store,
            transport: transport,
            now: { now }
        )
        #expect(result == .unavailable)
        #expect(store.saveCount == 0)
        #expect(transport.requests.isEmpty)
    }

    @Test func fetchesEventSnapshotLocallyReadOnlyWhenOptedIn() async throws {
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
        let transport = MockTransport([
            .json(200, detailJSON),
            .body(200, Self.sampleJPEG, contentType: "image/jpeg"),
        ])
        let store = CountingCredentialStore(try makeStoredSession())
        let state = makeState()
        let userInfo: [AnyHashable: Any] = [
            "incident_id": "inc_fr_1",
            "source_type": "frigate",
            "device_id": "dev-1",
            "aps": ["mutable-content": 1],
        ]

        let result = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: transport
        )
        #expect(result == .attached(NotificationSnapshotAttachment(data: Self.sampleJPEG, fileExtension: "jpg")))
        #expect(store.saveCount == 0)
        #expect(transport.requests.count == 2)
        #expect(transport.requests[0].url?.path == "/api/incidents/inc_fr_1")
        #expect(transport.requests[1].url?.path == "/sources/frigate/events/evt-1/snapshot.jpg")
    }

    @Test func fallsBackToCameraSnapshotRejectsCorruptAndOversizedBytesAndValidatesFormats() async throws {
        let detailJSON = #"""
        {
          "incident": {
            "id": "inc_fr_2",
            "source_type": "frigate",
            "source_id": "default",
            "correlation_key": "frigate:perimeter",
            "title": "Person detected",
            "summary": "Driveway",
            "severity": "High",
            "status": "New",
            "activity_state": "Live",
            "attributes": {"camera": "driveway"},
            "evidence_refs": [],
            "created_at_ms": 1700000000000
          },
          "delivery_attempts": []
        }
        """#
        let store = CountingCredentialStore(try makeStoredSession())
        let state = makeState()
        let userInfo: [AnyHashable: Any] = [
            "incident_id": "inc_fr_2",
            "source_type": "frigate",
            "device_id": "dev-1",
        ]

        let okTransport = MockTransport([
            .json(200, detailJSON),
            .body(200, Self.samplePNG, contentType: "image/png"),
        ])
        let okResult = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: okTransport
        )
        #expect(okResult == .attached(NotificationSnapshotAttachment(data: Self.samplePNG, fileExtension: "png")))
        #expect(okTransport.requests[1].url?.path == "/sources/frigate/cameras/driveway/snapshot.jpg")

        // HTML proxy masquerading as image/jpeg rejected by magic bytes
        let badTransport = MockTransport([
            .json(200, detailJSON),
            .body(200, Data("<html>Login</html>".utf8), contentType: "image/jpeg"),
        ])
        let badResult = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: badTransport
        )
        #expect(badResult == .unavailable)

        // Oversized payload rejected by extension memory bound
        let oversized = Self.sampleJPEG + Data(repeating: 0x00, count: 64)
        let bigTransport = MockTransport([
            .json(200, detailJSON),
            .body(200, oversized, contentType: "image/jpeg"),
        ])
        let bigResult = await NotificationSnapshotEnricher.fetchSnapshot(
            userInfo: userInfo,
            stateProvider: { state },
            credentials: store,
            transport: bigTransport,
            maxBytes: 32
        )
        #expect(bigResult == .unavailable)

        // WebP and HEIC signatures recognized
        #expect(NotificationSnapshotEnricher.detectImageExtension(Self.sampleWebP) == "webp")
        #expect(NotificationSnapshotEnricher.detectImageExtension(Self.sampleHEIC) == "heic")
    }

    @Test func sharedStateDefaultsToOptOutAndClearsCleanly() {
        let suite = "triage.test.snapshots.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(!TriageSharedConfig.isPushSnapshotsEnabled(in: defaults))
        TriageSharedConfig.saveExtensionState(makeState(enabled: true), in: defaults)
        #expect(TriageSharedConfig.isPushSnapshotsEnabled(in: defaults))
        TriageSharedConfig.saveExtensionState(nil, in: defaults)
        #expect(!TriageSharedConfig.isPushSnapshotsEnabled(in: defaults))
    }
}
