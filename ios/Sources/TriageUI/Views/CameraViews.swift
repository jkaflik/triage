import CoreGraphics
import ImageIO
import SwiftUI
import TriageKit

/// Decodes off the main actor and bounds memory, whatever resolution a camera sends.
func decodeImage(_ data: Data, maxPixels: Int) async -> CGImage? {
    await Task.detached(priority: .userInitiated) {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ] as CFDictionary)
    }.value
}

/// Cameras and stills attached to an incident, loaded straight from the Triage server.
struct EvidenceSection: View {
    let incident: Incident
    let media: CameraMediaClient
    let open: (CameraInfo) -> Void

    var body: some View {
        let cameras = incident.cameras
        let stills = incident.snapshotEvidence
        if !cameras.isEmpty || !stills.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(cameras.count > 1 ? L("Cameras") : L("Camera"))
                ForEach(cameras) { camera in
                    Button { open(camera) } label: {
                        EvidenceImage(caption: camera.name, badge: L("Watch Live")) { try await media.fetchSnapshot(camera: camera.id) }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L("Watch \(camera.name) live"))
                }
                ForEach(stills) { still in
                    EvidenceImage(caption: still.label.isEmpty ? L("Snapshot") : still.label, badge: nil) { try await media.fetchEvidence(still) }
                }
                Label(L("Loaded directly from your server. Never sent through push notifications."), systemImage: "lock.fill")
                    .font(.caption).foregroundStyle(TriageTheme.textSecondary)
            }
        }
    }
}

private struct EvidenceImage: View {
    let caption: String
    let badge: String?
    let load: @Sendable () async throws -> Data
    @ViewState private var image: CGImage?
    @ViewState private var didFail = false

    var body: some View {
        ZStack {
            Color.black
            if let image {
                Image(decorative: image, scale: 1).resizable().scaledToFill()
            } else if didFail {
                VStack(spacing: 8) {
                    Image(systemName: "video.slash").font(.title2)
                    Text(L("Can’t load a preview from here")).font(.footnote)
                }
                .foregroundStyle(.white.opacity(0.75))
            } else {
                ProgressView().tint(.white)
            }
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .overlay(alignment: .bottom) {
            HStack {
                Text(caption).font(.subheadline.weight(.semibold))
                Spacer()
                if let badge { Label(badge, systemImage: "play.fill").font(.caption.weight(.semibold)) }
            }
            .foregroundStyle(.white)
            .padding(12)
            .background(LinearGradient(colors: [.clear, .black.opacity(0.7)], startPoint: .top, endPoint: .bottom))
        }
        .clipShape(.rect(cornerRadius: TriageTheme.cardRadius, style: .continuous))
        .contentShape(.rect)
        .task {
            do { image = await decodeImage(try await load(), maxPixels: 1000) } catch {}
            didFail = image == nil && !Task.isCancelled
        }
    }
}

/// Plays MJPEG and falls back to polling snapshots when streaming is not possible.
@MainActor @Observable
final class CameraFeed {
    enum State: Hashable {
        case connecting
        case live
        case snapshots
        case unavailable(String)
    }

    private(set) var state: State = .connecting
    private(set) var image: CGImage?
    private let media: CameraMediaClient

    private let retryInterval: Duration

    init(media: CameraMediaClient, retryInterval: Duration = .seconds(2)) {
        self.media = media
        self.retryInterval = retryInterval
    }

    /// Runs until cancelled, returning to live video as soon as it is available again. Stops for good when the
    /// server says that this account or camera will never work.
    func play(_ camera: CameraInfo) async {
        state = .connecting
        image = nil
        while !Task.isCancelled {
            do {
                for try await frame in try await media.liveFrames(camera: camera.id) {
                    guard let decoded = await decodeImage(frame, maxPixels: 1920) else { continue }
                    if Task.isCancelled { return }
                    image = decoded
                    state = .live
                }
            } catch CameraMediaError.unavailable(404) {
                // The camera may still offer stills. If not, that request ends the loop.
            } catch where CameraMediaClient.isPermanent(error) {
                fail(error)
                return
            } catch {}

            for _ in 0..<5 where !Task.isCancelled {
                do {
                    let decoded = await decodeImage(try await media.fetchSnapshot(camera: camera.id), maxPixels: 1920)
                    if Task.isCancelled { return }
                    if let decoded {
                        image = decoded
                        state = .snapshots
                    }
                } catch {
                    guard fail(error), !CameraMediaClient.isPermanent(error) else { return }
                }
                try? await Task.sleep(for: retryInterval)
            }
        }
    }

    /// Returns false when playback was cancelled, which is nothing to show.
    @discardableResult
    private func fail(_ error: any Error) -> Bool {
        if Task.isCancelled || error is CancellationError { return false }
        state = .unavailable(Self.explain(error))
        return true
    }

