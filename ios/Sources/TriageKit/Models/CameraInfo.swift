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
    /// Read from `camera` / `cameras` attributes and from evidence of kind `camera_live`.
    public var cameras: [CameraInfo] {
        var seen = Set<String>()
        var result: [CameraInfo] = []
        func add(_ rawID: String, name: String? = nil) {
            let id = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
            guard CameraMediaClient.isValidCameraID(id), seen.insert(id).inserted else { return }
            result.append(CameraInfo(id: id, name: name))
        }
        if let camera = attributes["camera"] { add(camera) }
        for camera in (attributes["cameras"] ?? "").split(separator: ",") { add(String(camera)) }
        for ref in evidenceRefs where ref.kind == "camera_live" {
            add(ref.id)
        }
        return result
    }

    /// Still images attached to the incident and served by the local camera proxy.
    ///
    /// Leaves out the current picture of a camera in ``cameras``, which is shown for the camera itself.
    public var snapshotEvidence: [EvidenceRef] {
        let shown = Set(cameras.map { "/sources/frigate/cameras/\($0.id)/snapshot.jpg" })
        return evidenceRefs.filter {
            $0.kind == "camera_snapshot" && !shown.contains($0.localPath)
                && CameraMediaClient.proxyPath($0.localPath)?.resource == .snapshot
        }
    }
}
