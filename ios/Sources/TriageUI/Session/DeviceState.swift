import CryptoKit
import Foundation
import TriageKit

/// The account a phone is registered for, on one server.
public struct DeviceOwner: Codable, Hashable, Sendable {
    /// Base URL of the server.
    public let server: String
    public let account: String

    init(server: ServerConfiguration, account: String) {
        self.server = server.baseURL.absoluteString
        self.account = account
    }
}

/// A registration the app had to leave behind on a server. Until it is gone, that server may keep paging this
/// phone for an account that is no longer signed in here.
public struct LeftoverRegistration: Codable, Hashable, Sendable, Identifiable {
    public let deviceID: String
    public let owner: DeviceOwner
    /// Fingerprint of the Apple token the server had. `nil` if unknown.
    var token: String?
    public var id: String { deviceID }
}

/// What this phone remembers about paging, apart from the credentials.
///
/// Apple's tokens belong to the phone and can arrive before anyone has signed in, so they are kept here
/// rather than in the session. The contact and device ID belong to whoever is signed in.
@MainActor
final class DeviceState {
    /// Known only after iOS delivers it, once per launch.
    var apnsToken: String?
    var liveActivitiesEnabled = false
    /// The push-to-start token the server has confirmed since launch. It is not sent again until it changes.
    var confirmedPushToStartToken: String?

    private let defaults: UserDefaults

    private enum Key {
        static let device = "triage.device-id"
        static let contact = "triage.contact-id"
        static let owner = "triage.account"
        static let pushToStart = "triage.push-to-start-token"
        static let registeredToken = "triage.registered-token"
        static let leftovers = "triage.leftover-registrations"
    }

    init(defaults: UserDefaults) { self.defaults = defaults }

    /// Identifies this phone to the server. A new one is made for every account.
    var deviceID: String {
        if let existing = defaults.string(forKey: Key.device) { return existing }
        let id = "ios-\(UUID().uuidString.lowercased())"
        defaults.set(id, forKey: Key.device)
        return id
    }

    var contactID: String? {
        get { defaults.string(forKey: Key.contact) }
        set { defaults.set(newValue, forKey: Key.contact) }
    }

    /// The server and account the values above belong to.
    var owner: DeviceOwner? {
        get { decode(Key.owner) }
        set { encode(newValue, Key.owner) }
    }

    /// Without a contact nothing was ever sent to the server, so there is nothing to remove from it either.
    var mayBeRegistered: Bool { contactID != nil }

    /// Fingerprint of the Apple token the server last confirmed for this account.
    private(set) var registeredToken: String? {
        get { defaults.string(forKey: Key.registeredToken) }
        set { defaults.set(newValue, forKey: Key.registeredToken) }
    }

    func confirmRegistration(of token: String) { registeredToken = Self.fingerprint(token) }

    private static func fingerprint(_ token: String) -> String { Data(SHA256.hash(data: Data(token.utf8))).base64EncodedString() }

    private(set) var leftovers: [LeftoverRegistration] {
        get { decode(Key.leftovers) ?? [] }
        set { encode(newValue.isEmpty ? nil : newValue, Key.leftovers) }
    }

    /// Remembers that the server could not be told to forget this phone.
    func leaveRegistrationBehind() {
        guard mayBeRegistered, let owner else { return }
        leftovers.append(LeftoverRegistration(
            deviceID: deviceID, owner: owner, token: registeredToken ?? apnsToken.map(Self.fingerprint)
        ))
    }

    func forget(_ leftover: LeftoverRegistration) { leftovers.removeAll { $0 == leftover } }

    private func decode<T: Decodable>(_ key: String) -> T? {
        defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    private func encode(_ value: (some Encodable)?, _ key: String) {
        defaults.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: key)
    }

    /// iOS reports this token when it changes, not at every launch, so the last one is kept. It is useless
    /// without the server's APNs key. An empty value never replaces a real one.
    var pushToStartToken: String? {
        get { defaults.string(forKey: Key.pushToStart) }
        set {
            guard let newValue, !newValue.isEmpty else { return }
            defaults.set(newValue, forKey: Key.pushToStart)
        }
    }

    /// Forgets the account. The push-to-start token stays, because iOS will not send it again, and so do
    /// leftover registrations, because they are still true.
    func reset() {
        apnsToken = nil
        confirmedPushToStartToken = nil
        for key in [Key.device, Key.contact, Key.owner, Key.registeredToken] { defaults.removeObject(forKey: key) }
    }
}
