import CryptoKit
import Foundation
import ImageIO
import SwiftUI
import TriageKit

extension UserProfile {
    /// The name people see for this profile: display name if set, otherwise the actor.
    var shownName: String {
        let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        let handle = actor.trimmingCharacters(in: .whitespacesAndNewlines)
        return handle.isEmpty ? ownerKey : handle
    }
}

private final class AvatarThumbnailEntry {
    let image: CGImage?
    let cost: Int

    init(_ image: CGImage?) {
        self.image = image
        cost = image.map { $0.bytesPerRow * $0.height } ?? 0
    }
}

/// Decoded avatar thumbnails, bounded by count and pixel cost. ImageIO downsamples to 256 px before decoding,
/// so a huge or malformed image never becomes a full-size bitmap in SwiftUI.
private final class AvatarThumbnailCache: @unchecked Sendable {
    static let shared = AvatarThumbnailCache()

    private let entries = NSCache<NSString, AvatarThumbnailEntry>()

    private init() {
        entries.countLimit = 128
        entries.totalCostLimit = 16 * 1024 * 1024
    }

    func image(for dataURL: String) -> CGImage? {
        guard !dataURL.isEmpty else { return nil }
        let key = Self.key(for: dataURL)
        if let cached = entries.object(forKey: key) { return cached.image }
        let image = Self.decodeThumbnail(from: dataURL)
        let entry = AvatarThumbnailEntry(image)
        entries.setObject(entry, forKey: key, cost: entry.cost)
        return image
    }

    private static func key(for dataURL: String) -> NSString {
        let digest = SHA256.hash(data: Data(dataURL.utf8))
        return digest.map { String(format: "%02x", $0) }.joined() as NSString
    }

    private static func decodeThumbnail(from dataURL: String) -> CGImage? {
        guard let data = UserProfile.decodedAvatarImageData(from: dataURL) else { return nil }
        guard let source = CGImageSourceCreateWithData(
            data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary
        ) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 256,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
    }
}

/// A small circular portrait: the profile photo when there is a valid one, otherwise initials on a quiet
/// neutral circle.
struct UserAvatarView: View {
    let name: String
    let avatarDataURL: String
    var size: CGFloat = 28

    init(name: String, avatarDataURL: String = "", size: CGFloat = 28) {
        self.name = name
        self.avatarDataURL = avatarDataURL
        self.size = size
    }

    init(profile: UserProfile?, fallbackName: String = "", size: CGFloat = 28) {
        let shown = profile?.shownName ?? ""
        let resolved = shown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? fallbackName : shown
        self.init(name: resolved, avatarDataURL: profile?.avatarDataURL ?? "", size: size)
    }

    var body: some View {
        ZStack {
            if let image = AvatarThumbnailCache.shared.image(for: avatarDataURL) {
                Image(decorative: image, scale: 1)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
            } else {
                Text(UserProfile.initials(for: name))
                    .font(.system(size: max(9, size * 0.4), weight: .semibold, design: .rounded))
                    .foregroundStyle(TriageTheme.textSecondary)
                    .minimumScaleFactor(0.65)
                    .lineLimit(1)
                    .frame(width: size, height: size)
                    .background(TriageTheme.surfaceRaised)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(Circle().strokeBorder(TriageTheme.border, lineWidth: max(1, size * 0.035)))
        .accessibilityHidden(true)
    }
}
