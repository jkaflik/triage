import CoreGraphics
import SwiftUI
import TriageKit

/// Small pictures for the scrubber and the overview, each fetched only when it is about to be seen.
///
/// Everything that shows thumbnails shares one queue, so that the main picture is never starved.
@MainActor @Observable
final class SnapshotThumbnails {
    private(set) var images: [String: CGImage] = [:]
    private(set) var failed: Set<String> = []
    /// Waiting to be fetched. The last one asked for goes first, as it is what is on screen now.
    @ObservationIgnored private var queue: [EvidenceRef] = []
    @ObservationIgnored private var loading: Set<String> = []
    /// IDs with a picture, the least recently wanted first.
    @ObservationIgnored private var recency: [String] = []
    @ObservationIgnored private var pinned: Set<String> = []
    private let fetch: @Sendable (EvidenceRef) async -> CGImage?

    static let maximumConcurrent = 3
    /// About 30 MB of pictures.
    static let maximumImages = 100

    init(fetch: @escaping @Sendable (EvidenceRef) async -> CGImage?) { self.fetch = fetch }

    convenience init(media: CameraMediaClient) {
        self.init { ref in
            guard let data = try? await media.fetchEvidence(ref) else { return nil }
            return await decodeImage(data, maxPixels: 360)
        }
    }

    func request(_ refs: [EvidenceRef]) {
        for ref in refs.reversed() {
            if images[ref.id] != nil {
                recency.removeAll { $0 == ref.id }
                recency.append(ref.id)
            } else if !failed.contains(ref.id), !loading.contains(ref.id) {
                queue.removeAll { $0.id == ref.id }
                queue.append(ref)
            }
        }
        pump()
    }

    /// Requests pictures that stay on screen, the most important first, and keeps them however many others follow.
    func pin(_ refs: [EvidenceRef]) {
        let wanted = Set(refs.map(\.id)), passed = pinned.subtracting(wanted)
        pinned = wanted
        queue.removeAll { passed.contains($0.id) }
        request(refs)
    }

    /// Drops a request that has not started, for a picture that has scrolled away.
    func forget(_ ref: EvidenceRef) {
        if !pinned.contains(ref.id) { queue.removeAll { $0.id == ref.id } }
    }

    private func pump() {
        while loading.count < Self.maximumConcurrent, let ref = queue.popLast() {
            loading.insert(ref.id)
            Task { [weak self, fetch] in
                let image = await fetch(ref)
                self?.finish(ref.id, image)
            }
        }
    }

    private func finish(_ id: String, _ image: CGImage?) {
        loading.remove(id)
        if let image {
            images[id] = image
            recency.append(id)
            while images.count > Self.maximumImages, let oldest = recency.firstIndex(where: { !pinned.contains($0) }) {
                images[recency.remove(at: oldest)] = nil
            }
        } else {
            failed.insert(id)
        }
        pump()
    }
}

/// The snapshots of an incident with what is shown about them, worked out once instead of on every step.
struct SnapshotCatalog {
    let refs: [EvidenceRef]
    let isOneDay: Bool
    /// Cameras with snapshots and how many each has, by first appearance.
    let cameras: [(camera: CameraInfo, count: Int)]
    private let details: [String: (camera: CameraInfo?, time: Date?)]

    init(_ refs: [EvidenceRef]) {
        self.refs = refs
        let details = Dictionary(refs.map { ($0.id, (camera: $0.snapshotCamera, time: $0.eventStartedAt)) }) { first, _ in first }
        self.details = details
        let times = details.values.compactMap(\.time)
        isOneDay = times.allSatisfy { Calendar.current.isDate($0, inSameDayAs: times[0]) }
        cameras = refs.compactMap { details[$0.id]?.camera }.reduce(into: []) { result, camera in
            if let known = result.firstIndex(where: { $0.camera.id == camera.id }) { result[known].count += 1 }
            else { result.append((camera, 1)) }
        }
    }

    func camera(of ref: EvidenceRef) -> CameraInfo? { details[ref.id]?.camera }
    func time(of ref: EvidenceRef) -> Date? { details[ref.id]?.time }

    /// Keeps the catalog of the evidence it was last asked about.
    @MainActor final class Cache {
        private var known: (evidence: [EvidenceRef], catalog: SnapshotCatalog)?

        func catalog(for evidence: [EvidenceRef], order: () -> [EvidenceRef]) -> SnapshotCatalog {
            if let known, known.evidence == evidence { return known.catalog }
            let catalog = SnapshotCatalog(order())
            known = (evidence, catalog)
            return catalog
        }
    }
}

/// Where snapshots sit on a scrubber that always fits its width, however many there are.
struct ScrubberLayout: Equatable {
    let count: Int
    let width: CGFloat

    /// Narrow enough to show many, wide enough to recognise a scene.
    static let minimumSlice: CGFloat = 24

    /// The snapshots drawn as background slices, evenly spread from the first to the last.
    var slices: [Int] {
        guard count > 0, width > 0 else { return [] }
        let fitting = min(count, max(1, Int(width / Self.minimumSlice)))
        guard fitting > 1 else { return [0] }
        return (0..<fitting).map { Int((Double($0) * Double(count - 1) / Double(fitting - 1)).rounded()) }
    }

    func index(at x: CGFloat) -> Int? {
        guard count > 0, width > 0 else { return nil }
        return min(count - 1, max(0, Int(x / width * CGFloat(count))))
    }

