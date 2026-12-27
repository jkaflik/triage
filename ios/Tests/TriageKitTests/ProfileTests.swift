import Foundation
import Testing
@testable import TriageKit

@Suite struct ProfileModelTests {
    private static let profileJSON = #"{"owner_key":"oidc:sub-1","actor":"sam@example.com","display_name":"Sam Rivera","avatar_data_url":"data:image/png;base64,iVBORw0KGgo=","updated_at_ms":1700000000123}"#

    @Test func decodesAndEncodesServerSpelling() throws {
        let profile: UserProfile = try decode(Self.profileJSON)
        #expect(profile.ownerKey == "oidc:sub-1")
        #expect(profile.actor == "sam@example.com")
        #expect(profile.displayName == "Sam Rivera")
        #expect(profile.avatarDataURL == "data:image/png;base64,iVBORw0KGgo=")
        #expect(profile.updatedAtMs == 1_700_000_000_123)

        let encoded = try JSONEncoder().encode(profile)
        let object = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(object["owner_key"] as? String == "oidc:sub-1")
        #expect(object["actor"] as? String == "sam@example.com")
        #expect(object["display_name"] as? String == "Sam Rivera")
        #expect(object["avatar_data_url"] as? String == "data:image/png;base64,iVBORw0KGgo=")
        #expect(object["updated_at_ms"] as? Int64 == 1_700_000_000_123)
        #expect(try JSONDecoder().decode(UserProfile.self, from: encoded) == profile)
    }

