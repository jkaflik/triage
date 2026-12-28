import Foundation

public enum CameraMediaError: Error, Equatable, LocalizedError, Sendable {
    case invalidCamera
    /// The reference points outside the server's local media proxy.
    case notLocal
    case unavailable(status: Int)
    case notAnImage
    case tooLarge

    public var errorDescription: String? {
        switch self {
        case .invalidCamera, .notLocal: L("This camera reference isn’t valid.")
        case .unavailable(404): L("This camera isn’t available on the server.")
        case .unavailable(403): L("Your account isn’t allowed to view this camera.")
        case .unavailable, .notAnImage: L("The camera isn’t responding.")
        case .tooLarge: L("The camera’s picture is too large to show.")
        }
    }
}

/// Fetches camera media from the Triage server's authenticated proxy, and from nowhere else.
///
/// Every URL is built from the configured server address and nothing is cached on disk. Redirects are refused,
/// even to the same server, because they could lead out of the camera paths.
public struct CameraMediaClient: Sendable {
    /// What the proxy serves for each camera.
    public enum Resource: String, CaseIterable, Sendable {
        case snapshot = "snapshot.jpg"
        case stream
        case info
    }

    /// Generous for a camera still, small enough that a broken camera cannot exhaust memory.
    public static let maximumSnapshotSize = 10 * 1024 * 1024
    private static let maximumCamerasResponseSize = 512 * 1024

    /// What an authenticated local media proxy path points at.
    public enum ProxyTarget: Equatable, Sendable {
        case camera(id: String, resource: Resource)
        case eventSnapshot(eventID: String)
    }

    private let api: TriageAPIClient

    public init(api: TriageAPIClient) { self.api = api }

