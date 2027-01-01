import Foundation

/// A camera reachable through the Triage server's local, authenticated media proxy.
public struct CameraInfo: Codable, Hashable, Sendable, Identifiable {
    /// Source camera identifier, for example `front-entrance`.
    public var id: String
    public var name: String

    public init(id: String, name: String? = nil) {
        self.id = id
        self.name = name ?? Self.displayName(for: id)
    }

    /// `front-entrance` becomes `Front entrance`.
    public static func displayName(for id: String) -> String {
        let words = id.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ")
        guard let first = words.first else { return id }
        return first.uppercased() + words.dropFirst()
    }
}

extension Incident {
    /// Cameras involved in this incident, in order of first appearance, without duplicates.
    ///
    /// Read from `cameras` / `camera` attributes and from evidence of kind `camera_live`.
    public var cameras: [CameraInfo] {
        var seen = Set<String>()
        var result: [CameraInfo] = []
        func add(_ rawID: String) {
            let id = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
            guard CameraMediaClient.isValidCameraID(id), seen.insert(id).inserted else { return }
            result.append(CameraInfo(id: id))
        }
        for camera in (attributes["cameras"] ?? "").split(separator: ",") { add(String(camera)) }
        if let camera = attributes["camera"] { add(camera) }
        for ref in evidenceRefs where ref.kind == "camera_live" {
            add(ref.id)
        }
        return result
    }

    /// Still images attached to the incident and served by the local camera proxy.
    ///
    /// Event snapshots are always kept. Camera stills are left out when the camera tile in
    /// ``cameras`` already shows that camera's current picture.
    public var snapshotEvidence: [EvidenceRef] {
        let shown = Set(cameras.map { "/sources/frigate/cameras/\($0.id)/snapshot.jpg" })
        return evidenceRefs.filter { ref in
            guard ref.kind == "camera_snapshot", let target = CameraMediaClient.proxyPath(ref.localPath) else {
                return false
            }
            switch target {
            case .eventSnapshot:
                return true
            case .camera(let id, let resource):
                return resource == .snapshot && !shown.contains("/sources/frigate/cameras/\(id)/snapshot.jpg")
            }
        }
    }

    /// ``snapshotEvidence``, oldest first when every one has a time, otherwise in incident order. They are attached
    /// once Frigate has saved them, which is not the order things happened in.
    public var snapshotsInOrder: [EvidenceRef] {
        let snapshots = snapshotEvidence
        let times = snapshots.compactMap(\.eventStartedAt)
        guard times.count == snapshots.count else { return snapshots }
        return zip(snapshots, times).enumerated()
            .sorted { ($0.element.1, $0.offset) < ($1.element.1, $1.offset) }
            .map(\.element.0)
    }
}

extension EvidenceRef {
    /// When the Frigate event behind this snapshot began. Its ID starts with that: `1767200001.123456-abc12`.
    public var eventStartedAt: Date? {
        guard case .eventSnapshot(let id) = CameraMediaClient.proxyPath(localPath),
              let match = id.prefixMatch(of: /(\d{10}(?:\.\d{1,9})?)-/), let seconds = Double(match.1)
        else { return nil }
        return Date(timeIntervalSince1970: seconds)
    }

    /// The camera in the server's own label, `Camera driveway snapshot`, or in the path of a camera still.
    public var snapshotCamera: CameraInfo? {
        if case .camera(let id, _) = CameraMediaClient.proxyPath(localPath) { return CameraInfo(id: id) }
        guard let match = label.wholeMatch(of: /Camera (\S+) snapshot/) else { return nil }
        let id = String(match.1)
        return CameraMediaClient.isValidCameraID(id) ? CameraInfo(id: id) : nil
    }
}