    @Test func defaultsMissingProfileFields() throws {
        let profile: UserProfile = try decode(#"{"actor":"owner"}"#)
        #expect(profile.ownerKey.isEmpty && profile.displayName.isEmpty)
        #expect(profile.avatarDataURL.isEmpty && profile.updatedAtMs == 0)
    }

    @Test func principalProfileIsOptionalForOlderServers() throws {
        let without: Principal = try decode(#"{"actor":"owner","scopes":["Admin"],"auth_method":"bearer"}"#)
        #expect(without.profile == nil)
        let nullProfile: Principal = try decode(#"{"actor":"owner","auth_method":"bearer","profile":null}"#)
        #expect(nullProfile.profile == nil)
        let with: Principal = try decode(#"{"actor":"owner","scopes":["Admin"],"auth_method":"bearer","profile":\#(Self.profileJSON)}"#)
        #expect(with.profile?.displayName == "Sam Rivera")
        // A broken extra never locks anyone out of the app.
        let malformed: Principal = try decode(#"{"actor":"owner","scopes":["Admin"],"auth_method":"bearer","profile":"oops"}"#)
        #expect(malformed.actor == "owner" && malformed.profile == nil)
    }

    @Test func storedSessionWithoutProfileStillDecodes() throws {
        let server = try ServerConfiguration(userInput: "triage.example.com")
        let session = StoredSession(server: server, sessionID: "s1", credential: .apiToken("t"))
        var object = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(session)) as? [String: Any])
        object.removeValue(forKey: "profile")
        let legacy = try JSONDecoder().decode(StoredSession.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(legacy.profile == nil && legacy.credential == .apiToken("t"))

        let profile = UserProfile(ownerKey: "owner", actor: "owner", displayName: "Owner", updatedAtMs: 1)
        let current = StoredSession(server: server, sessionID: "s2", credential: .apiToken("t"), profile: profile)
        #expect(try JSONDecoder().decode(StoredSession.self, from: JSONEncoder().encode(current)).profile == profile)
    }

    @Test func decodesAvatarDataOnlyForSmallRasterDataURLs() throws {
        let bytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let base64 = bytes.base64EncodedString()
        for prefix in ["data:image/jpeg;base64,", "data:image/png;base64,", "data:image/webp;base64,"] {
            let profile = UserProfile(avatarDataURL: prefix + base64)
            #expect(profile.decodedAvatarImageData() == bytes)
        }
        let rejected = [
            "data:image/svg+xml;base64,\(base64)",
            "data:image/gif;base64,\(base64)",
            "DATA:IMAGE/JPEG;BASE64,\(base64)",
            "data:image/jpeg;base64,",
            "data:image/jpeg;base64,not base64!",
            "data:image/jpeg;base64,\(base64)\n",
            "https://example.com/avatar.jpg",
            "data:image/jpeg,rawbytes",
            "",
        ]
        for url in rejected {
            #expect(UserProfile(avatarDataURL: url).decodedAvatarImageData() == nil, "\(url)")
        }
        #expect(UserProfile.decodedAvatarImageData(from: "data:image/png;base64,\(base64)") == bytes)

        let largest = Data(repeating: 0x41, count: UserProfile.maximumAvatarBytes)
        #expect(UserProfile(avatarDataURL: "data:image/png;base64," + largest.base64EncodedString()).decodedAvatarImageData() == largest)
        let tooLarge = Data(repeating: 0x41, count: UserProfile.maximumAvatarBytes + 1)
        #expect(UserProfile(avatarDataURL: "data:image/png;base64," + tooLarge.base64EncodedString()).decodedAvatarImageData() == nil)
    }

    @Test func resolvesProfilesByOwnerKeyActorAndEmailLocalPart() {
        let byOwner = UserProfile(ownerKey: "oidc:sub-1", actor: "sam@example.com", displayName: "Sam")
        let byActor = UserProfile(ownerKey: "k2", actor: "Alex@Example.com", displayName: "Alex")
        let byLocal = UserProfile(ownerKey: "k3", actor: "pat@example.com", displayName: "Pat")
        let profiles = [byOwner, byActor, byLocal]

        #expect(resolveProfile(forActor: "oidc:sub-1", in: profiles, fallbackMe: nil) == byOwner)
        #expect(resolveProfile(forActor: "alex@example.com", in: profiles, fallbackMe: nil) == byActor)
        #expect(resolveProfile(forActor: " ALex@EXAMPLE.com ", in: profiles, fallbackMe: nil) == byActor)
        #expect(resolveProfile(forActor: "pat", in: profiles, fallbackMe: nil) == byLocal)
        #expect(resolveProfile(forActor: "  PAT  ", in: profiles, fallbackMe: nil) == byLocal)
        #expect(resolveProfile(forActor: "pat@other.example", in: profiles, fallbackMe: nil) == nil)
        #expect(resolveProfile(forActor: "system:escalation", in: profiles, fallbackMe: nil) == nil)
        #expect(resolveProfile(forActor: "", in: profiles, fallbackMe: nil) == nil)
        #expect(resolveProfile(forActor: "stranger", in: profiles, fallbackMe: nil) == nil)
    }

    @Test func prefersExactMatchesAndRejectsAmbiguousLocalParts() {
        let byOwnerKey = UserProfile(ownerKey: "sam@example.com", actor: "sam-handle", displayName: "Owner Key")
        let byActor = UserProfile(ownerKey: "other-key", actor: "sam@example.com", displayName: "Actor")
        let byLocal = UserProfile(ownerKey: "third-key", actor: "sam@elsewhere.example", displayName: "Local")
        let all = [byLocal, byActor, byOwnerKey]
        // Exact owner key beats an exact actor match and local-part matches.
        #expect(resolveProfile(forActor: "sam@example.com", in: all, fallbackMe: nil) == byOwnerKey)
        // Exact actor beats local-part matches when no owner key matches.
        #expect(resolveProfile(forActor: "sam@example.com", in: [byLocal, byActor], fallbackMe: nil) == byActor)

        // A local part shared by profiles across domains is ambiguous and must not guess.
        let first = UserProfile(ownerKey: "k1", actor: "sam@one.example", displayName: "Sam One")
        let second = UserProfile(ownerKey: "k2", actor: "sam@two.example", displayName: "Sam Two")
        #expect(resolveProfile(forActor: "sam", in: [first, second], fallbackMe: nil) == nil)
        #expect(resolveProfile(forActor: "sam@three.example", in: [first, second], fallbackMe: nil) == nil)
        // Exact actor and owner key still resolve across an ambiguous local part.
        #expect(resolveProfile(forActor: "sam@one.example", in: [first, second], fallbackMe: nil) == first)
        let exactOwner = UserProfile(ownerKey: "sam", actor: "someone-else", displayName: "Owner")
        #expect(resolveProfile(forActor: "sam", in: [first, second, exactOwner], fallbackMe: nil) == exactOwner)

        // The signed-in principal's own profile does not break an ambiguous local part.
        let meProfile = UserProfile(ownerKey: "k4", actor: "sam@four.example", displayName: "Me", updatedAtMs: 10)
        let me = Principal(
            actor: "sam@four.example", email: "sam@four.example", scopes: [.admin], authMethod: "oidc", profile: meProfile
        )
        #expect(resolveProfile(forActor: "sam", in: [first, second], fallbackMe: me) == nil)
    }

    @Test func resolvesAgainstTheSignedInPrincipalAndPrefersTheNewerCopy() {
        let old = UserProfile(ownerKey: "owner", actor: "owner@example.com", displayName: "Old", updatedAtMs: 10)
        let me = Principal(
            actor: "owner@example.com", email: "owner@example.com", scopes: [.admin], authMethod: "oidc", profile: old
        )
        #expect(resolveProfile(forActor: "owner@example.com", in: [], fallbackMe: me) == old)
        #expect(resolveProfile(forActor: "owner", in: [], fallbackMe: me) == old)
        #expect(resolveProfile(forActor: "someone-else", in: [], fallbackMe: me) == nil)

        let listedNewer = UserProfile(ownerKey: "owner", actor: "owner@example.com", displayName: "New", updatedAtMs: 20)
        #expect(resolveProfile(forActor: "owner", in: [listedNewer], fallbackMe: me) == listedNewer)

        let fallbackNewer = UserProfile(ownerKey: "owner", actor: "owner@example.com", displayName: "Newest", updatedAtMs: 30)
        let updatedMe = Principal(
            actor: "owner@example.com", email: "owner@example.com", scopes: [.admin], authMethod: "oidc",
            profile: fallbackNewer
        )
        #expect(resolveProfile(forActor: "owner", in: [listedNewer], fallbackMe: updatedMe) == fallbackNewer)
    }

    @Test func buildsInitials() {
        #expect(UserProfile.initials(for: "Sam Rivera") == "SR")
        #expect(UserProfile.initials(for: "  sam   rivera ") == "SR")
        #expect(UserProfile.initials(for: "Sam") == "SA")
        #expect(UserProfile.initials(for: "A") == "A")
        #expect(UserProfile.initials(for: "sam.rivera@example.com") == "SR")
        #expect(UserProfile.initials(for: "sam@example.com") == "SA")
        #expect(UserProfile.initials(for: "owner") == "OW")
        #expect(UserProfile.initials(for: "Anna Maria Kowalska") == "AK")
        #expect(UserProfile.initials(for: "Sam Smith") == "SS")
        #expect(UserProfile.initials(for: "jane-doe") == "JD")
        #expect(UserProfile.initials(for: "jane_doe") == "JD")
        #expect(UserProfile.initials(for: "Łukasz Żółć") == "ŁŻ")
        #expect(UserProfile.initials(for: "") == "?")
        #expect(UserProfile.initials(for: "   ") == "?")
    }
}

@Suite(.language("en")) struct ProfileClientTests {
    private static let profileJSON = #"{"owner_key":"owner","actor":"sam@example.com","display_name":"Sam Rivera","avatar_data_url":"","updated_at_ms":100}"#

    @Test func readsAndUpdatesProfileOverDocumentedRoutes() async throws {
        let transport = MockTransport([
            .json(200, Self.profileJSON),
            .json(200, "[\(Self.profileJSON)]"),
            .json(200, Self.profileJSON),
            .json(200, Self.profileJSON),
        ])
        let api = try makeClient(transport)
        let fetched = try await api.fetchProfile()
        #expect(fetched.displayName == "Sam Rivera")
        let listed = try await api.listProfiles()
        #expect(listed.map(\.actor) == ["sam@example.com"])
        _ = try await api.updateProfile(displayName: "Sam R.", avatarDataURL: nil)
        _ = try await api.updateProfile(displayName: nil, avatarDataURL: nil, clearAvatar: true)

        #expect(transport.requests.map { "\($0.httpMethod!) \($0.url!.path)" } == [
            "GET /api/profile", "GET /api/profiles", "PUT /api/profile", "PUT /api/profile",
        ])
        #expect(transport.requests[0].value(forHTTPHeaderField: "Idempotency-Key") == nil)
        #expect(transport.requests[1].value(forHTTPHeaderField: "Idempotency-Key") == nil)
        let keys = transport.requests[2...].compactMap { $0.value(forHTTPHeaderField: "Idempotency-Key") }
        #expect(keys.count == 2 && Set(keys).count == 2)
        #expect(keys.allSatisfy { UUID(uuidString: $0) != nil })
        #expect(transport.requests[2].httpBody == Data(#"{"display_name":"Sam R."}"#.utf8))
        #expect(transport.requests[3].httpBody == Data(#"{"clear_avatar":true}"#.utf8))
        #expect(transport.requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer test-token" })
    }

    @Test func sendsAvatarAndClearOnlyWhenRequested() async throws {
        let transport = MockTransport([
            .json(200, Self.profileJSON), .json(200, Self.profileJSON), .json(200, Self.profileJSON),
        ])
        let api = try makeClient(transport)
        let avatar = "data:image/jpeg;base64,AAAA"
        _ = try await api.updateProfile(displayName: "Sam", avatarDataURL: avatar)
        _ = try await api.updateProfile(displayName: "Sam", avatarDataURL: avatar, clearAvatar: true)
        _ = try await api.updateProfile(displayName: nil, avatarDataURL: nil)

        #expect(transport.requests[0].httpBody == Data(#"{"avatar_data_url":"data:image/jpeg;base64,AAAA","display_name":"Sam"}"#.utf8))
        #expect(transport.requests[1].httpBody == Data(#"{"clear_avatar":true,"display_name":"Sam"}"#.utf8))
        #expect(transport.requests[2].httpBody == Data("{}".utf8))
    }

    @Test func credentialVaultPersistsProfileForItsOwnSessionOnly() async throws {
        let server = try ServerConfiguration(userInput: "triage.example.com")
        let store = InMemoryCredentialStore(StoredSession(server: server, sessionID: "s1", credential: .apiToken("t")))
        let vault = CredentialVault(store: store)
        let profile = UserProfile(ownerKey: "owner", actor: "owner", displayName: "Owner", updatedAtMs: 5)
        try await vault.setProfile(profile, for: SessionIdentity(server: server, sessionID: "s1"))
        #expect(store.load()?.profile == profile)
        #expect(store.load()?.credential == .apiToken("t"))

        let other = UserProfile(ownerKey: "other", actor: "other", displayName: "Other", updatedAtMs: 6)
        try await vault.setProfile(other, for: SessionIdentity(server: server, sessionID: "someone-else"))
        #expect(store.load()?.profile == profile)
    }

    @Test(.timeLimit(.minutes(1))) func profileMayChangeDuringATokenRefresh() async throws {
        let server = try ServerConfiguration(userInput: "triage.example.com")
        let tokens = OIDCTokens(
            bearerToken: "old", refreshToken: "r", expiresAt: .distantPast,
            tokenEndpoint: URL(string: "https://auth.example.com/token")!, clientID: "triage-ios",
            issuer: "https://auth.example.com"
        )
        let session = StoredSession(server: server, credential: .oidc(tokens))
        let store = InMemoryCredentialStore(session), vault = CredentialVault(store: store)
        let transport = GatedProfileTransport(#"{"access_token":"new","token_type":"Bearer","expires_in":3600}"#)
        let provider = SessionTokenProvider(
            session: session, vault: vault, oidc: OIDCClient(identity: session.identity, transport: transport)
        )
        let profile = UserProfile(ownerKey: "owner", actor: "owner", displayName: "Owner", updatedAtMs: 5)
        async let token = provider.accessToken()
        await transport.started.wait()
        try await vault.setProfile(profile, for: session.identity)
        transport.answer.open()
        #expect(try await token == "new")
        #expect(store.load()?.profile == profile)
        guard case .oidc(let fresh)? = store.load()?.credential else {
            Issue.record("credential was not refreshed")
            return
        }
        #expect(fresh.bearerToken == "new")
    }

    private struct GatedProfileTransport: HTTPTransport {
        let started = Gate(), answer = Gate()
        let body: String
        init(_ body: String) { self.body = body }
        func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
            started.open()
            await answer.wait()
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
            throw URLError(.unsupportedURL)
        }
    }
}