    private static func explain(_ error: any Error) -> String {
        if case TriageAPIError.unreachable = error {
            return L("Can’t reach your server from this network. You can still respond below once you’re connected.")
        }
        return L("\(error.localizedDescription) You can still respond below.")
    }
}

/// Live view with the response actions directly beneath the picture.
public struct CameraLiveView: View {
    private let incidentID: String
    private let store: IncidentStore
    @ViewState private var camera: CameraInfo
    @ViewState private var feed: CameraFeed
    @ViewState private var confirmingFalseAlarm: Incident?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    public init(incidentID: String, initialCamera: CameraInfo, store: IncidentStore) {
        self.incidentID = incidentID
        self.store = store
        _camera = ViewState(initialValue: initialCamera)
        _feed = ViewState(initialValue: CameraFeed(media: store.media))
    }

    private struct PlaybackID: Hashable {
        let camera: CameraInfo
        let isActive: Bool
    }

    public var body: some View {
        VStack(spacing: 0) {
            topBar
            Spacer(minLength: 0)
            picture
            cameraPicker.padding(.top, 14)
            Spacer(minLength: 0)
            if let incident = store.incidents[incidentID] { response(incident) }
        }
        .foregroundStyle(.white)
        .background(Color.black.ignoresSafeArea())
        .environment(\.colorScheme, .dark)
        .task(id: PlaybackID(camera: camera, isActive: scenePhase == .active)) {
            if scenePhase == .active { await feed.play(camera) }
        }
        .sensoryFeedback(.success, trigger: store.completedActions)
        .falseAlarmConfirmation($confirmingFalseAlarm) { _ in
            Task { await store.perform(.falseAlarm, on: incidentID) }
        }
    }

    private var topBar: some View {
        HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(camera.name).font(.headline)
                feedStatus
            }
            Spacer()
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.body.weight(.semibold))
                    .frame(width: 44, height: 44)
                    .background(.white.opacity(0.14), in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Close"))
        }
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.top, 8)
    }

    @ViewBuilder
    private var feedStatus: some View {
        switch feed.state {
        case .connecting: Text(L("Connecting…")).font(.caption).foregroundStyle(.white.opacity(0.7))
        case .live: ActivityPill(state: .live, label: L("LIVE [camera]"))
        case .snapshots: Text(L("Stills, every 2 seconds")).font(.caption).foregroundStyle(.white.opacity(0.7))
        case .unavailable: Text(L("No picture")).font(.caption).foregroundStyle(.white.opacity(0.7))
        }
    }

    private var picture: some View {
        ZStack {
            Color.white.opacity(0.05)
            if let image = feed.image {
                Image(decorative: image, scale: 1).resizable().scaledToFit()
                    .opacity(isUnavailable ? 0.35 : 1)
            }
            switch feed.state {
            case .connecting: ProgressView().tint(.white)
            case .unavailable(let message):
                VStack(spacing: 10) {
                    Image(systemName: "video.slash").font(.title)
                    Text(message).font(.subheadline).multilineTextAlignment(.center)
                }
                .padding(24)
            case .live, .snapshots: EmptyView()
            }
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("\(camera.name) camera picture"))
    }

    private var isUnavailable: Bool {
        if case .unavailable = feed.state { true } else { false }
    }

    @ViewBuilder
    private var cameraPicker: some View {
        let cameras = store.incidents[incidentID]?.cameras ?? []
        if cameras.count > 1 {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(cameras) { option in
                        let isSelected = option == camera
                        Button { camera = option } label: {
                            Text(option.name).font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 16).frame(minHeight: 44)
                                .foregroundStyle(isSelected ? .black : .white)
                                .background(isSelected ? .white : .white.opacity(0.14), in: .capsule)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                    }
                }
                .padding(.horizontal, TriageTheme.gutter)
            }
            .scrollIndicators(.hidden)
        }
    }

    private func response(_ incident: Incident) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text(incident.title).font(.headline).lineLimit(1)
                Spacer()
                StatusBadge(status: incident.status)
            }
            if let error = store.actionError { Notice(message: error) }
            if incident.isActive {
                let pending = store.pending[incidentID]
                HStack(spacing: 10) {
                    Button { confirmingFalseAlarm = incident } label: {
                        BusyLabel(title: L("False alarm"), symbol: "bell.slash", isBusy: pending == .falseAlarm)
                    }
                    .buttonStyle(SecondaryButtonStyle(minHeight: 52))
                    if incident.status == .new {
                        Button { Task { await store.perform(.acknowledge, on: incidentID) } } label: {
                            BusyLabel(title: L("Acknowledge"), symbol: "checkmark", isBusy: pending == .acknowledge)
                        }
                        .buttonStyle(.triagePrimary)
                    }
                }
                .disabled(pending != nil)
            }
        }
        .padding(TriageTheme.gutter)
    }
}