    /// Mirrors the server's allowlist: 1 to 64 characters from `[A-Za-z0-9_-]`.
    public static func isValidCameraID(_ id: String) -> Bool {
        (1...64).contains(id.utf8.count) && id.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                 UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "-"), UInt8(ascii: "_"): true
            default: false
            }
        }
    }

    /// Mirrors the server's event allowlist: 1 to 128 ASCII characters from `[A-Za-z0-9._-]`.
    ///
    /// A lone `.` and any `..` are refused so an event ID can never climb out of its path segment.
    public static func isValidEventID(_ id: String) -> Bool {
        guard (1...128).contains(id.utf8.count), id != ".", !id.contains("..") else { return false }
        return id.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                 UInt8(ascii: "0")...UInt8(ascii: "9"),
                 UInt8(ascii: "."), UInt8(ascii: "-"), UInt8(ascii: "_"): true
            default: false
            }
        }
    }

    /// Parses `/sources/frigate/cameras/<id>/<resource>` and
    /// `/sources/frigate/events/<event_id>/snapshot.jpg`, and refuses everything else.
    public static func proxyPath(_ path: String) -> ProxyTarget? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 6, parts[0].isEmpty, parts[1] == "sources", parts[2] == "frigate" else { return nil }
        if parts[3] == "cameras", isValidCameraID(parts[4]), let resource = Resource(rawValue: parts[5]) {
            return .camera(id: parts[4], resource: resource)
        }
        if parts[3] == "events", isValidEventID(parts[4]), parts[5] == "snapshot.jpg" {
            return .eventSnapshot(eventID: parts[4])
        }
        return nil
    }

    /// True when asking again cannot help: the sign-in, the permission, or the camera itself is missing.
    public static func isPermanent(_ error: any Error) -> Bool {
        switch error {
        case TriageAPIError.unauthenticated, CameraMediaError.invalidCamera, CameraMediaError.notLocal: true
        case CameraMediaError.unavailable(let status): [400, 401, 403, 404].contains(status)
        default: false
        }
    }

    public func url(camera: String, resource: Resource) throws -> URL {
        guard Self.isValidCameraID(camera) else { throw CameraMediaError.invalidCamera }
        return api.server.url(path: ["sources", "frigate", "cameras", camera, resource.rawValue])
    }

    /// Resolves `EvidenceRef.localPath`, which must be one of the media proxy's own paths.
    public func evidenceURL(_ ref: EvidenceRef) throws -> URL {
        guard let target = Self.proxyPath(ref.localPath) else { throw CameraMediaError.notLocal }
        switch target {
        case .camera(let camera, let resource):
            return try url(camera: camera, resource: resource)
        case .eventSnapshot(let eventID):
            return api.server.url(path: ["sources", "frigate", "events", eventID, "snapshot.jpg"])
        }
    }

    /// Lists every camera exposed by the Frigate source, in server order without duplicates.
    ///
    /// Invalid IDs from a misconfigured server are dropped before reaching the UI.
    public func fetchCameras() async throws -> [CameraInfo] {
        let url = api.server.url(path: ["sources", "frigate", "cameras"])
        let data: Data, response: HTTPURLResponse
        do {
            (data, response) = try await api.rawData(
                url, accept: "application/json", maximumBytes: Self.maximumCamerasResponseSize, redirects: .refuse
            )
        } catch is ResponseTooLargeError {
            throw TriageAPIError.invalidResponse("cameras list too large")
        }
        guard response.statusCode == 200 else { throw CameraMediaError.unavailable(status: response.statusCode) }
        let body: CamerasBody
        do { body = try JSONDecoder().decode(CamerasBody.self, from: data) } catch {
            throw TriageAPIError.invalidResponse(String(describing: error))
        }
        var seen = Set<String>()
        return body.cameras.compactMap { id in
            guard Self.isValidCameraID(id), seen.insert(id).inserted else { return nil }
            return CameraInfo(id: id)
        }
    }

    private struct CamerasBody: Decodable, Sendable {
        let cameras: [String]
    }

    public func fetchSnapshot(camera: String) async throws -> Data {
        try await fetchImage(url(camera: camera, resource: .snapshot))
    }

    public func fetchEvidence(_ ref: EvidenceRef) async throws -> Data {
        try await fetchImage(evidenceURL(ref))
    }

    private func fetchImage(_ url: URL) async throws -> Data {
        let data: Data, response: HTTPURLResponse
        do {
            (data, response) = try await api.rawData(
                url, accept: "image/*", maximumBytes: Self.maximumSnapshotSize, redirects: .refuse
            )
        } catch is ResponseTooLargeError { throw CameraMediaError.tooLarge }
        guard response.statusCode == 200 else { throw CameraMediaError.unavailable(status: response.statusCode) }
        guard response.mimeType?.hasPrefix("image/") == true else { throw CameraMediaError.notAnImage }
        return data
    }

    /// Live JPEG frames. Slow consumers skip to the newest frame instead of falling behind real time.
    ///
    /// Throws `notAnImage` when the server answers with a single picture instead of a stream; poll
    /// ``fetchSnapshot(camera:)`` then.
    public func liveFrames(camera: String) async throws -> AsyncThrowingStream<Data, any Error> {
        let stream = try await api.openStream(
            url(camera: camera, resource: .stream), accept: "multipart/x-mixed-replace", idleTimeout: 8, redirects: .refuse
        )
        guard stream.response.statusCode == 200 else {
            throw CameraMediaError.unavailable(status: stream.response.statusCode)
        }
        guard stream.response.mimeType?.hasPrefix("multipart/") == true else { throw CameraMediaError.notAnImage }
        return AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                var assembler = MJPEGFrameAssembler()
                do {
                    for try await chunk in stream.body {
                        if let frame = assembler.add(chunk) { continuation.yield(frame) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Collects the parts of a `multipart/x-mixed-replace` stream into complete JPEG images.
///
/// A part with a declared length is emitted as soon as it is complete. Otherwise the JPEG end marker at the
/// end of a chunk completes it, or the start of the next part at the latest.
struct MJPEGFrameAssembler: Sendable {
    /// Larger than any real frame, so a broken stream cannot exhaust memory.
    static let maximumFrameSize = 12 * 1024 * 1024

    private var buffer = Data()
    private var expectedLength: Int?

    mutating func add(_ chunk: HTTPStream.Chunk) -> Data? {
        switch chunk {
        case .partStart(let length):
            defer { expectedLength = length }
            return takeFrame()
        case .data(let data):
            guard buffer.count + data.count <= Self.maximumFrameSize else {
                buffer = Data()
                return nil
            }
            buffer.append(data)
            let isComplete = expectedLength.map { buffer.count >= $0 } ?? buffer.suffix(2).elementsEqual([0xFF, 0xD9])
            return isComplete ? takeFrame() : nil
        }
    }

    private mutating func takeFrame() -> Data? {
        defer { buffer = Data() }
        return buffer.starts(with: [0xFF, 0xD8]) ? buffer : nil
    }
}
