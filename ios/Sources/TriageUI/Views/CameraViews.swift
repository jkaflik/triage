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

private struct CameraChoice: Identifiable, Equatable {
    let camera: CameraInfo
    let isIncident: Bool
    var id: String { camera.id }
}

private struct PlaybackID: Hashable {
    let camera: CameraInfo
    let isActive: Bool
}

/// Incident cameras first in incident order, then every other Frigate camera without duplicates.
private func mergeCameras(
    incident: [CameraInfo], available: [CameraInfo], including current: CameraInfo? = nil
) -> [CameraChoice] {
    var seen = Set<String>()
    var result: [CameraChoice] = []
    for camera in incident where seen.insert(camera.id).inserted {
        result.append(CameraChoice(camera: camera, isIncident: true))
    }
    for camera in available where seen.insert(camera.id).inserted {
        result.append(CameraChoice(camera: camera, isIncident: false))
    }
    if let current, seen.insert(current.id).inserted {
        result.append(CameraChoice(camera: current, isIncident: false))
    }
    return result
}

/// Cameras and stills attached to an incident, loaded straight from the Triage server.
struct EvidenceSection: View {
    enum MediaMode: Hashable {
        case snapshot
        case live
    }

    let incident: Incident
    let media: CameraMediaClient
    let open: (CameraInfo) -> Void

    @ViewState private var mode: MediaMode = .snapshot
    @ViewState private var selectedCameraID: String?
    @ViewState private var selectedSnapshotID: String?
    @ViewState private var showingLatestImage = false
    @ViewState private var extraCameras: [CameraInfo] = []
    @ViewState private var feed: CameraFeed
    @Environment(\.scenePhase) private var scenePhase

    init(incident: Incident, media: CameraMediaClient, open: @escaping (CameraInfo) -> Void) {
        self.incident = incident
        self.media = media
        self.open = open
        _feed = ViewState(initialValue: CameraFeed(media: media))
    }

