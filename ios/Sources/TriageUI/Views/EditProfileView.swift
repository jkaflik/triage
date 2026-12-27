import SwiftUI
import TriageKit

#if os(iOS)
import PhotosUI
import UIKit
#endif

/// Changes the signed-in account's display name and photo.
struct EditProfileView: View {
    private enum AvatarChange: Equatable {
        case unchanged
        case replaced(String)
        case removed
    }

    private static let maximumNameScalars = 80

    private let session: TriageSession
    @ViewState private var displayName: String
    @ViewState private var avatarChange: AvatarChange = .unchanged
    @ViewState private var isSaving = false
    @ViewState private var isLoadingPhoto = false
    @ViewState private var errorMessage: String?
    #if os(iOS)
    @ViewState private var pickerItem: PhotosPickerItem?
    #endif
    @Environment(\.dismiss) private var dismiss

    init(session: TriageSession) {
        self.session = session
        let profile = session.myProfile
        let actor = session.principal?.actor ?? ""
        let initial = profile?.shownName ?? actor
        _displayName = ViewState(initialValue: Self.clampedName(initial))
    }

    private var profile: UserProfile? { session.myProfile }
    private var previewAvatarURL: String {
        switch avatarChange {
        case .unchanged: profile?.avatarDataURL ?? ""
        case .replaced(let url): url
        case .removed: ""
        }
    }
    private var hasPhoto: Bool { !previewAvatarURL.isEmpty }
    private var trimmedName: String {
        let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return Self.limitedScalars(trimmed, limit: Self.maximumNameScalars)
    }
    private var isBusy: Bool { isSaving || isLoadingPhoto }

    /// Limits the trimmed name to 80 Unicode scalars, matching the server's `chars()` count and the web app.
    private static func clampedName(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.unicodeScalars.count > maximumNameScalars else { return trimmed }
        return limitedScalars(trimmed, limit: maximumNameScalars)
    }

    private static func limitedScalars(_ value: String, limit: Int) -> String {
        guard value.unicodeScalars.count > limit else { return value }
        var scalars = String.UnicodeScalarView()
        for scalar in value.unicodeScalars.prefix(limit) { scalars.append(scalar) }
        return String(scalars)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    avatarSection
                    nameSection
                    if let errorMessage { Notice(message: errorMessage) }
                }
                .padding(TriageTheme.gutter)
            }
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Edit Profile"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("Cancel")) { dismiss() }
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        save()
                    } label: {
                        if isSaving {
                            ProgressView()
                        } else {
                            Text(L("Save"))
                        }
                    }
                    .disabled(trimmedName.isEmpty || isBusy)
                }
            }
            .onChange(of: displayName) { _, value in
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                guard trimmed.unicodeScalars.count > Self.maximumNameScalars else { return }
                let limited = Self.limitedScalars(trimmed, limit: Self.maximumNameScalars)
                if limited != value { displayName = limited }
            }
            .interactiveDismissDisabled(isSaving)
        }
        .tint(TriageTheme.accentText)
    }

    private var avatarSection: some View {
        Card {
            VStack(spacing: 16) {
                UserAvatarView(
                    name: trimmedName.isEmpty ? (profile?.shownName ?? "") : trimmedName,
                    avatarDataURL: previewAvatarURL,
                    size: 72
                )
                HStack(spacing: 10) {
                    #if os(iOS)
                    PhotosPicker(selection: $pickerItem, matching: .images, photoLibrary: .shared()) {
                        Label(L("Choose Photo"), systemImage: "photo")
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .buttonStyle(.triageSecondary)
                    .disabled(isBusy)
                    #else
                    Button {} label: {
                        Label(L("Choose Photo"), systemImage: "photo")
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .buttonStyle(.triageSecondary)
                    .disabled(true)
                    #endif
                    Button {
                        avatarChange = .removed
                        #if os(iOS)
                        pickerItem = nil
                        #endif
                    } label: {
                        Label(L("Remove Photo"), systemImage: "trash")
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .buttonStyle(.triageSecondary)
                    .disabled(!hasPhoto || isBusy)
                }
                if isLoadingPhoto {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel(L("Working…"))
                }
            }
        }
        #if os(iOS)
        .onChange(of: pickerItem) { _, item in
            guard let item else { return }
            Task { await loadPhoto(item) }
        }
        #endif
    }

    private var nameSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Display Name"))
            Card {
                TextField(L("Display Name"), text: $displayName)
                    .textFieldStyle(.plain)
                    .submitLabel(.done)
                    .foregroundStyle(TriageTheme.text)
            }
        }
    }

    private func save() {
        guard !isBusy, !trimmedName.isEmpty else { return }
        isSaving = true
        errorMessage = nil
        let avatarURL: String?
        let clearAvatar: Bool
        switch avatarChange {
        case .unchanged:
            avatarURL = nil
            clearAvatar = false
        case .replaced(let url):
            avatarURL = url
            clearAvatar = false
        case .removed:
            avatarURL = nil
            clearAvatar = true
        }
        Task {
            do {
                try await session.updateMyProfile(displayName: trimmedName, avatarDataURL: avatarURL, clearAvatar: clearAvatar)
                isSaving = false
                dismiss()
            } catch is CancellationError {
                isSaving = false
            } catch {
                isSaving = false
                errorMessage = error.localizedDescription
            }
        }
    }

    #if os(iOS)
    @MainActor
    private func loadPhoto(_ item: PhotosPickerItem) async {
        isLoadingPhoto = true
        errorMessage = nil
        defer {
            isLoadingPhoto = false
            if pickerItem == item { pickerItem = nil }
        }
        do {
            guard let data = try await item.loadTransferable(type: Data.self),
                  let image = UIImage(data: data),
                  let encoded = AvatarPhotoProcessor.dataURL(from: image)
            else {
                errorMessage = L("Couldn’t prepare that photo. Try another one.")
                return
            }
            avatarChange = .replaced(encoded)
        } catch is CancellationError {
        } catch {
            errorMessage = L("Couldn’t prepare that photo. Try another one.")
        }
    }
    #endif
}

#if os(iOS)
/// Center-crops a photo to a square and compresses it to a small JPEG data URL for the server.
enum AvatarPhotoProcessor {
    static let dimension: CGFloat = 256
    static let maximumBytes = 200 * 1024

    static func dataURL(from image: UIImage) -> String? {
        guard let jpeg = jpegData(from: image) else { return nil }
        return "data:image/jpeg;base64," + jpeg.base64EncodedString()
    }

    static func jpegData(from image: UIImage) -> Data? {
        guard image.size.width > 0, image.size.height > 0 else { return nil }
        let side = dimension
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
        let square = renderer.image { context in
            context.cgContext.setFillColor(UIColor.white.cgColor)
            context.cgContext.fill(CGRect(x: 0, y: 0, width: side, height: side))
            let scale = max(side / image.size.width, side / image.size.height)
            let drawSize = CGSize(width: image.size.width * scale, height: image.size.height * scale)
            let origin = CGPoint(x: (side - drawSize.width) / 2, y: (side - drawSize.height) / 2)
            image.draw(in: CGRect(origin: origin, size: drawSize))
        }
        for quality in [0.82, 0.72, 0.62, 0.52, 0.42, 0.34, 0.26, 0.18] {
            if let data = square.jpegData(compressionQuality: quality), data.count <= maximumBytes {
                return data
            }
        }
        return nil
    }
}
#endif