    /// Centre of the marker for a snapshot, kept inside the edges.
    func center(of index: Int, markerWidth: CGFloat) -> CGFloat {
        guard count > 0 else { return 0 }
        let center = (CGFloat(index) + 0.5) / CGFloat(count) * width
        return min(max(center, markerWidth / 2), max(width - markerWidth / 2, markerWidth / 2))
    }
}

/// Every snapshot of an incident on one line. Drag or tap to move through time; nothing scrolls sideways.
struct SnapshotScrubber: View {
    let snapshots: [EvidenceRef]
    let selectedID: String?
    let thumbnails: SnapshotThumbnails
    /// Spoken for the selected snapshot.
    let description: String
    let select: (EvidenceRef) -> Void

    private static let height: CGFloat = 46
    private static let markerWidth: CGFloat = 66
    @ViewState private var isScrubbing = false

    private var selectedIndex: Int? { snapshots.firstIndex { $0.id == selectedID } }

    var body: some View {
        GeometryReader { proxy in
            let layout = ScrubberLayout(count: snapshots.count, width: proxy.size.width)
            let slices = layout.slices
            ZStack(alignment: .leading) {
                HStack(spacing: 1) {
                    ForEach(slices, id: \.self) { index in
                        SnapshotThumbnail(ref: snapshots[index], thumbnails: thumbnails)
                    }
                }
                .frame(height: Self.height - 8)
                .clipShape(.rect(cornerRadius: 7, style: .continuous))
                .opacity(0.6)
                if let selectedIndex {
                    SnapshotThumbnail(ref: snapshots[selectedIndex], thumbnails: thumbnails)
                        .frame(width: Self.markerWidth, height: Self.height)
                        .clipShape(.rect(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.white, lineWidth: 2))
                        .shadow(color: .black.opacity(0.5), radius: 4)
                        .position(x: layout.center(of: selectedIndex, markerWidth: Self.markerWidth), y: Self.height / 2)
                }
            }
            .frame(height: Self.height)
            .contentShape(.rect)
            .onTapGesture { location in move(to: location.x, in: layout) }
            // Alongside the page's own scrolling, which takes the vertical drags.
            .simultaneousGesture(
                DragGesture(minimumDistance: 8)
                    .onChanged { drag in
                        guard isScrubbing || abs(drag.translation.width) > abs(drag.translation.height) else { return }
                        isScrubbing = true
                        move(to: drag.location.x, in: layout)
                    }
                    .onEnded { _ in isScrubbing = false }
            )
            .task(id: [selectedID ?? ""] + slices.map { snapshots[$0].id }) {
                thumbnails.pin((selectedIndex.map { [snapshots[$0]] } ?? []) + slices.filter { $0 != selectedIndex }.map { snapshots[$0] })
            }
        }
        .frame(height: Self.height)
        .sensoryFeedback(.selection, trigger: selectedID)
        .accessibilityElement()
        .accessibilityLabel(L("Snapshots"))
        .accessibilityValue(description)
        .accessibilityAdjustableAction { direction in
            guard let selectedIndex else { return }
            let target = direction == .increment ? selectedIndex + 1 : selectedIndex - 1
            if snapshots.indices.contains(target) { select(snapshots[target]) }
        }
    }

    private func move(to x: CGFloat, in layout: ScrubberLayout) {
        guard let index = layout.index(at: x), snapshots.indices.contains(index), snapshots[index].id != selectedID else { return }
        select(snapshots[index])
    }
}

private struct SnapshotThumbnail: View {
    let ref: EvidenceRef
    let thumbnails: SnapshotThumbnails

    var body: some View {
        Color(white: 0.14)
            .overlay {
                if let image = thumbnails.images[ref.id] {
                    Image(decorative: image, scale: 1).resizable().scaledToFill()
                } else if thumbnails.failed.contains(ref.id) {
                    Image(systemName: "video.slash").font(.caption2).foregroundStyle(.white.opacity(0.5))
                }
            }
            .clipped()
    }
}

/// All snapshots at a readable size, for finding one by what it shows.
struct SnapshotGrid: View {
    let snapshots: [EvidenceRef]
    let selectedID: String?
    let thumbnails: SnapshotThumbnails
    let caption: (EvidenceRef) -> (title: String, time: String?)
    let select: (EvidenceRef) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollViewReader { scroller in
                ScrollView {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 16) {
                        ForEach(snapshots) { ref in cell(ref) }
                    }
                    .padding(TriageTheme.gutter)
                }
                .onAppear { if let selectedID { scroller.scrollTo(selectedID, anchor: .center) } }
            }
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Snapshots"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Close")) { dismiss() } }
            }
        }
    }

    private func cell(_ ref: EvidenceRef) -> some View {
        let isSelected = ref.id == selectedID
        let text = caption(ref)
        return Button {
            select(ref)
            dismiss()
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                SnapshotThumbnail(ref: ref, thumbnails: thumbnails)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .clipShape(.rect(cornerRadius: 10, style: .continuous))
                    .overlay {
                        if isSelected {
                            RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(TriageTheme.accentText, lineWidth: 3)
                        }
                    }
                VStack(alignment: .leading, spacing: 1) {
                    Text(text.title).font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.text)
                    if let time = text.time { Text(time).font(.caption).foregroundStyle(TriageTheme.textSecondary) }
                }
                .lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .id(ref.id)
        .onAppear { thumbnails.request([ref]) }
        .onDisappear { thumbnails.forget(ref) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }
}