    var body: some View {
        if !cameraChoices.isEmpty || !incident.snapshotEvidence.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(cameraChoices.count > 1 ? L("Cameras") : L("Camera"))
                stage
                Label(L("Loaded directly from your server. Never sent through push notifications."), systemImage: "lock.fill")
                    .font(.caption).foregroundStyle(TriageTheme.textSecondary)
            }
            .task(id: incident.id) {
                showingLatestImage = false
                await loadAvailableCameras()
            }
        }
    }

    private var cameraChoices: [CameraChoice] {
        mergeCameras(incident: incident.cameras, available: extraCameras)
    }

    private var selectedCamera: CameraInfo? {
        let choices = cameraChoices
        if let selectedCameraID, let match = choices.first(where: { $0.camera.id == selectedCameraID }) {
            return match.camera
        }
        return choices.first?.camera
    }

    private var eventSnapshots: [EvidenceRef] {
        incident.snapshotEvidence.filter(Self.isEventSnapshot)
    }

    private var cameraStills: [EvidenceRef] {
        incident.snapshotEvidence.filter { !Self.isEventSnapshot($0) }
    }

    /// Correlated event snapshots win; camera snapshots are the fallback when no event frame exists.
    private var snapshotOptions: [EvidenceRef] {
        eventSnapshots.isEmpty ? cameraStills : eventSnapshots
    }

    private var selectedStill: EvidenceRef? {
        let options = snapshotOptions
        if let selectedSnapshotID, let match = options.first(where: { $0.id == selectedSnapshotID }) {
            return match
        }
        return options.first
    }

    private var displayedMode: MediaMode {
        cameraChoices.isEmpty ? .snapshot : mode
    }

    /// Only shown after the person explicitly asks for the current picture instead of a missing event frame.
    private var isShowingLatestImage: Bool {
        showingLatestImage && displayedMode == .snapshot && selectedCamera != nil
    }

    private var isFeedUnavailable: Bool {
        if case .unavailable = feed.state { true } else { false }
    }

    private var captionTitle: String {
        if displayedMode == .live { return selectedCamera?.name ?? L("Camera") }
        if isShowingLatestImage { return L("Latest camera image") }
        if let selectedStill {
            return selectedStill.label.isEmpty ? L("Snapshot") : selectedStill.label
        }
        return selectedCamera?.name ?? L("Snapshot")
    }

    private static func isEventSnapshot(_ ref: EvidenceRef) -> Bool {
        guard let target = CameraMediaClient.proxyPath(ref.localPath) else { return false }
        if case .eventSnapshot = target { return true }
        return false
    }

    private static func stillLabel(_ still: EvidenceRef) -> String {
        still.label.isEmpty ? L("Snapshot") : still.label
    }

    @MainActor
    private func loadAvailableCameras() async {
        guard let listed = try? await media.fetchCameras() else { return }
        guard !Task.isCancelled else { return }
        extraCameras = listed
    }

    // MARK: Media card

    private var stage: some View {
        VStack(spacing: 0) {
            mediaStage
                .overlay(alignment: .top) { topControls }
                .overlay(alignment: .bottom) { captionOverlay }
            if displayedMode == .live {
                if cameraChoices.count > 1 { cameraPicker }
            } else if snapshotOptions.count > 1 {
                snapshotPicker
            }
        }
        .background(Color.black)
        .clipShape(.rect(cornerRadius: TriageTheme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: TriageTheme.cardRadius, style: .continuous)
                .strokeBorder(TriageTheme.border, lineWidth: 1)
        )
        .environment(\.colorScheme, .dark)
    }

    @ViewBuilder
    private var mediaStage: some View {
        if displayedMode == .live, let camera = selectedCamera {
            liveStage(camera)
        } else if isShowingLatestImage, let camera = selectedCamera {
            SnapshotStage(key: "latest:\(camera.id)") { try await media.fetchSnapshot(camera: camera.id) }
        } else if let still = selectedStill {
            let canShowLatest = Self.isEventSnapshot(still) && selectedCamera != nil
            SnapshotStage(
                key: still.localPath,
                load: { try await media.fetchEvidence(still) },
                fallbackTitle: canShowLatest ? L("Latest camera image") : nil,
                onFallback: canShowLatest ? {
                    withAnimation(.snappy(duration: 0.2)) { showingLatestImage = true }
                } : nil
            )
        } else if let camera = selectedCamera {
            SnapshotStage(key: "camera:\(camera.id)") { try await media.fetchSnapshot(camera: camera.id) }
        } else {
            Color.black.aspectRatio(16 / 9, contentMode: .fit)
        }
    }

    private func liveStage(_ camera: CameraInfo) -> some View {
        ZStack {
            Color.black
            if let image = feed.image {
                Image(decorative: image, scale: 1).resizable().scaledToFill()
                    .opacity(isFeedUnavailable ? 0.35 : 1)
            }
            switch feed.state {
            case .connecting:
                ProgressView().tint(.white)
            case .unavailable(let message):
                VStack(spacing: 8) {
                    Image(systemName: "video.slash").font(.title2)
                    Text(message).font(.footnote).multilineTextAlignment(.center).lineLimit(4)
                }
                .foregroundStyle(.white.opacity(0.8))
                .padding(.horizontal, 24)
            case .live, .snapshots:
                EmptyView()
            }
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .clipped()
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("\(camera.name) camera picture"))
        .task(id: PlaybackID(camera: camera, isActive: scenePhase == .active && displayedMode == .live)) {
            if scenePhase == .active, displayedMode == .live { await feed.play(camera) }
        }
    }

    private var topControls: some View {
        HStack(spacing: 8) {
            modePicker
            Spacer(minLength: 8)
            if let camera = selectedCamera {
                Button { open(camera) } label: {
                    Label(L("Watch Live"), systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 38)
                        .foregroundStyle(.white)
                        .background(.black.opacity(0.55), in: .capsule)
                        .overlay(Capsule().strokeBorder(.white.opacity(0.16), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("Watch \(camera.name) live"))
            }
        }
        .padding(12)
    }

    private var modePicker: some View {
        HStack(spacing: 2) {
            modeButton(L("Snapshot [toggle]"), mode: .snapshot)
            modeButton(L("Live [toggle]"), mode: .live)
        }
        .padding(3)
        .background(.black.opacity(0.55), in: .capsule)
        .overlay(Capsule().strokeBorder(.white.opacity(0.16), lineWidth: 1))
    }

    private func modeButton(_ title: String, mode target: MediaMode) -> some View {
        let isSelected = displayedMode == target
        let isEnabled = target == .snapshot || !cameraChoices.isEmpty
        return Button {
            withAnimation(.snappy(duration: 0.2)) {
                mode = target
                showingLatestImage = false
            }
        } label: {
            Text(title)
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 12)
                .frame(minHeight: 32)
                .foregroundStyle(isSelected ? Color.black : Color.white.opacity(0.85))
                .background(isSelected ? Color.white : Color.clear, in: .capsule)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : 0.4)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var captionOverlay: some View {
        HStack(alignment: .bottom, spacing: 8) {
            Text(captionTitle)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
            Spacer(minLength: 8)
            captionStatus
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(LinearGradient(colors: [.clear, .black.opacity(0.7)], startPoint: .top, endPoint: .bottom))
    }

    @ViewBuilder
    private var captionStatus: some View {
        if isShowingLatestImage {
            Text(selectedCamera?.name ?? L("Camera"))
                .font(.caption)
                .foregroundStyle(.white.opacity(0.7))
        } else if displayedMode == .live {
            switch feed.state {
            case .connecting:
                Text(L("Connecting…")).font(.caption).foregroundStyle(.white.opacity(0.7))
            case .live:
                ActivityPill(state: .live, label: L("LIVE [camera]"))
            case .snapshots:
                Text(L("Stills, every 2 seconds")).font(.caption).foregroundStyle(.white.opacity(0.7))
            case .unavailable:
                Text(L("No picture")).font(.caption).foregroundStyle(.white.opacity(0.7))
            }
        }
    }

    private var cameraPicker: some View {
        CameraPickerStrip(choices: cameraChoices, selectedID: selectedCamera?.id, horizontalPadding: 12) { camera in
            selectedCameraID = camera.id
            showingLatestImage = false
        }
        .padding(.vertical, 10)
    }

    private var snapshotPicker: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(snapshotOptions) { still in
                    let isSelected = selectedStill?.id == still.id
                    Button {
                        selectedSnapshotID = still.id
                        showingLatestImage = false
                    } label: {
                        Text(Self.stillLabel(still))
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 40)
                            .foregroundStyle(isSelected ? Color.black : Color.white)
                            .background(isSelected ? Color.white : Color.white.opacity(0.14), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 12)
        }
        .scrollIndicators(.hidden)
        .padding(.vertical, 10)
    }
}

private struct SnapshotStage: View {
    let key: String
    let load: @Sendable () async throws -> Data
    var fallbackTitle: String? = nil
    var onFallback: (() -> Void)? = nil
    @ViewState private var image: CGImage?
    @ViewState private var didFail = false

    var body: some View {
        ZStack {
            Color.black
            if let image {
                Image(decorative: image, scale: 1).resizable().scaledToFill()
            } else if didFail {
                VStack(spacing: 10) {
                    Image(systemName: "video.slash").font(.title2)
                    Text(L("Can’t load a preview from here")).font(.footnote).multilineTextAlignment(.center)
                    if let fallbackTitle, let onFallback {
                        Button(action: onFallback) {
                            Label(fallbackTitle, systemImage: "camera.fill")
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .padding(.horizontal, 14)
                                .frame(minHeight: 38)
                                .foregroundStyle(Color.black)
                                .background(Color.white, in: .capsule)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(fallbackTitle)
                    }
                }
                .foregroundStyle(.white.opacity(0.75))
                .padding(.horizontal, 24)
            } else {
                ProgressView().tint(.white)
            }
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .clipped()
        .task(id: key) {
            image = nil
            didFail = false
            let loaded: CGImage?
            do { loaded = await decodeImage(try await load(), maxPixels: 1400) } catch { loaded = nil }
            guard !Task.isCancelled else { return }
            image = loaded
            didFail = loaded == nil
        }
    }
}

private struct CameraPickerStrip: View {
    let choices: [CameraChoice]
    let selectedID: String?
    var horizontalPadding: CGFloat = 12
    let select: (CameraInfo) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(choices) { choice in
                    let isSelected = choice.camera.id == selectedID
                    Button { select(choice.camera) } label: {
                        HStack(spacing: 6) {
                            if choice.isIncident {
                                Circle()
                                    .fill(isSelected ? TriageTheme.accent : TriageTheme.accentText)
                                    .frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                            }
                            Text(choice.camera.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 40)
                        .foregroundStyle(isSelected ? Color.black : Color.white)
                        .background(isSelected ? Color.white : Color.white.opacity(0.14), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(choice.isIncident ? L("\(choice.camera.name), incident camera") : choice.camera.name)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, horizontalPadding)
        }
        .scrollIndicators(.hidden)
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
    @ViewState private var extraCameras: [CameraInfo] = []
    @ViewState private var confirmingFalseAlarm: Incident?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    public init(incidentID: String, initialCamera: CameraInfo, store: IncidentStore) {
        self.incidentID = incidentID
        self.store = store
        _camera = ViewState(initialValue: initialCamera)
        _feed = ViewState(initialValue: CameraFeed(media: store.media))
    }

    public var body: some View {
        VStack(spacing: 0) {
            topBar
            Spacer(minLength: 0)
            picture
            cameraPicker
            Spacer(minLength: 0)
            if let incident = store.incidents[incidentID] { response(incident) }
        }
        .foregroundStyle(.white)
        .background(Color.black.ignoresSafeArea())
        .environment(\.colorScheme, .dark)
        .task(id: PlaybackID(camera: camera, isActive: scenePhase == .active)) {
            if scenePhase == .active { await feed.play(camera) }
        }
        .task { await loadAvailableCameras() }
        .sensoryFeedback(.success, trigger: store.completedActions)
        .falseAlarmConfirmation($confirmingFalseAlarm) { _ in
            Task { await store.perform(.falseAlarm, on: incidentID) }
        }
    }

    private var availableCameras: [CameraChoice] {
        mergeCameras(
            incident: store.incidents[incidentID]?.cameras ?? [], available: extraCameras, including: camera
        )
    }

    @MainActor
    private func loadAvailableCameras() async {
        guard let listed = try? await store.media.fetchCameras() else { return }
        guard !Task.isCancelled else { return }
        extraCameras = listed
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
        let choices = availableCameras
        if choices.count > 1 {
            CameraPickerStrip(choices: choices, selectedID: camera.id, horizontalPadding: TriageTheme.gutter) { camera = $0 }
                .padding(.top, 14)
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
