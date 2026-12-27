import Foundation

/// A person's public name and optional avatar, as served by `GET /api/profile` and `GET /api/profiles`.
public struct UserProfile: Codable, Hashable, Sendable {
    public var ownerKey: String
    public var actor: String
    public var displayName: String
    /// A `data:image/...;base64,` URL, or empty when no photo is set.
    public var avatarDataURL: String
    public var updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case ownerKey = "owner_key"
        case actor
        case displayName = "display_name"
        case avatarDataURL = "avatar_data_url"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        ownerKey: String = "", actor: String = "", displayName: String = "",
        avatarDataURL: String = "", updatedAtMs: Int64 = 0
    ) {
        self.ownerKey = ownerKey
        self.actor = actor
        self.displayName = displayName
        self.avatarDataURL = avatarDataURL
        self.updatedAtMs = updatedAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ownerKey = try c.value(.ownerKey, default: "")
        actor = try c.value(.actor, default: "")
        displayName = try c.value(.displayName, default: "")
        avatarDataURL = try c.value(.avatarDataURL, default: "")
        updatedAtMs = try c.value(.updatedAtMs, default: 0)
    }

    /// The largest avatar image this app accepts, decoded.
    public static let maximumAvatarBytes = 262_144

    private static let allowedAvatarPrefixes = [
        "data:image/jpeg;base64,",
        "data:image/png;base64,",
        "data:image/webp;base64,",
    ]

    /// The decoded raster image behind ``avatarDataURL``, or `nil` for anything that isn't a small base64
    /// JPEG, PNG or WebP data URL. SVG and remote URLs are never accepted.
    public func decodedAvatarImageData() -> Data? {
        Self.decodedAvatarImageData(from: avatarDataURL)
    }

    /// The same strict decoding as ``decodedAvatarImageData()`` for a data URL that isn't on a profile yet.
    public static func decodedAvatarImageData(from dataURL: String) -> Data? {
        guard let prefix = allowedAvatarPrefixes.first(where: { dataURL.hasPrefix($0) }) else { return nil }
        let payload = dataURL.dropFirst(prefix.count)
        guard !payload.isEmpty else { return nil }
        // Base64 grows by 4 characters per 3 bytes. Reject oversized input before decoding it.
        let maximumEncodedLength = (maximumAvatarBytes + 2) / 3 * 4
        guard payload.utf8.count <= maximumEncodedLength else { return nil }
        guard let data = Data(base64Encoded: String(payload)), !data.isEmpty, data.count <= maximumAvatarBytes
        else { return nil }
        return data
    }

    /// Up to two initials for a person's name, matching the web app: multi-word names use the first letter of
    /// the first and last words, single words use their first two letters.
    public static func initials(for name: String) -> String {
        let cleaned = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "?" }
        let base: String
        if let at = cleaned.firstIndex(of: "@"), at > cleaned.startIndex {
            base = String(cleaned[..<at])
        } else {
            base = cleaned
        }
        let parts = base.split {
            $0.isWhitespace || $0 == "." || $0 == "_" || $0 == "-"
        }.map(String.init)
        guard let first = parts.first, !first.isEmpty else { return "?" }
        if parts.count == 1 {
            return String(first.prefix(2)).uppercased()
        }
        let last = parts[parts.count - 1]
        return (String(first.prefix(1)) + String(last.prefix(1))).uppercased()
    }
}

/// Finds a profile for an incident or timeline actor.
///
/// Matching is strict and ordered: an exact `ownerKey`, then an `actor` ignoring case, and finally an email's
/// local part only when exactly one profile matches it. An ambiguous local part (for example `sam@a.example`
/// and `sam@b.example` for `sam`) returns `nil` instead of attributing an event to the wrong person. When the
/// profiles list has nothing (or an older copy), the signed-in principal's own profile participates too; the
/// newer copy wins.
public func resolveProfile(forActor actor: String, in profiles: [UserProfile], fallbackMe: Principal?) -> UserProfile? {
    let raw = actor.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return nil }

    func newest(_ candidates: [UserProfile]) -> UserProfile? {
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

    let own = fallbackMe?.profile
    let ownMatchesExactly = fallbackMe.map { matchesPrincipalExactly(raw, $0) } ?? false

    // 1. Exact owner key.
    var exactOwnerMatches = profiles.filter { !$0.ownerKey.isEmpty && $0.ownerKey == raw }
    if let own, !own.ownerKey.isEmpty, own.ownerKey == raw { exactOwnerMatches.append(own) }
    if let match = newest(exactOwnerMatches) { return match }

    // 2. Exact actor ignoring case, or the signed-in principal's own actor/email.
    var exactActorMatches = profiles.filter {
        !$0.actor.isEmpty && $0.actor.caseInsensitiveCompare(raw) == .orderedSame
    }
    if let own, ownMatchesExactly || (!own.actor.isEmpty && own.actor.caseInsensitiveCompare(raw) == .orderedSame) {
        exactActorMatches.append(own)
    }
    if let match = newest(exactActorMatches) { return match }

    // 3. Email local part, only when it identifies exactly one person.
    var localMatches = profiles.filter {
        matchesEmailLocalPart(raw, $0.actor) || matchesEmailLocalPart(raw, $0.ownerKey)
    }
    if let own {
        let ownMatchesLocal = matchesEmailLocalPart(raw, own.actor)
            || matchesEmailLocalPart(raw, own.ownerKey)
            || (fallbackMe.map {
                matchesEmailLocalPart(raw, $0.actor) || matchesEmailLocalPart(raw, $0.email)
            } ?? false)
        if ownMatchesLocal { localMatches.append(own) }
    }
    var groups: [[UserProfile]] = []
    for candidate in localMatches {
        if let index = groups.firstIndex(where: { group in
            group.contains(where: { sameProfileIdentity($0, candidate) })
        }) {
            groups[index].append(candidate)
        } else {
            groups.append([candidate])
        }
    }
    guard groups.count == 1, let group = groups.first else { return nil }
    return newest(group)
}

private func matchesPrincipalExactly(_ raw: String, _ me: Principal) -> Bool {
    if !me.actor.isEmpty, me.actor.caseInsensitiveCompare(raw) == .orderedSame { return true }
    if !me.email.isEmpty, me.email.caseInsensitiveCompare(raw) == .orderedSame { return true }
    return false
}

private func sameProfileIdentity(_ first: UserProfile, _ second: UserProfile) -> Bool {
    if !first.ownerKey.isEmpty, !second.ownerKey.isEmpty { return first.ownerKey == second.ownerKey }
    if !first.actor.isEmpty, !second.actor.isEmpty {
        return first.actor.caseInsensitiveCompare(second.actor) == .orderedSame
    }
    return false
}

/// Compares an unqualified actor shorthand against an email local part (never matching two different email domains).
private func matchesEmailLocalPart(_ lookup: String, _ candidate: String) -> Bool {
    let a = lookup.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let b = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !a.isEmpty, !b.isEmpty, !a.contains("@") else { return false }
    guard let bAt = b.firstIndex(of: "@") else { return false }
    let right = String(b[..<bAt])
    guard !right.isEmpty else { return false }
    return a == right
}
