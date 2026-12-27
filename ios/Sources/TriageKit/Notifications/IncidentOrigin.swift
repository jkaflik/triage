import CryptoKit
import Foundation

/// Which account, phone registration, and server a notification or Live Activity belongs to, as far as it says.
///
/// An incident ID means something only to the server that issued it, and an action counts for the person who is
/// signed in. A button left over from another account must therefore not act for this one.
public struct IncidentOrigin: Hashable, Sendable {
    /// ``LocalAccount/fingerprint``, or the account name from `GET /api/auth/me`.
    public var accountID: String?
    /// The `id` the phone was registered under. The app makes a new one for every account.
    public var deviceID: String?
    /// Host of the server, with its port unless that is 443. A full origin with `https://` works too.
    public var serverOrigin: String?

    /// Empty values count as absent.
    public init(accountID: String? = nil, deviceID: String? = nil, serverOrigin: String? = nil) {
        func present(_ value: String?) -> String? { value.flatMap { $0.isEmpty ? nil : $0 } }
        self.accountID = present(accountID)
        self.deviceID = present(deviceID)
        self.serverOrigin = present(serverOrigin)
    }

    enum CodingKeys: String, CodingKey, CaseIterable {
        case accountID = "account_id"
        case deviceID = "device_id"
        case serverOrigin = "server_origin"
    }

    /// Reads the fields of a push. One of the wrong type matches nobody, instead of passing for a missing one.
    init(userInfo: [AnyHashable: Any]) {
        func value(_ key: CodingKeys) -> String? {
            userInfo[key.rawValue].map { $0 as? String ?? String(describing: $0) }
        }
        self.init(accountID: value(.accountID), deviceID: value(.deviceID), serverOrigin: value(.serverOrigin))
    }
}

/// The account this phone is signed in to.
public struct LocalAccount: Hashable, Sendable {
    public var serverURL: URL
    public var actor: String
    /// The IDs this phone is or was registered under for this very account.
    public var deviceIDs: Set<String>

    public init(serverURL: URL, actor: String, deviceIDs: Set<String>) {
        self.serverURL = serverURL
        self.actor = actor
        self.deviceIDs = deviceIDs
    }

    public enum Verdict: Hashable, Sendable {
        case same
        case other
        /// The origin names neither an account nor a phone registration.
        case unknown
    }

    /// Everything the origin says has to fit.
    public func verdict(on origin: IncidentOrigin) -> Verdict {
        if let server = origin.serverOrigin, !isServer(server) { return .other }
        if let account = origin.accountID, account != fingerprint, account != actor { return .other }
        if let device = origin.deviceID, !deviceIDs.contains(device) { return .other }
        return origin.accountID == nil && origin.deviceID == nil ? .unknown : .same
    }

    /// Names the account on this server without revealing it.
    public var fingerprint: String {
        SHA256.hash(data: Data("\(serverURL.absoluteString)\n\(actor)".utf8)).prefix(16)
            .map { String(format: "%02x", $0) }.joined()
    }

    /// What the app writes on the Live Activities it starts.
    public var origin: IncidentOrigin { IncidentOrigin(accountID: fingerprint) }

    private func isServer(_ origin: String) -> Bool {
        guard let theirs = URLComponents(string: origin.contains("://") ? origin : "https://\(origin)"),
              let ours = URLComponents(url: serverURL, resolvingAgainstBaseURL: false)
        else { return false }
        func port(_ url: URLComponents) -> Int { url.port ?? (url.scheme?.lowercased() == "http" ? 80 : 443) }
        return theirs.host?.lowercased() == ours.host?.lowercased() && port(theirs) == port(ours)
    }
}
