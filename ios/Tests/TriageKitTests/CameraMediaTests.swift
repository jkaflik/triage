import Foundation
import Testing
@testable import TriageKit

@Suite struct CameraMediaTests {
    private func client(_ transport: MockTransport = MockTransport([])) throws -> CameraMediaClient {
        CameraMediaClient(api: try makeClient(transport))
    }

    @Test func buildsProxyURLs() throws {
        let media = try client()
        let base = "https://triage.example.com/sources/frigate/cameras/front-entrance"
        #expect(try media.url(camera: "front-entrance", resource: .snapshot).absoluteString == "\(base)/snapshot.jpg")
        #expect(try media.url(camera: "front-entrance", resource: .stream).absoluteString == "\(base)/stream")
        #expect(try media.url(camera: "front-entrance", resource: .info).absoluteString == "\(base)/info")
        #expect(CameraMediaClient.isValidCameraID("Front_gate-1") && CameraMediaClient.isValidCameraID(String(repeating: "a", count: 64)))
    }

    @Test(arguments: [
        "", "..", "a/b", "a\\b", "a?b", "a#b", "%2e%2e", "a\nb", "front door", " a", "a.b", "wejście", "\u{FF41}", String(repeating: "a", count: 65),
    ])
    func rejectsUnsafeCameraIDs(id: String) throws {
        #expect(throws: CameraMediaError.invalidCamera) { try client().url(camera: id, resource: .snapshot) }
    }

    @Test func validatesEventIDs() {
        #expect(CameraMediaClient.isValidEventID("1798417759.920268-vel5tb"))
        #expect(CameraMediaClient.isValidEventID("a"))
        #expect(CameraMediaClient.isValidEventID(".hidden"))
        #expect(CameraMediaClient.isValidEventID("event_1.2-3"))
        #expect(CameraMediaClient.isValidEventID("a.b."))
        #expect(CameraMediaClient.isValidEventID(String(repeating: "a", count: 128)))
        for id in [
            "", ".", "..", "a..b", "...", "a/b", "a\\b", "a?b", "a#b", "%2e%2e", "a\nb", "front door", " a",
            "wejście", "\u{FF41}", String(repeating: "a", count: 129),
        ] {
            #expect(!CameraMediaClient.isValidEventID(id), "\(id)")
        }
    }

    @Test func evidenceStaysOnTheServer() throws {
        let media = try client()
        func url(_ path: String) throws -> String { try media.evidenceURL(EvidenceRef(kind: "camera_snapshot", id: "1", label: "", localPath: path)).absoluteString }
        for resource in ["snapshot.jpg", "stream", "info"] {
            let path = "/sources/frigate/cameras/garage/\(resource)"
            #expect(try url(path) == "https://triage.example.com\(path)")
        }
        for eventID in ["1", "1798417759.920268-vel5tb"] {
            let path = "/sources/frigate/events/\(eventID)/snapshot.jpg"
            #expect(try url(path) == "https://triage.example.com\(path)")
        }
        for path in [
            "/sources/frigate/cameras/garage/config", "/sources/frigate/cameras/garage",
            "/sources/frigate/cameras/garage/snapshot.jpg/", "/sources/frigate/cameras/../snapshot.jpg", "/sources/frigate/cameras//snapshot.jpg",
            "/sources/frigate/cameras/garage/snapshot.jpg?h=1", "/sources/other/cameras/garage/snapshot.jpg",
            "/sources/frigate/events/1/snapshot.jpg/", "/sources/frigate/events/../snapshot.jpg", "/sources/frigate/events/a..b/snapshot.jpg",
            "/sources/frigate/events/./snapshot.jpg", "/sources/frigate/events//snapshot.jpg", "/sources/frigate/events/1/stream",
            "/sources/frigate/events/1/config", "/sources/frigate/events/1/snapshot.jpg?h=1", "/sources/frigate/events/a/b/snapshot.jpg",
            "/sources/frigate/events/%2e%2e/snapshot.jpg", "/sources/frigate/events/\(String(repeating: "a", count: 129))/snapshot.jpg",
            "https://cdn.example.net/a.jpg", "//cdn.example.net/a.jpg", "/api/incidents", "/sources/../api/me", "/sources/%2e%2e/api", "/sources/a?token=1", "",
        ] {
            #expect(throws: CameraMediaError.notLocal) { try url(path) }
        }
    }

    @Test func fetchesEventSnapshotEvidence() async throws {
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xD9])
        let transport = MockTransport([.body(200, jpeg, contentType: "image/jpeg")])
        let media = try client(transport)
        let eventID = "1798417759.920268-vel5tb"
        let ref = EvidenceRef(
            kind: "camera_snapshot", id: eventID, label: "Person detected",
            localPath: "/sources/frigate/events/\(eventID)/snapshot.jpg"
        )
        #expect(try await media.fetchEvidence(ref) == jpeg)
        #expect(transport.requests[0].url?.path == "/sources/frigate/events/\(eventID)/snapshot.jpg")
        #expect(transport.requests[0].value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
    }

    @Test func listsCamerasFilteredAndDeduplicated() async throws {
        let transport = MockTransport([
            .json(200, #"{"cameras":["front-entrance","driveway","../etc","front-entrance","backyard","front door","back-yard","backyard"]}"#),
        ])
        let media = try client(transport)
        let cameras = try await media.fetchCameras()
        #expect(cameras.map(\.id) == ["front-entrance", "driveway", "backyard", "back-yard"])
        #expect(cameras.map(\.name) == ["Front entrance", "Driveway", "Backyard", "Back yard"])
        #expect(transport.requests.count == 1)
        #expect(transport.requests[0].url?.path == "/sources/frigate/cameras")
        #expect(transport.requests[0].value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        #expect(transport.requests[0].value(forHTTPHeaderField: "Accept") == "application/json")
    }

    @Test func cameraListFailuresAreReported() async throws {
        await #expect(throws: CameraMediaError.unavailable(status: 404)) {
            try await client(MockTransport([.json(404, "{}")])).fetchCameras()
        }
        await #expect(throws: TriageAPIError.self) {
            try await client(MockTransport([.json(200, "not json")])).fetchCameras()
        }
    }

    @Test func fetchesAuthenticatedSnapshot() async throws {
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xD9])
        let transport = MockTransport([.body(200, jpeg, contentType: "image/jpeg"), .json(404, "{}"), .body(200, Data(), contentType: "text/html")])
        let media = try client(transport)
        #expect(try await media.fetchSnapshot(camera: "front-entrance") == jpeg)
        #expect(transport.requests[0].value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        await #expect(throws: CameraMediaError.unavailable(status: 404)) { try await media.fetchSnapshot(camera: "front-entrance") }
        await #expect(throws: CameraMediaError.notAnImage) { try await media.fetchSnapshot(camera: "front-entrance") }
    }

    @Test func refusesOversizedSnapshots() async throws {
        let transport = MockTransport([.body(200, Data(count: CameraMediaClient.maximumSnapshotSize + 1), contentType: "image/jpeg")])
        await #expect(throws: CameraMediaError.tooLarge) { try await client(transport).fetchSnapshot(camera: "garage") }
    }

    @Test func dropsOversizedFrames() {
        var assembler = MJPEGFrameAssembler()
        let half = Data([0xFF, 0xD8]) + Data(count: MJPEGFrameAssembler.maximumFrameSize / 2)
        for _ in 0..<2 { _ = assembler.add(.data(half)) }
        #expect(assembler.add(.partStart(length: nil)) == nil)
    }

    @Test func knowsWhichFailuresArePermanent() {
        for status in [401, 403, 404] { #expect(CameraMediaClient.isPermanent(CameraMediaError.unavailable(status: status))) }
        #expect(CameraMediaClient.isPermanent(TriageAPIError.unauthenticated))
        for status in [500, 502, 503] { #expect(!CameraMediaClient.isPermanent(CameraMediaError.unavailable(status: status))) }
        #expect(!CameraMediaClient.isPermanent(TriageAPIError.unreachable(.timedOut)))
    }

    @Test func assemblesMJPEGFrames() {
        // Embeds an end marker, as a JPEG with a thumbnail does. Only the declared length sees past it.
        let framed = Data([0xFF, 0xD8, 1, 0xFF, 0xD9, 2, 0xFF, 0xD9])
        let plain = Data([0xFF, 0xD8, 3, 0xFF, 0xD9])
        var assembler = MJPEGFrameAssembler()
        func add(_ chunk: HTTPStream.Chunk) -> Data? { assembler.add(chunk) }

        #expect(add(.partStart(length: framed.count)) == nil)
        #expect(add(.data(framed.prefix(5))) == nil)
        #expect(add(.data(framed.suffix(3))) == framed) // complete at once, without waiting for the next part

        #expect(add(.partStart(length: nil)) == nil)
        #expect(add(.data(plain.prefix(3))) == nil)
        #expect(add(.data(plain.suffix(2))) == plain)

        #expect(add(.partStart(length: nil)) == nil)
        #expect(add(.data(plain + Data("\r\n".utf8))) == nil)
        #expect(add(.partStart(length: nil)) == plain + Data("\r\n".utf8)) // closed by the next part

        #expect(add(.data(Data("not a jpeg".utf8))) == nil)
        #expect(add(.partStart(length: nil)) == nil)
    }
}

/// Exercises the real `URLSession` stack, because it handles multipart bodies in its own way.
@Suite struct URLSessionTransportTests {
    @Test func streamsPartsAndRefusesForeignRedirects() async throws {
        let server = try LoopbackServer { path in
            switch path {
            case "/sources/frigate/cameras/front-entrance/stream":
                var body = Data("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nConnection: close\r\n\r\n".utf8)
                for index in UInt8(1)...3 {
                    let frame = Data([0xFF, 0xD8, index, 0xFF, 0xD9])
                    body += Data("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: \(frame.count)\r\n\r\n".utf8) + frame + Data("\r\n".utf8)
                }
                return body + Data("--frame--\r\n".utf8)
            default:
                return Data("HTTP/1.1 302 Found\r\nLocation: http://localhost:1/leak\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
            }
        }
        defer { server.stop() }
        let api = TriageAPIClient(
            server: try ServerConfiguration(userInput: "http://127.0.0.1:\(try await server.port())", allowInsecureLoopbackHTTP: true),
            tokens: StaticTokenProvider("test-token"), retry: .none
        )

        // The consumer keeps only the newest frame, so read the transport directly to see all of them.
        let stream = try await api.openStream(
            CameraMediaClient(api: api).url(camera: "front-entrance", resource: .stream), accept: "multipart/x-mixed-replace", idleTimeout: 5
        )
        var assembler = MJPEGFrameAssembler()
        var frames: [Data] = []
        for try await chunk in stream.body { if let frame = assembler.add(chunk) { frames.append(frame) } }
        #expect(frames.map { $0[2] } == [1, 2, 3])

        let (_, response) = try await api.rawData(api.server.url(path: ["elsewhere"]), accept: "*/*", maximumBytes: 100)
        #expect(response.statusCode == 302)
    }

    /// A redirect could leave the camera paths even on the same server, so cameras follow none at all.
    @Test func cameraRequestsFollowNoRedirectsAtAll() async throws {
        let seen = Log()
        let server = try LoopbackServer { path in
            seen.add(path)
            return path == "/elsewhere"
                ? Data("HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi".utf8)
                : Data("HTTP/1.1 307 Temporary Redirect\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
        }
        defer { server.stop() }
        let api = TriageAPIClient(
            server: try ServerConfiguration(userInput: "http://127.0.0.1:\(try await server.port())", allowInsecureLoopbackHTTP: true),
            tokens: StaticTokenProvider("test-token"), retry: .none
        )
        // Through a session's transport as well, which must pass the rule on.
        for transport in [URLSessionTransport(), SessionTransport(URLSessionTransport())] as [any HTTPTransport] {
            let media = CameraMediaClient(api: TriageAPIClient(server: api.server, tokens: StaticTokenProvider("t"), transport: transport, retry: .none))
            let still = EvidenceRef(kind: "camera_snapshot", id: "1", label: "", localPath: "/sources/frigate/cameras/garage/snapshot.jpg")
            await #expect(throws: CameraMediaError.unavailable(status: 307)) { try await media.fetchSnapshot(camera: "garage") }
            await #expect(throws: CameraMediaError.unavailable(status: 307)) { try await media.fetchEvidence(still) }
            await #expect(throws: CameraMediaError.unavailable(status: 307)) { _ = try await media.liveFrames(camera: "garage") }
        }
        #expect(!seen.paths.contains("/elsewhere"))

        // The same server does redirect other requests.
        #expect(try await api.rawData(api.server.url(path: ["start"]), accept: "*/*", maximumBytes: 100).0 == Data("hi".utf8))
    }

    private final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var seen: [String] = []
        func add(_ path: String) { lock.withLock { seen.append(path) } }
        var paths: [String] { lock.withLock { seen } }
    }

    /// With a declared length, and with a body that only turns out to be too long.
    @Test(arguments: ["Content-Length: 5000\r\n", ""])
    func stopsReadingAtTheLimit(lengthHeader: String) async throws {
        let server = try LoopbackServer { _ in
            Data("HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\n\(lengthHeader)Connection: close\r\n\r\n".utf8) + Data(count: 5000)
        }
        defer { server.stop() }
        let request = URLRequest(url: URL(string: "http://127.0.0.1:\(try await server.port())/")!)
        await #expect(throws: ResponseTooLargeError.self) { try await URLSessionTransport().data(for: request, maximumBytes: 4999) }
        #expect(try await URLSessionTransport().data(for: request, maximumBytes: 5000).0.count == 5000)
    }
}
