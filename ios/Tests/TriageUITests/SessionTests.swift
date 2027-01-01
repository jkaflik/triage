import CoreGraphics
import os
import CryptoKit
import CoreGraphics
import os
import Foundation
import Testing
@testable import TriageKit
@testable import TriageUI

/// Runs tests in one language, whatever the machine speaks.
struct LanguageTrait: SuiteTrait, TestTrait, TestScoping {
    let language: String

    func provideScope(for test: Test, testCase: Test.Case?, performing function: @Sendable () async throws -> Void) async throws {
        try await Localization.$override.withValue(language) { try await function() }
    }
}

extension Trait where Self == LanguageTrait {
    static func language(_ language: String) -> Self { LanguageTrait(language: language) }
}

/// Holds requests back until it is opened.
private final class Gate: Sendable {
    private let stream: AsyncStream<Void>
    private let continuation: AsyncStream<Void>.Continuation
    init() { (stream, continuation) = AsyncStream<Void>.makeStream() }
    func open() { continuation.finish() }
    func wait() async { for await _ in stream {} }
}

/// A tiny in-memory Triage server keyed by "METHOD /path".
private final class FakeServer: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var routes: [String: (Int, String)] = [:]
    private var queuedRoutes: [String: [(Int, String)]] = [:]
    private var gates: [String: Gate] = [:]
    private var streams: [[String]] = []
    private var log: [String] = []
    private var tokens: Set<String> = []
    private var routeTokens: [String: [String]] = [:]
    private var bodies: [String: Data] = [:]
    private var refused: Set<String> = []
    private var queries: [String: (Int, String)] = [:]

    /// Answers every request with this token with 401 from now on.
    func refuse(bearer: String) { lock.withLock { _ = refused.insert("Bearer \(bearer)") } }
    func set(_ route: String, _ status: Int = 200, _ body: String) { lock.withLock { routes[route] = (status, body) } }
    /// Queues sequential replies for `route`, drained before falling back to ``set(_:_:_:)``.
    func enqueue(_ route: String, _ status: Int, _ body: String) { lock.withLock { queuedRoutes[route, default: []].append((status, body)) } }
    /// Answers only the requests to `route` whose query contains `query`, ahead of ``set(_:_:_:)``.
    /// The longest match wins.
    func set(_ route: String, query: String, _ status: Int, _ body: String) { lock.withLock { queries["\(route)?\(query)"] = (status, body) } }
    /// Requests from now on are answered from the current state, but only once `gate` opens.
    func hold(_ route: String, _ gate: Gate?) { lock.withLock { gates[route] = gate } }
    /// Holds only requests whose query contains `query`.
    func hold(_ route: String, query: String, _ gate: Gate?) { lock.withLock { gates["\(route)?\(query)"] = gate } }
    /// Event streams for the next connections. Each stays open after its last chunk.
    func stream(_ chunks: [String]) { lock.withLock { streams.append(chunks) } }
    var calls: [String] { lock.withLock { log } }
    var bearers: Set<String> { lock.withLock { tokens } }
    func bearers(for route: String) -> [String] { lock.withLock { routeTokens[route] ?? [] } }
    func count(_ route: String) -> Int { calls.count { $0 == route } }
    func body(_ route: String) -> [String: Any]? {
        lock.withLock { bodies[route] }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    }

    private func answer(_ request: URLRequest, route: String) -> (Int, String, Gate?) {
        lock.withLock {
            log.append(route)
            bodies[route] = request.httpBody
            if let bearer = request.value(forHTTPHeaderField: "Authorization") {
                tokens.insert(bearer)
                routeTokens[route, default: []].append(bearer)
                if refused.contains(bearer) { return (401, "{}", nil) }
            }
            var (status, body) = routes[route] ?? (404, #"{"error":"not_found","message":"Route not found"}"#)
            if var queue = queuedRoutes[route], !queue.isEmpty {
                (status, body) = queue.removeFirst()
                queuedRoutes[route] = queue
            }
            let query = request.url?.query ?? ""
            let special = queries.keys.filter { $0.hasPrefix("\(route)?") && query.contains($0.dropFirst(route.count + 1)) }
            if let special = special.max(by: { $0.count < $1.count }), let reply = queries[special] { (status, body) = reply }
            if route == "POST /api/devices", status == 200 { body = Self.echo(body, request) }
            if route == "GET /api/incidents", status == 200 { body = Self.page(body, request.url!) }
            let gate = gates.first { $0.key.hasPrefix("\(route)?") && query.contains($0.key.dropFirst(route.count + 1)) }?.value
            return (status, body, gate ?? gates[route])
        }
    }

    /// Confirms the device and contact that were sent, unless the script says otherwise.
    private static func echo(_ body: String, _ request: URLRequest) -> String {
        func object(_ data: Data?) -> [String: Any] { data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:] }
        let sent = object(request.httpBody).filter { ["id", "contact_id"].contains($0.key) }
        let reply = sent.merging(object(Data(body.utf8))) { $1 }
        return String(decoding: try! JSONSerialization.data(withJSONObject: reply), as: UTF8.self)
    }

    /// Filters by status and kind and cuts to the limit, newest first, like the real list route.
    private static func page(_ body: String, _ url: URL) -> String {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let status = query.first { $0.name == "status" }?.value
        let limit = query.first { $0.name == "limit" }?.value.flatMap(Int.init) ?? 100
        let all = try! JSONDecoder().decode([Incident].self, from: Data(body.utf8))
        let includesTest = query.first { $0.name == "include_test" }?.value != "false"
        let page = all.filter { (status == nil || $0.status.snakeCaseValue == status) && (includesTest || !$0.isTest) }.sorted { $0.updatedAtMs > $1.updatedAtMs }.prefix(limit)
        return try! json(Array(page))
    }

    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
        let (status, body, gate) = answer(request, route: "\(request.httpMethod ?? "GET") \(request.url!.path)")
        await gate?.wait()
        try Task.checkCancellation()
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
    }

    /// Without a scripted stream or status, like a server that is slow to send its first byte.
    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
        let route = "STREAM \(request.url!.path)"
        let (status, _, _) = answer(request, route: route)
        let (chunks, isScripted) = lock.withLock { (streams.isEmpty ? nil : streams.removeFirst(), routes[route] != nil) }
        if chunks == nil, !isScripted { try await Task.sleep(for: .seconds(3600)) }
        let (body, continuation) = HTTPStream.Body.makeStream()
        chunks?.forEach { continuation.yield(.data(Data($0.utf8))) }
        if chunks == nil { continuation.finish() }
        return HTTPStream(response: HTTPURLResponse(url: request.url!, statusCode: chunks == nil ? status : 200, httpVersion: nil, headerFields: nil)!, body: body)
    }
}

private struct AlwaysOnline: NetworkPathMonitoring {
    func updates() -> AsyncStream<NetworkPathStatus> { AsyncStream { $0.yield(.satisfied) } }
}

@MainActor
private final class RecordingSink: IncidentActivitySink {
    var synced: [String: IncidentStatus] = [:]
    var account: LocalAccount?
    var ended: Set<String> = []
    var keptOpen: Set<String>?
    func sync(_ incident: Incident, run: EscalationRun?, account: LocalAccount?) async {
        synced[incident.id] = incident.status
        self.account = account
    }
    func end(_ ids: Set<String>) async { ended.formUnion(ids) }
    func endAll(except openIDs: Set<String>) async { keptOpen = openIDs }
}

/// Waits for something another task is about to do.
@MainActor
private func eventually(_ what: Comment, _ condition: () -> Bool) async {
    for _ in 0..<1000 {
        if condition() { return }
        try? await Task.sleep(for: .milliseconds(2))
    }
    Issue.record(what)
}

private func incident(
    _ id: String, _ status: IncidentStatus = .new, severity: IncidentSeverity = .high, test: Bool = false, updated: Int64 = 1_000
) -> Incident {
    Incident(id: id, sourceType: "simulator", title: id, severity: severity, status: status, isTest: test, createdAtMs: 1_000, updatedAtMs: updated)
}

private func json(_ value: some Encodable) throws -> String { String(decoding: try JSONEncoder().encode(value), as: UTF8.self) }

@MainActor
private func makeStore(_ server: FakeServer) throws -> IncidentStore {
    IncidentStore(api: TriageAPIClient(
        server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider("t"), transport: server, retry: .none
    ))
}

@MainActor @Suite struct IncidentStoreTests {
    private let server = FakeServer()

    @Test func filtersAndOrdersByUrgency() async throws {
        server.set("GET /api/incidents", 200, try json([
            incident("warning", severity: .warning), incident("critical", severity: .critical),
            incident("closed", .resolved, severity: .critical), incident("drill", severity: .critical, test: true),
        ]))
        let store = try makeStore(server)
        await store.reload()
        #expect(store.incidents(matching: .active).map(\.id) == ["critical", "warning"])
        #expect(store.incidents(matching: .all).map(\.id) == ["critical", "warning", "closed"])
        #expect(store.openCount(.active) == 2)
    }

    private func alert(_ id: String, _ attributes: [String: String], state: ActivityState = .live) -> Incident {
        var alert = incident(id)
        alert.sourceType = "alertmanager"
        alert.activityState = state
        alert.attributes = attributes.reduce(into: [:]) { $0["triage.group_" + $1.key] = $1.value }
        return alert
    }

    @Test func alertsCoveredByAnotherIncidentAreShownOnlyThere() async throws {
        let root = alert("root", ["role": "cause", "total": "1", "active": "1"])
        let member = alert("member", ["id": "root", "silent": "1"]), linked = alert("linked", ["id": "root"])
        // Like the server, which leaves covered alerts out of the ordinary list.
        server.set("GET /api/incidents", 200, try json([root, linked]))
        server.set("GET /api/incidents", query: "group_id=root", 200, try json([member, linked, incident("stranger")]))
        for item in [root, member] {
            server.set("GET /api/incidents/\(item.id)", 200, try json(IncidentDetail(incident: item)))
            server.set("GET /api/incidents/\(item.id)/timeline", 200, "[]")
        }
        let store = try makeStore(server), sink = RecordingSink()
        store.activitySink = sink
        await store.apply(.incidentCreated(member))
        await store.reload()
        #expect(store.incidents(matching: .active).map(\.id).sorted() == ["linked", "root"])
        #expect(store.openCount(.active) == 2)
        #expect(sink.synced["member"] == nil && sink.synced["root"] == .new)
        #expect(store.contexts["root"]?.related.map(\.id) == ["member", "linked"])

        // Its own screen survives a reload that does not list it.
        #expect(store.incidents["member"] != nil)
        #expect(store.contexts["member"]?.rootTitle == "root")
    }

    @Test func splittingShowsTheAlertOnItsOwn() async throws {
        let store = try makeStore(server)
        await store.apply(.incidentCreated(alert("a", ["id": "root", "silent": "1"])))
        #expect(store.incidents(matching: .active).isEmpty)
        var split = alert("a", ["split": "1"])
        split.updatedAtMs = 2_000
        server.set("POST /api/ops/incidents_ungroup", 200, try json(split))
        #expect(await store.perform(.split, on: "a"))
        #expect(server.body("POST /api/ops/incidents_ungroup")?["incident_id"] as? String == "a")
        #expect(store.incidents(matching: .active).map(\.id) == ["a"])
    }

    // MARK: Involvement

    @Test func incidentsOfOthersAreLeftOutOnlyOnceTheServerSaysSo() async throws {
        server.set("GET /api/incidents", 200, try json([incident("mine"), incident("theirs"), incident("closed", .resolved)]))
        server.set("GET /api/incidents", query: "mine=true&contact_id=alice", 200, try json([incident("mine")]))
        let store = try makeStore(server)
        store.contactID = { "alice" }
        await store.reload()
        await eventually("the server has answered") { store.othersIDs.count == 2 }
        #expect(store.incidents(matching: .active, scope: .mine).map(\.id) == ["mine"])
        #expect(store.incidents(matching: .all, scope: .mine).map(\.id) == ["mine"])
        #expect(store.incidents(matching: .active, scope: .everyone).count == 2)
        #expect(store.openCount(.active, scope: .mine) == 1 && store.othersOpenCount == 1)

        // A new one shows at once, and leaves when the server answers that it is someone else's.
        server.set("GET /api/incidents", 200, try json([incident("mine"), incident("theirs"), incident("new")]))
        await store.apply(.incidentCreated(incident("new")))
        #expect(Set(store.incidents(matching: .active, scope: .mine).map(\.id)) == ["mine", "new"])
        await eventually("the server is asked") { store.othersIDs.contains("new") }

        // Acting on an incident is taking part in it.
        server.set("POST /api/incidents/theirs/ack", 200, try json(incident("theirs", .acked, updated: 2_000)))
        #expect(await store.perform(.acknowledge, on: "theirs"))
        #expect(Set(store.incidents(matching: .active, scope: .mine).map(\.id)) == ["mine", "theirs"])
    }

    @Test func withoutAnAnswerAboutInvolvementEverythingShows() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a"), incident("b")]))
        server.set("GET /api/incidents", query: "mine=true", 500, "")
        let store = try makeStore(server)
        #expect(await store.reload())
        #expect(store.incidents(matching: .active, scope: .mine).count == 2 && store.othersOpenCount == 0)
        #expect(store.loadError == nil && store.connection == .live)
    }

    @Test func anAnswerFromBeforeAnActionDoesNotHideTheIncidentAgain() async throws {
        server.set("GET /api/incidents", 200, try json([incident("theirs")]))
        server.set("GET /api/incidents", query: "mine=true", 200, "[]")
        server.set("POST /api/incidents/theirs/ack", 200, try json(incident("theirs", .acked, updated: 2_000)))
        let store = try makeStore(server)
        await store.reload()
        await eventually("it is someone else's") { store.othersIDs == ["theirs"] }

        let gate = Gate()
        server.hold("GET /api/incidents", query: "mine=true", gate)
        let asked = Task { await store.refreshInvolvement() }
        await Task.yield()
        #expect(await store.perform(.acknowledge, on: "theirs"))
        gate.open()
        await asked.value
        #expect(store.incidents(matching: .active, scope: .mine).map(\.id) == ["theirs"])
    }

    @Test func anIncidentFoundByAReloadShowsUntilTheServerIsAskedAboutIt() async throws {
        server.set("GET /api/incidents", 200, try json([incident("old")]))
        server.set("GET /api/incidents", query: "mine=true", 200, "[]")
        let store = try makeStore(server)
        await store.reload()
        await eventually("it is someone else's") { store.othersIDs == ["old"] }

        server.set("GET /api/incidents", 200, try json([incident("old"), incident("fresh")]))
        #expect(await store.reload())
        #expect(store.incidents(matching: .active, scope: .mine).map(\.id) == ["fresh"])
        await eventually("the server is asked again") { store.othersIDs == ["old", "fresh"] }
    }

    @Test func aChangedContactForgetsWhatWasAnOthersIncident() async throws {
        server.set("GET /api/incidents", 200, try json([incident("bobs")]))
        server.set("GET /api/incidents", query: "contact_id=alice", 200, "[]")
        server.set("GET /api/incidents", query: "contact_id=bob", 500, "")
        let store = try makeStore(server)
        store.contactID = { "alice" }
        await store.reload()
        await eventually("it is someone else's") { store.othersIDs == ["bobs"] }
        store.contactID = { "bob" }
        await store.refreshInvolvement()
        #expect(store.othersIDs.isEmpty && store.incidents(matching: .active, scope: .mine).count == 1)
    }

    @Test func ownIncidentsBeyondTheEndOfTheGeneralListsShow() async throws {
        let closed = incident("old", .resolved), open = incident("over")
        server.set("GET /api/incidents", 200, "[]")
        server.set("GET /api/incidents", query: "mine=true", 200, try json([closed, open]))
        let store = try makeStore(server)
        await store.reload()
        await store.refreshInvolvement()
        // Nothing newer says that the open one is over.
        #expect(store.incidents(matching: .all, scope: .mine).map(\.id) == ["over", "old"])
        // A later complete list of open incidents does.
        server.set("GET /api/incidents", query: "mine=true", 500, "")
        await store.reload()
        #expect(store.incidents(matching: .all, scope: .mine).map(\.id) == ["old"])
        #expect(store.incidents.isEmpty)
    }

    @Test func thumbnailsShareOneQueueAndABoundedCache() async throws {
        let pixel = try #require(CGContext(
            data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )?.makeImage())
        let active = OSAllocatedUnfairLock(initialState: (now: 0, peak: 0))
        let thumbnails = SnapshotThumbnails { ref in
            active.withLock { $0.now += 1; $0.peak = max($0.peak, $0.now) }
            await Task.yield()
            active.withLock { $0.now -= 1 }
            return ref.id == "broken" ? nil : pixel
        }
        let refs = (0..<150).map { EvidenceRef(kind: "camera_snapshot", id: "\($0)", label: "") }
        thumbnails.pin(Array(refs[..<5]))
        await eventually("the pinned ones load") { thumbnails.images.count == 5 }
        for ref in refs { thumbnails.request([ref]) }
        thumbnails.forget(refs[10])
        thumbnails.request([EvidenceRef(kind: "camera_snapshot", id: "broken", label: "")])
        await eventually("all are done") { active.withLock { $0.now } == 0 && thumbnails.images.count == SnapshotThumbnails.maximumImages && thumbnails.failed == ["broken"] && thumbnails.images["9"] != nil }
        #expect(thumbnails.images["10"] == nil)
        #expect(refs[..<5].allSatisfy { thumbnails.images[$0.id] != nil })
        #expect(active.withLock { $0.peak } <= SnapshotThumbnails.maximumConcurrent)
    }

    @Test func scrubberFitsAnyNumberOfSnapshots() {
        #expect(ScrubberLayout(count: 0, width: 360).slices == [] && ScrubberLayout(count: 3, width: 0).slices == [])
        #expect(ScrubberLayout(count: 3, width: 360).slices == [0, 1, 2])
        for count in [1, 2, 15, 22, 400] {
            let layout = ScrubberLayout(count: count, width: 360), slices = layout.slices
            #expect(CGFloat(slices.count) * ScrubberLayout.minimumSlice <= 360)
            #expect(slices.first == 0 && slices.last == count - 1 && Set(slices).count == slices.count)
            #expect(layout.index(at: -5) == 0 && layout.index(at: 999) == count - 1)
            for index in 0..<count {
                #expect(layout.index(at: (CGFloat(index) + 0.5) / CGFloat(count) * 360) == index)
                #expect((33...327).contains(layout.center(of: index, markerWidth: 66)))
            }
        }
    }

    @Test func aProblemThatIsOverLeavesTheLockScreen() async throws {
        let store = try makeStore(server), sink = RecordingSink()
        store.activitySink = sink
        await store.apply(.incidentUpdated(alert("over", [:], state: .quiet)))
        await store.apply(.incidentUpdated(alert("symptoms", ["role": "cause", "total": "2", "active": "1"], state: .quiet)))
        var camera = alert("camera", [:], state: .quiet)
        camera.sourceType = "frigate"
        await store.apply(.incidentUpdated(camera))
        #expect(sink.ended == ["over"])
        // It stays open and in the list until someone closes it.
        #expect(store.incidents(matching: .active).count == 3)
    }

    @Test func olderEventsNeverOverwriteNewerState() async throws {
        let store = try makeStore(server)
        await store.apply(.incidentAcked(incident("a", .acked, updated: 2_000)))
        await store.apply(.incidentUpdated(incident("a", .new, updated: 1_500)))
        #expect(store.incidents["a"]?.status == .acked)
    }

    @Test func acknowledgeShowsServerAnswer() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked, updated: 2_000)))
        let store = try makeStore(server)
        await store.reload()
        #expect(await store.perform(.acknowledge, on: "a"))
        #expect(store.incidents["a"]?.status == .acked)
        #expect(store.completedActions == 1 && store.pending.isEmpty)
    }

    @Test func failedAcknowledgeLeavesIncidentOpen() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        server.set("POST /api/incidents/a/ack", 503, "")
        let store = try makeStore(server)
        await store.reload()
        #expect(await store.perform(.acknowledge, on: "a") == false)
        #expect(store.incidents["a"]?.status == .new)
        #expect(store.actionError != nil && store.completedActions == 0)
    }

    /// The stream only proves itself with its first event, so incidents must not wait for it.
    @Test func loadsAndReportsLiveBeforeAnyEventArrives() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        let store = try makeStore(server)
        #expect(store.connection == .connecting)
        let running = Task { await store.run() }
        while !store.hasLoaded { await Task.yield() }
        #expect(store.incidents["a"] != nil)
        #expect(store.connection == .live)
        running.cancel()
        await running.value
    }

    @Test func unreachableServerShowsOffline() async throws {
        let store = try makeStore(server)
        await store.reload() // no route configured
        #expect(store.connection == .offline && store.loadError != nil && !store.hasLoaded)
    }

    @Test func rejectedSessionKeepsIncidentsVisible() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        let store = try makeStore(server)
        var askedToSignIn = false
        store.onUnauthenticated = { askedToSignIn = true }
        await store.reload()
        server.set("GET /api/incidents", 401, "{}")
        await store.reload()
        #expect(askedToSignIn)
        #expect(store.incidents["a"] != nil)
    }

    @Test func liveActivitiesFollowOpenIncidents() async throws {
        server.set("GET /api/incidents", 200, try json([incident("open"), incident("done", .acked)]))
        server.set("GET /api/incidents/open", 200, try json(IncidentDetail(incident: incident("open"))))
        server.set("GET /api/incidents/open/timeline", 200, "[]")
        let store = try makeStore(server)
        let sink = RecordingSink()
        store.activitySink = sink
        await store.reload()
        #expect(sink.keptOpen == ["open"])
        #expect(sink.synced == ["open": .new])
        await store.apply(.incidentAcked(incident("open", .acked, updated: 2_000)))
        #expect(sink.synced["open"] == .acked)
    }

    // MARK: Completeness

    @Test func closedIncidentsCannotPushOpenOnesOut() async throws {
        let drills = (0..<150).map { incident("drill-\($0)", .resolved, test: true, updated: 5_000 + Int64($0)) }
        server.set("GET /api/incidents", 200, try json([incident("old"), incident("mine", .acked)] + drills))
        let store = try makeStore(server)
        let sink = RecordingSink()
        store.activitySink = sink
        await store.reload()
        #expect(store.incidents(matching: .active).map(\.id).sorted() == ["mine", "old"])
        #expect(store.incidents.count == 102)
        #expect(sink.keptOpen == ["old"])
    }

    @Test func truncatedListNeverEndsActivitiesItCannotVouchFor() async throws {
        server.set("GET /api/incidents", 200, try json([incident("oldest")]))
        let store = try makeStore(server)
        await store.reload()
        let sink = RecordingSink()
        store.activitySink = sink

        let flood = (0..<TriageAPIClient.maximumPageSize).map { incident("flood-\($0)", updated: 5_000) }
        server.set("GET /api/incidents", 200, try json(flood + [incident("oldest"), incident("done", .resolved, updated: 9_000)]))
        await store.reload()
        #expect(store.incidents["oldest"] != nil) // still open as far as anyone knows
        #expect(sink.keptOpen == nil)
        #expect(sink.ended == ["done"])
    }

    @Test func openDrillsCannotHideRealIncidents() async throws {
        let drills = (0..<TriageAPIClient.maximumPageSize + 50).map { incident("drill-\($0)", severity: .critical, test: true, updated: 5_000 + Int64($0)) }
        server.set("GET /api/incidents", 200, try json([incident("fire"), incident("mine", .acked, severity: .warning)] + drills))
        server.set("GET /api/incidents/fire", 200, try json(IncidentDetail(incident: incident("fire"))))
        server.set("GET /api/incidents/fire/timeline", 200, "[]")
        let store = try makeStore(server)
        let sink = RecordingSink()
        store.activitySink = sink
        await store.reload()
        #expect(store.incidents(matching: .active).map(\.id) == ["fire", "mine"])
        #expect(store.isOpenListComplete) // too many drills are nothing to warn about
        #expect(store.incidents(matching: .all).map(\.id) == ["fire", "mine"]) // drills stay out of the iOS list
        #expect(sink.synced["fire"] == .new) // and first in line for one of the few Live Activities
    }

    @Test func tellsWhenRealIncidentsAreMissing() async throws {
        for status in [IncidentStatus.new, .acked] {
            let full = (0..<TriageAPIClient.maximumPageSize).map { incident("i-\($0)", status) }
            server.set("GET /api/incidents", 200, try json(full))
            let store = try makeStore(server)
            await store.reload()
            #expect(!store.isOpenListComplete)
            server.set("GET /api/incidents", 200, try json([incident("only", status)]))
            await store.reload()
            #expect(store.isOpenListComplete && store.incidents.count == 1)
        }
    }

    /// The history is an extra. Real emergencies must not depend on it.
    @Test func failingHistoryCannotHideRealIncidents() async throws {
        server.set("GET /api/incidents", 200, try json([incident("fire"), incident("mine", .acked)]))
        server.set("GET /api/incidents", query: "include_test=true", 500, "")
        let store = try makeStore(server)
        let sink = RecordingSink()
        store.activitySink = sink
        #expect(await store.reload())
        #expect(Set(store.incidents(matching: .active).map(\.id)) == ["fire", "mine"])
        #expect(store.connection == .live && store.loadError == nil && store.hasLoaded && !store.isHistoryCurrent)
        #expect(sink.keptOpen == ["fire"])

        // The complete list of open incidents still tells that one is over.
        server.set("GET /api/incidents", 200, try json([incident("mine", .acked)]))
        await store.reload()
        #expect(Array(store.incidents.keys) == ["mine"] && sink.keptOpen == [])

        server.set("GET /api/incidents", query: "include_test=true", 200, try json([incident("fire", .resolved, updated: 2_000)]))
        await store.reload()
        #expect(store.isHistoryCurrent && store.incidents["fire"]?.status == .resolved)
    }

    @Test func slowHistoryDoesNotDelayRealIncidents() async throws {
        server.set("GET /api/incidents", 200, try json([incident("fire"), incident("old", .resolved)]))
        let gate = Gate()
        server.hold("GET /api/incidents", query: "include_test=true", gate)
        let store = try makeStore(server)
        let reloading = Task { await store.reload() }
        await eventually("the emergency is shown") { store.incidents["fire"] != nil }
        #expect(store.hasLoaded && store.connection == .live && store.incidents["old"] == nil)
        gate.open()
        #expect(await reloading.value)
        #expect(store.incidents["old"] != nil && store.isHistoryCurrent)
    }

    @Test func quietIsClaimedOnlyWhenTheServerSaysSo() async throws {
        let store = try makeStore(server)
        func known() -> [Bool] { IncidentFilter.allCases.map(store.isKnown) }
        #expect(known() == [false, false]) // nothing loaded yet
        await store.reload() // no route configured
        #expect(known() == [false, false])

        server.set("GET /api/incidents", 200, "[]")
        await store.reload()
        #expect(known() == [true, true])
        server.set("GET /api/incidents", query: "include_test=true", 500, "")
        await store.reload()
        #expect(known() == [true, false]) // the real ones are all accounted for
        for failing in ["new", "acked"] {
            server.set("GET /api/incidents", query: "include_test=false&status=\(failing)", 500, "")
            #expect(await store.reload() == false)
            #expect(known() == [false, false] && store.hasLoaded)
            server.set("GET /api/incidents", query: "include_test=false&status=\(failing)", 200, "[]")
        }
        await store.reload()
        #expect(store.isKnown(.active))
        server.set("GET /api/incidents", 403, "{}")
        server.set("GET /api/incidents", query: "include_test=false&status=new", 403, "{}")
        await store.reload()
        #expect(!store.isKnown(.active) && store.accessProblem == .forbidden)
    }

    /// While one event keeps the store busy, more arrive than it is willing to queue.
    @Test(.timeLimit(.minutes(1))) func droppedEventsAreMadeUpFor() async throws {
        server.set("GET /api/incidents", 200, "[]")
        server.set("GET /api/incidents/first", 200, try json(IncidentDetail(incident: incident("first"))))
        server.set("GET /api/incidents/first/timeline", 200, "[]")
        let gate = Gate()
        server.hold("GET /api/incidents/first", gate)
        let event = "event: incident.created\ndata: \(try json(incident("first")))\n\n"
        server.stream(Array(repeating: event, count: 300))

        let store = try makeStore(server)
        let sink = RecordingSink()
        store.activitySink = sink
        let running = Task { await store.run() }
        await eventually("an event is being handled") { server.count("GET /api/incidents/first") >= 1 }
        try await Task.sleep(for: .milliseconds(100)) // the rest arrives
        let before = server.count("GET /api/incidents")
        server.set("GET /api/incidents", 200, try json([incident("truth")]))
        gate.open()
        await eventually("the store catches up") { store.incidents["truth"] != nil }
        try await Task.sleep(for: .milliseconds(100))
        #expect(server.count("GET /api/incidents") - before <= 15) // not one reload for every loss
        running.cancel()
        await running.value
    }

    // MARK: Ordering

    @Test func lateFailureCannotOverwriteNewerSuccess() async throws {
        for status in [500, 401, 403] {
            server.set("GET /api/incidents", status, "{}")
            let gate = Gate()
            server.hold("GET /api/incidents", gate)
            let store = try makeStore(server)
            var askedToSignIn = false
            store.onUnauthenticated = { askedToSignIn = true }
            let before = server.count("GET /api/incidents")
            let slow = Task { await store.reload() }
            await eventually("the slow reload starts") { server.count("GET /api/incidents") >= before + 2 }

            server.hold("GET /api/incidents", nil)
            server.set("GET /api/incidents", 200, try json([incident("current")]))
            #expect(await store.reload())
            gate.open()
            #expect(await slow.value == false)
            #expect(store.loadError == nil && store.connection == .live && store.accessProblem == nil && !askedToSignIn)
            #expect(Array(store.incidents.keys) == ["current"])
        }
    }

    /// The older answer still has data worth showing, but the newer failure is the current state.
    @Test func lateSuccessKeepsTheNewerFailureVisible() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        let gate = Gate()
        server.hold("GET /api/incidents", gate)
        let store = try makeStore(server)
        let slow = Task { await store.reload() }
        await eventually("the slow reload starts") { server.count("GET /api/incidents") >= 2 }
        server.hold("GET /api/incidents", nil)
        server.set("GET /api/incidents", 500, "")
        #expect(await store.reload() == false)
        server.set("GET /api/incidents", 200, try json([incident("a")])) // for the rest of the slow reload
        gate.open()
        _ = await slow.value
        #expect(store.incidents["a"] != nil && store.hasLoaded)
        #expect(store.loadError != nil && store.connection == .offline)
    }

    @Test func lateReloadCannotRestoreOldState() async throws {
        server.set("GET /api/incidents", 200, try json([incident("ghost")]))
        let gate = Gate()
        server.hold("GET /api/incidents", gate)
        let store = try makeStore(server)
        let slow = Task { await store.reload() }
        await eventually("the slow reload starts") { server.count("GET /api/incidents") >= 2 }

        server.hold("GET /api/incidents", nil)
        server.set("GET /api/incidents", 200, try json([incident("current")]))
        await store.reload()
        gate.open()
        _ = await slow.value
        #expect(Array(store.incidents.keys) == ["current"])
    }

    @Test func lateContextCannotRestoreOldState() async throws {
        func serve(step: Int) throws {
            let run = EscalationRun(id: "r", incidentID: "a", escalationPathID: "p", status: .active, currentStepIndex: step, startedAtMs: 0, updatedAtMs: 0)
            server.set("GET /api/incidents/a", 200, try json(IncidentDetail(incident: incident("a"), escalationRun: run)))
        }
        server.set("GET /api/incidents/a/timeline", 200, "[]")
        try serve(step: 1)
        let gate = Gate()
        server.hold("GET /api/incidents/a", gate)
        let store = try makeStore(server)
        let slow = Task { await store.loadContext("a") }
        await eventually("the slow request starts") { server.count("GET /api/incidents/a") == 1 }

        server.hold("GET /api/incidents/a", nil)
        try serve(step: 2)
        await store.loadContext("a")
        gate.open()
        await slow.value
        #expect(store.contexts["a"]?.run?.currentStepIndex == 2)
    }

    // MARK: Refused access

    @Test(.timeLimit(.minutes(1)), arguments: [(401, AccessProblem.unauthenticated), (403, .forbidden)])
    func refusedStreamStopsPeriodicReloads(status: Int, problem: AccessProblem) async throws {
        server.set("GET /api/incidents", 200, "[]")
        server.set("STREAM /events", status, "{}")
        let store = IncidentStore(api: try makeStore(server).api, refreshInterval: .milliseconds(1))
        var askedToSignIn = false
        store.onUnauthenticated = { askedToSignIn = true }
        await store.run() // returns by itself
        #expect(store.accessProblem == problem && store.connection != .live)
        #expect(askedToSignIn == (problem == .unauthenticated))
        #expect(server.count("STREAM /events") == 1)
        try await Task.sleep(for: .milliseconds(30)) // lets a reload already under way finish
        let calls = server.calls.count
        try await Task.sleep(for: .milliseconds(30))
        #expect(server.calls.count == calls)
    }

    @Test(.timeLimit(.minutes(1))) func refusedReloadStopsTheStreamToo() async throws {
        server.set("GET /api/incidents", 403, #"{"error":"forbidden"}"#)
        let store = try makeStore(server)
        await store.run()
        #expect(store.accessProblem == .forbidden && store.loadError != nil)

        server.set("GET /api/incidents", 200, "[]")
        await store.refresh()
        #expect(store.accessProblem == nil && store.restarts == 1)
    }

    /// Nothing runs after a refusal, so a refresh that fails must leave the next one able to resume.
    @Test(.timeLimit(.minutes(1))) func failedRefreshCanStillBeFollowedByRecovery() async throws {
        server.set("GET /api/incidents", 403, #"{"error":"forbidden"}"#)
        let store = try makeStore(server)
        await store.run()
        server.set("GET /api/incidents", 500, "")
        await store.refresh()
        #expect(store.accessProblem == .forbidden && store.restarts == 0)
        server.set("GET /api/incidents", 200, "[]")
        await store.refresh()
        #expect(store.accessProblem == nil && store.loadError == nil && store.restarts == 1)
    }

    @Test func heartbeatsChangeNothingAndConnectingReconciles() async throws {
        server.set("GET /api/incidents", 200, try json([incident("a")]))
        server.stream(["event: heartbeat\ndata: {}\n\n", "event: heartbeat\ndata: {}\n\n"])
        let store = try makeStore(server)
        let running = Task { await store.run() }
        // Once at the start and once when the stream connects, three requests each and three about involvement.
        await eventually("both reloads finish") { server.count("GET /api/incidents") == 12 }
        try await Task.sleep(for: .milliseconds(30))
        #expect(server.count("GET /api/incidents") == 12)
        #expect(store.connection == .live && Array(store.incidents.keys) == ["a"])
        running.cancel()
        await running.value
    }
}

@MainActor @Suite struct CameraFeedTests {
    @Test(.timeLimit(.minutes(1)), arguments: [401, 403, 404])
    func stopsPollingOnPermanentFailures(status: Int) async throws {
        let server = FakeServer()
        let path = "/sources/frigate/cameras/garage"
        server.set("STREAM \(path)/stream", status, "{}")
        server.set("GET \(path)/snapshot.jpg", status, "{}")
        let feed = CameraFeed(media: try makeStore(server).media, retryInterval: .milliseconds(1))
        await feed.play(CameraInfo(id: "garage")) // returns by itself
        guard case .unavailable = feed.state else { Issue.record("\(feed.state)"); return }
        #expect(server.calls.count <= 2)
    }

    @Test func keepsTryingAfterTemporaryFailures() async throws {
        let server = FakeServer()
        let path = "/sources/frigate/cameras/garage"
        server.set("STREAM \(path)/stream", 502, "{}")
        server.set("GET \(path)/snapshot.jpg", 502, "{}")
        let feed = CameraFeed(media: try makeStore(server).media, retryInterval: .milliseconds(1))
        let playing = Task { await feed.play(CameraInfo(id: "garage")) }
        await eventually("the stream is tried again") { server.count("STREAM \(path)/stream") >= 2 }
        playing.cancel()
        await playing.value
    }
}

@MainActor @Suite(.language("en")) struct TriageSessionTests {
    private let server = FakeServer()
    private let defaults = UserDefaults(suiteName: "triage-tests-\(UUID().uuidString)")!
    private let stops = Counter()

    @MainActor private final class Counter: Sendable { var value = 0 }

    private func system(critical: Bool = false) -> PushSystem {
        PushSystem(
            supportsCriticalAlerts: critical,
            permissions: { PushPermissions(isDetermined: true, isAllowed: true, timeSensitive: .enabled, criticalAlerts: critical ? .enabled : .notSupported) },
            requestAuthorization: {}, requestDeviceToken: {}, stopNotifications: { [stops] in stops.value += 1 }
        )
    }

    private func session(_ credentials: InMemoryCredentialStore = .init(), critical: Bool = false) -> TriageSession {
        TriageSession(credentials: credentials, transport: server, pushSystem: system(critical: critical), network: AlwaysOnline(), environment: .development, defaults: defaults)
    }

    private func signedIn(_ credentials: InMemoryCredentialStore = .init(), critical: Bool = false) async throws -> TriageSession {
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"bearer"}"#)
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true},{"id":"muted","name":"Muted","push_enabled":false},{"id":"neighbor","name":"Neighbor","push_enabled":true,"is_external":true}]"#)
        let session = session(credentials, critical: critical)
        try await session.signIn(server: ServerConfiguration(userInput: "triage.example.com"), apiToken: " token \n")
        return session
    }

    /// Signed in, with the contact chosen and the phone registered.
    private func registered(_ credentials: InMemoryCredentialStore = .init(), critical: Bool = false) async throws -> TriageSession {
        server.set("POST /api/devices", 200, "{}")
        let session = try await signedIn(credentials, critical: critical)
        await session.didReceive(deviceToken: Data([0xAB, 0xCD]))
        await session.refreshPaging()
        return session
    }

    private let home = try! ServerConfiguration(userInput: "triage.example.com")

    private func become(_ actor: String) {
        server.set("GET /api/auth/me", 200, #"{"actor":"\#(actor)","scopes":["Admin"],"auth_method":"bearer"}"#)
    }

    /// The server's answers to `GET /api/auth/me` for a responder who may not read the configuration.
    private func responder(contacts: String?) {
        let field = contacts.map { #","eligible_contacts":\#($0)"# } ?? ""
        server.set("GET /api/auth/me", 200, #"{"actor":"sam@example.com","role":"responder","scopes":["IncidentsRead","IncidentsWrite","DevicesWrite"],"auth_method":"oidc"\#(field)}"#)
        server.set("GET /api/contacts", 403, #"{"error":"forbidden"}"#)
        server.set("POST /api/devices", 200, "{}")
    }

    private func signedInResponder(contacts: String?) async throws -> TriageSession {
        responder(contacts: contacts)
        let session = session()
        try await session.signIn(server: home, apiToken: "t")
        await session.didReceive(deviceToken: Data([0xAB]))
        await session.refreshPaging()
        return session
    }

    @Test func rejectedTokenIsNotStored() async throws {
        server.set("GET /api/auth/me", 401, "{}")
        let credentials = InMemoryCredentialStore()
        let session = session(credentials)
        await #expect(throws: TriageAPIError.unauthenticated) {
            try await session.signIn(server: ServerConfiguration(userInput: "triage.example.com"), apiToken: "bad")
        }
        #expect(credentials.load() == nil && session.connected == nil)
    }

    @Test func registersDeviceForMatchingContact() async throws {
        let session = try await signedIn()
        let push = try #require(session.connected?.push)
        await session.refreshPaging()
        #expect(push.contactID == "owner")
        #expect(push.contacts.map(\.id) == ["owner", "muted"])
        #expect(!server.calls.contains("POST /api/devices")) // nothing to register before Apple issues a token

        await session.didReceive(deviceToken: Data([0xAB, 0xCD]))
        let body = try #require(server.body("POST /api/devices"))
        #expect(body["apns_token"] as? String == "abcd")
        #expect(body["environment"] as? String == "development")
        #expect(body["critical_alerts_enabled"] as? Bool == false)
    }

    @Test func signOutKeepsSessionWhenPhoneCannotBeUnregistered() async throws {
        let session = try await registered()
        let route = "DELETE /api/devices/\(try #require(session.connected?.push.deviceID))"
        server.set(route, 403, "{}")
        await #expect(throws: TriageAPIError.self) { try await session.signOut() }
        #expect(session.connected != nil && !session.isSigningOut)
        #expect(session.connected?.push.isReady == true) // and it goes on working
        try await session.signOut(force: true)
        #expect(session.connected == nil && !session.isSetUp)
    }

    @Test func lockScreenActionWithoutSessionReportsFailure() async {
        let outcome = await session().performLockScreenAction("ACTION_ACK", payload: .init(incidentID: "a"), notificationID: "n")
        #expect(outcome == .failed(.ack, incidentID: "a", .signedOut))
    }

    // MARK: Leaving a session

    @Test func forcedSignOutForgetsEverythingAboutTheAccount() async throws {
        let credentials = InMemoryCredentialStore()
        let session = try await registered(credentials)
        let sink = RecordingSink()
        session.activitySink = sink
        let push = try #require(session.connected?.push)
        #expect(push.isReady && push.contactID == "owner")
        session.open(incidentID: "inc_1")

        server.set("DELETE /api/devices/\(push.deviceID)", 503, "")
        let before = stops.value
        try await session.signOut(force: true)
        #expect(credentials.load() == nil && session.connected == nil && session.path.isEmpty)
        #expect(push.contactID == nil && push.contacts.isEmpty && push.state == .idle)
        #expect(stops.value > before) // delivered notifications are gone
        #expect(sink.keptOpen == [])
        for key in ["triage.contact-id", "triage.device-id", "triage.account"] { #expect(defaults.object(forKey: key) == nil) }

        // Nothing left over can register the phone again.
        let registrations = server.count("POST /api/devices")
        await push.register()
        await push.selectContact("owner")
        await push.refresh(principal: nil)
        await session.didReceive(deviceToken: Data([0x01]))
        #expect(server.count("POST /api/devices") == registrations)
        #expect(defaults.string(forKey: "triage.contact-id") == nil)
    }

    @Test func registrationInFlightCannotOutliveSignOut() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        let removal = "DELETE /api/devices/\(push.deviceID)"
        server.set(removal, 200, #"{"deleted":true,"id":"\#(push.deviceID)"}"#)

        let gate = Gate()
        server.hold("POST /api/devices", gate)
        let registrations = server.count("POST /api/devices")
        let registering = Task { await push.register() }
        await eventually("the registration starts") { server.count("POST /api/devices") == registrations + 1 }
        let queued = Task { await push.register() }
        let leaving = Task { try await session.signOut() }
        try await Task.sleep(for: .milliseconds(20))
        #expect(server.count(removal) == 0) // waits for the registration, so it is not overtaken

        gate.open()
        try await leaving.value
        await registering.value
        await queued.value
        #expect(server.calls.last == removal)
        #expect(server.count("POST /api/devices") == registrations + 1)
    }

    @Test func otherAccountStartsWithoutTheOldPagingSetup() async throws {
        let session = try await registered()
        let old = try #require(session.connected)
        session.open(incidentID: "inc_1")

        // The same person again keeps the setup.
        try await session.signIn(server: ServerConfiguration(userInput: "triage.example.com"), apiToken: "token-2")
        #expect(session.connected?.push.contactID == "owner" && session.connected?.push.deviceID == old.push.deviceID)
        #expect(session.path == ["inc_1"])

        become("second")
        let removal = "DELETE /api/devices/\(old.push.deviceID)"
        server.set(removal, 200, #"{"deleted":true,"id":"\#(old.push.deviceID)"}"#)
        try await session.signIn(server: home, apiToken: "token-3")
        #expect(session.connected?.push.contactID == nil && session.connected?.push.deviceID != old.push.deviceID)
        #expect(session.path.isEmpty && server.count(removal) == 1)
        #expect(session.connected?.push.leftovers.isEmpty == true && session.pendingSwitch == nil)
        #expect(!server.calls.contains("GET /api/devices")) // the confirmed removal needs no second opinion
    }

    // MARK: Switching accounts

    @Test func switchWaitsForConfirmationWhileTheOldRegistrationRemains() async throws {
        let credentials = InMemoryCredentialStore()
        let session = try await registered(credentials)
        let old = try #require(session.connected?.push)
        let removal = "DELETE /api/devices/\(old.deviceID)"
        server.set(removal, 503, "")
        become("second")
        let other = try ServerConfiguration(userInput: "other.example.com")

        await #expect(throws: AccountSwitchError.needsConfirmation) { try await session.signIn(server: other, apiToken: "token-2") }
        let pending = try #require(session.pendingSwitch)
        #expect(pending.previous.account == "owner" && pending.previous.server == "https://triage.example.com" && pending.next.account == "second")
        // Nothing has changed: the first account is still signed in and rings this phone.
        #expect(credentials.load()?.server == home && session.principal?.actor == "owner")
        #expect(session.connected?.push === old && old.isReady && old.contactID == "owner")

        session.cancelSwitch()
        #expect(session.pendingSwitch == nil && session.connected?.push === old)

        // Cancelled means cancelled, even if the button is pressed after all.
        let calls = server.calls.count
        #expect(try await session.confirm(pending) == false)
        #expect(server.calls.count == calls && session.connected?.push === old && old.isReady && session.principal?.actor == "owner")
        #expect(credentials.load()?.server == home)

        // Asked again, only the latest question can be answered, and only once.
        for _ in 0..<2 {
            await #expect(throws: AccountSwitchError.needsConfirmation) { try await session.signIn(server: other, apiToken: "token-2") }
        }
        let latest = try #require(session.pendingSwitch)
        #expect(latest.id != pending.id)
        #expect(try await session.confirm(pending) == false)
        #expect(session.pendingSwitch?.id == latest.id && session.connected?.push === old)
        #expect(try await session.confirm(latest))
        #expect(try await session.confirm(latest) == false)
        #expect(session.pendingSwitch == nil && session.server == other && session.principal?.actor == "second")
        let push = try #require(session.connected?.push)
        #expect(push.contactID == nil && push.deviceID != old.deviceID)
        #expect(push.leftovers.map(\.deviceID) == [old.deviceID] && push.leftovers.first?.owner == pending.previous)

        // Another server cannot clean this up, and a relaunch does not forget it.
        await session.didReceive(deviceToken: Data([0xAB]))
        await push.refresh(principal: Principal(actor: "owner", scopes: [.admin], authMethod: "bearer"))
        #expect(push.isReady && push.leftovers.count == 1)
        #expect(self.session(credentials).connected?.push.leftovers == push.leftovers)
        push.dismiss(push.leftovers[0])
        #expect(self.session(credentials).connected?.push.leftovers == [])
    }

    @Test func signingOutWithdrawsTheQuestion() async throws {
        let session = try await registered()
        server.set("DELETE /api/devices/\(try #require(session.connected?.push.deviceID))", 503, "")
        become("second")
        await #expect(throws: AccountSwitchError.needsConfirmation) { try await session.signIn(server: home, apiToken: "token-2") }
        let pending = try #require(session.pendingSwitch)
        try await session.signOut(force: true)
        #expect(session.pendingSwitch == nil)
        #expect(try await session.confirm(pending) == false)
        #expect(session.connected == nil)
    }

    /// A crash during sign-in can store the session but not whose it is.
    @Test func restoredSessionWithoutAnOwnerIsGuardedToo() async throws {
        become("owner")
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Owner","push_enabled":true}]"#)
        server.set("POST /api/devices", 200, "{}")
        let session = session(InMemoryCredentialStore(StoredSession(server: home, credential: .apiToken("token"))))
        await session.didReceive(deviceToken: Data([0xAB]))
        await session.refreshPaging()
        let push = try #require(session.connected?.push)
        #expect(push.isReady)
        server.set("DELETE /api/devices/\(push.deviceID)", 503, "")
        become("second")
        await #expect(throws: AccountSwitchError.needsConfirmation) { try await session.signIn(server: home, apiToken: "token-2") }
        #expect(session.pendingSwitch?.previous.account == "owner" && push.isReady)
    }

    /// With the previous sign-in expired, the next account may still be allowed to remove the phone.
    @Test func nextAccountOnTheSameServerCanRemoveTheOldRegistration() async throws {
        let session = try await registered()
        let oldID = try #require(session.connected?.push.deviceID)
        let removal = "DELETE /api/devices/\(oldID)"
        server.refuse(bearer: "token")
        server.set(removal, 200, #"{"deleted":true,"id":"\#(oldID)"}"#)
        become("second")
        try await session.signIn(server: home, apiToken: "token-2")
        #expect(session.principal?.actor == "second" && server.count(removal) == 2)
        #expect(session.connected?.push.leftovers == [])
    }

    /// Only a confirmed removal ends the warning, or the same Apple token registered anew, because the server
    /// keeps a token on one device only.
    @Test(arguments: [
        (200, true, false, true), (404, false, false, true),
        (200, false, true, true), (403, false, true, true),
        (200, false, false, false), (403, false, false, false), (503, false, true, false),
    ])
    func leftoverIsClearedOnlyWithProof(status: Int, deleted: Bool, isSameToken: Bool, isCleared: Bool) async throws {
        let session = try await registered()
        let oldID = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(oldID)", 503, "")
        try await session.signOut(force: true)

        become("second")
        try await session.signIn(server: home, apiToken: "token-2")
        let push = try #require(session.connected?.push)
        #expect(push.leftovers.map(\.deviceID) == [oldID])
        server.set("DELETE /api/devices/\(oldID)", status, #"{"deleted":\#(deleted),"id":"\#(oldID)","error":"\#(status == 404 ? "not_found" : "x")"}"#)
        await session.refreshPaging()
        #expect(push.leftovers.count == 1) // not before this phone is registered for the new account

        await session.didReceive(deviceToken: Data(isSameToken ? [0xAB, 0xCD] : [0xEF]))
        await push.selectContact("owner")
        await session.refreshPaging()
        #expect(push.isReady && push.leftovers.isEmpty == isCleared)
    }

    /// The server deletes nothing if the operator has already removed the phone. That must not keep the user in.
    @Test(arguments: [("[]", true), (#"[{"id":"other","contact_id":"owner"}]"#, true), ("mine", false), (nil, false)])
    func signOutAsksTheListWhenNothingWasDeleted(list: String?, isAllowed: Bool) async throws {
        let session = try await registered()
        let id = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(id)", 200, #"{"deleted":false,"id":"\#(id)"}"#)
        server.set("GET /api/devices", list == nil ? 500 : 200, list == "mine" ? #"[{"id":"\#(id)","contact_id":"owner"}]"# : list ?? "")
        if isAllowed {
            try await session.signOut()
            #expect(session.connected == nil)
        } else {
            await #expect(throws: (any Error).self) { try await session.signOut() }
            #expect(session.connected?.push.isReady == true)
        }
    }

    @Test func phoneThatWasNeverRegisteredLeavesFreely() async throws {
        let session = try await signedIn()
        try await session.signOut()
        #expect(session.connected == nil && !server.calls.contains { $0.hasPrefix("DELETE") })
    }

    // MARK: Leaving twice

    @Test func concurrentSignOutsShareOneRemoval() async throws {
        let credentials = InMemoryCredentialStore()
        let session = try await registered(credentials)
        let push = try #require(session.connected?.push)
        let removal = "DELETE /api/devices/\(push.deviceID)"
        server.set(removal, 200, #"{"deleted":true,"id":"\#(push.deviceID)"}"#)
        let registrationGate = Gate(), removalGate = Gate()
        server.hold("POST /api/devices", registrationGate)
        server.hold(removal, removalGate)
        let registrations = server.count("POST /api/devices")
        let registering = Task { await push.register() }
        await eventually("the registration starts") { server.count("POST /api/devices") == registrations + 1 }

        let first = Task { try await session.signOut() }
        await eventually("signing out starts") { session.isSigningOut }
        let others = (0..<3).map { index in Task { try await session.signOut(force: index == 0) } }
        try await Task.sleep(for: .milliseconds(20))
        #expect(server.count(removal) == 0 && session.connected != nil && credentials.load() != nil) // nobody jumps the queue
        registrationGate.open()
        await eventually("the removal starts") { server.count(removal) == 1 }
        try await Task.sleep(for: .milliseconds(20))
        #expect(session.connected != nil && session.isSigningOut) // nor claims to be done early
        removalGate.open()

        try await first.value
        for other in others { try await other.value }
        await registering.value
        #expect(server.count(removal) == 1 && session.connected == nil && credentials.load() == nil && !session.isSigningOut)
    }

    @Test func forcedSignOutFollowsUpOnAFailedOne() async throws {
        let session = try await registered()
        let removal = "DELETE /api/devices/\(try #require(session.connected?.push.deviceID))"
        server.set(removal, 400, "{}")
        let gate = Gate()
        server.hold(removal, gate)
        let polite = Task { try await session.signOut() }
        await eventually("the removal starts") { server.count(removal) == 1 }
        let forced = Task { try await session.signOut(force: true) }
        try await Task.sleep(for: .milliseconds(20))
        gate.open()
        await #expect(throws: TriageAPIError.self) { try await polite.value }
        try await forced.value
        #expect(server.count(removal) == 2 && session.connected == nil)
    }

    @Test func signInWaitsForSignOut() async throws {
        let credentials = InMemoryCredentialStore()
        let session = try await registered(credentials)
        let oldID = try #require(session.connected?.push.deviceID)
        let removal = "DELETE /api/devices/\(oldID)"
        server.set(removal, 200, #"{"deleted":true,"id":"\#(oldID)"}"#)
        let gate = Gate()
        server.hold(removal, gate)
        let leaving = Task { try await session.signOut() }
        await eventually("the removal starts") { server.count(removal) == 1 }
        let arriving = Task { try await session.signIn(server: home, apiToken: "token-2") }
        try await Task.sleep(for: .milliseconds(20))
        gate.open()
        try await leaving.value
        try await arriving.value
        #expect(session.connected != nil && credentials.load()?.credential == .apiToken("token-2"))
    }

    @Test func replacedRegistrationIsDeadButForgetsNothing() async throws {
        let session = try await registered()
        let old = try #require(session.connected?.push)
        let gate = Gate()
        server.hold("POST /api/devices", gate)
        let registrations = server.count("POST /api/devices")
        let late = Task { await old.register() }
        await eventually("the registration starts") { server.count("POST /api/devices") == registrations + 1 }
        let stops = stops.value

        try await session.signIn(server: home, apiToken: "token-2") // the same account again
        server.hold("POST /api/devices", nil)
        gate.open()
        await late.value
        let state = old.state, calls = server.calls.count
        #expect(await old.selectContact("owner") == false)
        await old.register()
        old.didFail(URLError(.timedOut))
        await old.refresh(principal: Principal(actor: "x", scopes: [.admin], eligibleContacts: [Contact(id: "x", name: "X")], authMethod: "bearer"))
        try await old.signOut(force: true)
        #expect(old.state == state && server.calls.count == calls)

        let push = try #require(session.connected?.push)
        #expect(push !== old && push.contactID == "owner" && push.deviceID == old.deviceID && self.stops.value == stops)
        #expect(session.connected != nil && defaults.string(forKey: "triage.contact-id") == "owner")
    }

    /// Finding 1: a client made for one server must never see the token of the next one.
    @Test func oldClientNeverSendsTheNewServersToken() async throws {
        let session = try await signedIn()
        let old = try #require(session.connected)
        let sink = RecordingSink()
        try await session.signIn(server: ServerConfiguration(userInput: "other.example.com"), apiToken: "second")
        session.activitySink = sink
        let calls = server.calls.count
        await #expect(throws: (any Error).self) { try await old.api.fetchIncidents() }
        await old.store.reload()
        await old.store.apply(.incidentCreated(incident("late")))
        #expect(server.calls.count == calls && old.store.incidents.isEmpty && sink.synced.isEmpty)
        #expect(!session.needsSignIn && session.server?.baseURL.host() == "other.example.com")
    }

    @Test func abandonedSignInDoesNotTakeEffect() async throws {
        let credentials = InMemoryCredentialStore()
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"bearer"}"#)
        let gate = Gate()
        server.hold("GET /api/auth/me", gate)
        let session = session(credentials)
        let signingIn = Task { try await session.signIn(server: ServerConfiguration(userInput: "triage.example.com"), apiToken: "t") }
        await eventually("the sign-in starts") { !server.calls.isEmpty }
        try await session.signOut()
        gate.open()
        await #expect(throws: CancellationError.self) { try await signingIn.value }
        #expect(credentials.load() == nil && session.connected == nil)
    }

    @Test func storedPlainHTTPServerNeedsTheOptIn() throws {
        let local = try ServerConfiguration(userInput: "http://127.0.0.1:8080", allowInsecureLoopbackHTTP: true)
        let credentials = InMemoryCredentialStore(StoredSession(server: local, credential: .apiToken("t")))
        #expect(session(credentials).connected == nil)
        let development = TriageSession(credentials: credentials, transport: server, pushSystem: system(), defaults: defaults, allowInsecureLoopbackHTTP: true)
        #expect(development.connected != nil)
    }

    // MARK: Background actions

    @Test func backgroundActionReturnsBeforeAnythingElseIsLoaded() async throws {
        let session = try await signedIn()
        let sink = RecordingSink()
        session.activitySink = sink
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked, updated: 2_000)))
        let outcome = await session.performLockScreenAction("ACTION_ACK", payload: .init(incidentID: "a"), notificationID: "n")
        #expect(outcome == .completed(.ack, incidentID: "a"))
        #expect(server.calls.last == "POST /api/incidents/a/ack")

        await session.reconcile(after: outcome)
        #expect(sink.ended == ["a"])
        #expect(server.count("GET /api/incidents/a") == 1)
    }

    @Test func backgroundActionGivesUpAtTheDeadline() async throws {
        let session = try await signedIn()
        let gate = Gate()
        defer { gate.open() }
        server.hold("POST /api/incidents/a/ack", gate)
        let start = ContinuousClock.now
        let outcome = await session.performLockScreenAction(
            "ACTION_ACK", payload: .init(incidentID: "a"), notificationID: "n", limit: .milliseconds(50)
        )
        #expect(outcome == .failed(.ack, incidentID: "a", .unconfirmed))
        #expect(ContinuousClock.now - start < .seconds(5))
    }

    /// Reporting gets its share even if the action used up all of its own, and no more than that.
    @Test(.timeLimit(.minutes(1))) func oneBudgetCoversTheActionAndTheReport() async throws {
        let session = try await signedIn()
        let gate = Gate()
        defer { gate.open() }
        server.hold("POST /api/incidents/a/ack", gate)
        let (reports, reported) = AsyncStream<NotificationActionDispatcher.Failure>.makeStream()
        let start = ContinuousClock.now
        let outcome = await session.runLockScreenAction(
            "ACTION_ACK", payload: .init(incidentID: "a"), notificationID: "n",
            budget: BackgroundBudget(total: .milliseconds(600), reserve: .milliseconds(400))
        ) { _, _, failure in
            reported.yield(failure)
            await gate.wait() // a notification centre that never answers
        }
        let elapsed = ContinuousClock.now - start
        #expect(outcome == .failed(.ack, incidentID: "a", .unconfirmed))
        #expect(elapsed >= .milliseconds(200) && elapsed < .seconds(5))
        reported.finish()
        var failures: [NotificationActionDispatcher.Failure] = []
        for await failure in reports { failures.append(failure) }
        #expect(failures == [.unconfirmed])

        let standard = BackgroundBudget()
        #expect(standard.remaining <= .seconds(15) && standard.forAction <= .seconds(13) && standard.forAction > .seconds(12))
        #expect(BackgroundBudget(total: .zero).forAction == .zero)
    }

    @Test func successIsNotReported() async throws {
        let session = try await signedIn()
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        let outcome = await session.runLockScreenAction("ACTION_ACK", payload: .init(incidentID: "a"), notificationID: "n", budget: BackgroundBudget()) { _, _, _ in
            Issue.record("nothing failed")
        }
        #expect(outcome == .completed(.ack, incidentID: "a"))
    }

    // MARK: Whose button it is

    private func ack(_ session: TriageSession, _ origin: IncidentOrigin) async -> NotificationActionDispatcher.Outcome {
        await session.performLockScreenAction("ACTION_ACK", payload: .init(incidentID: "a", origin: origin), notificationID: "n")
    }

    private let done = NotificationActionDispatcher.Outcome.completed(.ack, incidentID: "a")
    private let rejected = NotificationActionDispatcher.Outcome.failed(.ack, incidentID: "a", .otherAccount)

    @Test func buttonsOfOtherAccountsNeverActForThisOne() async throws {
        let session = try await registered()
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        let id = try #require(session.connected?.push.deviceID)
        #expect(await ack(session, IncidentOrigin(accountID: "someone-else")) == rejected)
        #expect(await ack(session, IncidentOrigin(deviceID: "ios-old")) == rejected)
        #expect(await ack(session, IncidentOrigin(serverOrigin: "other.example.com")) == rejected)
        #expect(await ack(session, IncidentOrigin(deviceID: id, serverOrigin: "other.example.com")) == rejected)
        #expect(server.count("POST /api/incidents/a/ack") == 0) // nothing was sent, not even to be refused

        #expect(await ack(session, IncidentOrigin(accountID: "owner", deviceID: id, serverOrigin: "triage.example.com")) == done)
        #expect(await ack(session, IncidentOrigin()) == done) // an older server, and nobody else it could be for
    }

    @Test func liveActivitiesAreMarkedWithTheAccount() async throws {
        let credentials = InMemoryCredentialStore()
        let session = try await registered(credentials)
        let sink = RecordingSink()
        session.activitySink = sink
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        await session.connected?.store.apply(.incidentAcked(incident("a", .acked)))
        let origin = try #require(sink.account?.origin)
        #expect(origin.accountID?.contains("owner") == false) // readable on the Lock Screen by nobody
        // Still ours after iOS launched the app just for this, without having asked the server who we are.
        #expect(await ack(self.session(credentials), origin) == done)

        let oldID = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(oldID)", 200, #"{"deleted":true,"id":"\#(oldID)"}"#)
        become("second")
        try await session.signIn(server: home, apiToken: "token-2")
        #expect(await ack(session, origin) == rejected)
        await session.connected?.store.apply(.incidentAcked(incident("a", .acked)))
        #expect(sink.account?.actor == "second" && sink.account?.origin != origin)
    }

    @Test func bareActorOriginIsRejectedWhenAnotherServerHasSameActorLeftover() async throws {
        let session = try await registered()
        let oldID = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(oldID)", 503, "")
        try await session.signOut(force: true)

        let other = try ServerConfiguration(userInput: "backup.example.com")
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        try await session.signIn(server: other, apiToken: "token-2")
        // Bare actor match without server_origin or device_id is ambiguous across servers.
        #expect(await ack(session, IncidentOrigin(accountID: "owner")) == rejected)
        // Binding to either server_origin or current device_id resolves the ambiguity.
        #expect(await ack(session, IncidentOrigin(accountID: "owner", serverOrigin: "backup.example.com")) == done)
    }

    @Test func failedRefreshDoesNotUndoAuthoritativeEligibilityDenial() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        #expect(push.isReady)

        // Server explicitly withdraws all eligible contacts.
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["incidents:read","incidents:write","devices:write"],"role":"responder","eligible_contacts":[],"auth_method":"bearer"}"#)
        await session.refreshPaging()
        #expect(!push.isReady)

        // A subsequent transient /api/auth/me outage must not re-enable registration of the withdrawn contact.
        let registrations = server.count("POST /api/devices")
        server.set("GET /api/auth/me", 503, "")
        await session.refreshPaging()
        await push.register()
        #expect(!push.isReady && server.count("POST /api/devices") == registrations)
    }

    @Test func mismatchedDeletionIDDoesNotConfirmRemoval() async throws {
        let session = try await registered()
        let id = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(id)", 200, #"{"deleted":true,"id":"wrong-device"}"#)
        server.set("GET /api/devices", 200, #"[{"id":"\#(id)","contact_id":"owner"}]"#)
        await #expect(throws: (any Error).self) { try await session.signOut() }
        #expect(session.connected?.push.isReady == true)
    }

    /// The old account may still ring this phone, so a button that does not say whose it is could be either's.
    @Test func leftoverRegistrationsMakeUnmarkedButtonsAmbiguous() async throws {
        let session = try await registered()
        let oldID = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(oldID)", 503, "")
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        try await session.signOut(force: true)
        become("second")
        try await session.signIn(server: home, apiToken: "token-2")
        let push = try #require(session.connected?.push)
        #expect(push.leftovers.count == 1)

        #expect(await ack(session, IncidentOrigin()) == rejected)
        #expect(await ack(session, IncidentOrigin(serverOrigin: "https://triage.example.com")) == rejected) // both are there
        #expect(await ack(session, IncidentOrigin(deviceID: oldID)) == rejected)
        #expect(server.count("POST /api/incidents/a/ack") == 0)
        #expect(await ack(session, IncidentOrigin(deviceID: push.deviceID)) == done)

        push.dismiss(push.leftovers[0])
        #expect(await ack(session, IncidentOrigin()) == done)
    }

    @Test func leftoversElsewhereOrOfTheSameAccountAreNoRivals() async throws {
        let session = try await registered()
        let oldID = try #require(session.connected?.push.deviceID)
        server.set("DELETE /api/devices/\(oldID)", 503, "")
        server.set("POST /api/incidents/a/ack", 200, try json(incident("a", .acked)))
        try await session.signOut(force: true)
        try await session.signIn(server: home, apiToken: "token-2") // the same account again
        #expect(session.connected?.push.leftovers.count == 1)
        #expect(await ack(session, IncidentOrigin()) == done)
        #expect(await ack(session, IncidentOrigin(deviceID: oldID)) == done)

        try await session.signOut(force: true)
        try await session.signIn(server: ServerConfiguration(userInput: "other.example.com"), apiToken: "token-3")
        #expect(await ack(session, IncidentOrigin()) == rejected)
        #expect(await ack(session, IncidentOrigin(serverOrigin: "other.example.com")) == done)
    }

    @Test func intentThrowsUnlessTheActionWorked() async throws {
        defer { LockScreenActions.handler = nil }
        LockScreenActions.handler = nil
        await #expect(throws: NotificationActionDispatcher.Failure.appNotReady) { try await LockScreenActions.perform(.ack, incidentID: "a", origin: IncidentOrigin(deviceID: "d")) }
        LockScreenActions.handler = {
            #expect($2 == IncidentOrigin(deviceID: "d"))
            return .failed($0, incidentID: $1, .unconfirmed)
        }
        await #expect(throws: NotificationActionDispatcher.Failure.unconfirmed) { try await LockScreenActions.perform(.ack, incidentID: "a", origin: IncidentOrigin(deviceID: "d")) }
        LockScreenActions.handler = { _, _, _ in .ignored }
        await #expect(throws: NotificationActionDispatcher.Failure.appNotReady) { try await LockScreenActions.perform(.ack, incidentID: "a", origin: IncidentOrigin(deviceID: "d")) }
        LockScreenActions.handler = { action, id, _ in .completed(action, incidentID: id) }
        try await LockScreenActions.perform(.ack, incidentID: "a", origin: IncidentOrigin(deviceID: "d"))
        LockScreenActions.handler = { _, id, _ in .alreadyClosed(incidentID: id) }
        try await LockScreenActions.perform(.ack, incidentID: "a", origin: IncidentOrigin(deviceID: "d"))
    }

    // MARK: Push readiness

    @Test func responderIsSetUpFromTheirOwnContacts() async throws {
        let session = try await signedInResponder(contacts: #"[{"id":"sam","name":"Sam","push_enabled":true}]"#)
        let push = try #require(session.connected?.push)
        #expect(push.contactID == "sam" && push.isReady && push.contactProblem == nil)
        #expect(session.principal?.role == .responder)
        #expect(!server.calls.contains("GET /api/contacts")) // which this account may not read
        #expect(server.body("POST /api/devices")?["contact_id"] as? String == "sam")
    }

    @Test func responderChoosesAmongSeveralContacts() async throws {
        let session = try await signedInResponder(contacts: #"[{"id":"work","name":"Work","push_enabled":true},{"id":"off","name":"Off","push_enabled":false},{"id":"home","name":"Home","push_enabled":true}]"#)
        let push = try #require(session.connected?.push)
        #expect(push.contactID == nil && !push.isReady && push.contactProblem == nil)
        #expect(await push.selectContact("off") == false)
        #expect(await push.selectContact("stranger") == false)
        #expect(push.contactID == nil && !server.calls.contains("POST /api/devices"))
        #expect(await push.selectContact("home"))
        #expect(push.isReady)
    }

    @Test func responderWithoutAContactIsToldSo() async throws {
        for contacts in [nil, "[]"] {
            let push = try #require(try await signedInResponder(contacts: contacts).connected?.push)
            #expect(push.contactCheck == .unavailable(.noneForAccount) && push.contactProblem != nil && !push.isReady)
            #expect(await push.selectContact("sam") == false)
        }
        let push = try #require(try await signedInResponder(contacts: #"[{"id":"sam","name":"Sam","push_enabled":false}]"#).connected?.push)
        #expect(push.contactCheck == .loaded && push.contactID == nil && !push.isReady)
    }

    /// "None" is an answer. Neither other people's contacts nor the one chosen earlier may stand in.
    @Test(arguments: ["ConfigRead", "Admin"])
    func explicitlyNoContactsMeansNone(scope: String) async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        #expect(push.isReady && push.contactID == "owner")
        let registrations = server.count("POST /api/devices"), listings = server.count("GET /api/contacts")

        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["\#(scope)"],"auth_method":"bearer","eligible_contacts":[]}"#)
        await session.refreshPaging()
        #expect(push.contacts.isEmpty && !push.isReady && push.contactProblem != nil && push.state == .idle)
        #expect(server.count("GET /api/contacts") == listings)

        await session.didReceive(deviceToken: Data([0x01]))
        await push.register()
        #expect(await push.selectContact("owner") == false)
        #expect(server.count("POST /api/devices") == registrations && push.state == .idle)
    }

    @Test func registrationInFlightCannotReviveAWithdrawnContact() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        let gate = Gate()
        server.hold("POST /api/devices", gate)
        let registrations = server.count("POST /api/devices")
        let registering = Task { await push.register() }
        await eventually("the registration starts") { server.count("POST /api/devices") == registrations + 1 }
        let queued = Task { await push.register() }
        await Task.yield()
        await push.refresh(principal: Principal(actor: "owner", scopes: [.admin], eligibleContacts: [], authMethod: "bearer"))
        gate.open()
        await registering.value
        await queued.value
        #expect(push.state == .idle && !push.isReady && server.count("POST /api/devices") == registrations + 1)
    }

    @Test func missingPushSettingIsNoPromise() async throws {
        let push = try #require(try await signedInResponder(contacts: #"[{"id":"sam","name":"Sam"}]"#).connected?.push)
        #expect(push.contactID == nil && !push.isReady)
        #expect(await push.selectContact("sam") == false)
        #expect(!server.calls.contains("POST /api/devices"))
    }

    @Test(arguments: [#"{"id":"another-phone"}"#, #"{"contact_id":"muted"}"#])
    func confirmationForSomethingElseIsNone(reply: String) async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        server.set("POST /api/devices", 200, reply)
        await push.register()
        guard case .failed = push.state else { Issue.record("\(push.state)"); return }
        #expect(!push.isReady && push.isWorthRetrying)
        server.set("POST /api/devices", 200, "{}")
        await push.register()
        #expect(push.isReady)
    }

    @Test func lateAnswerCannotRestoreWithdrawnContacts() async throws {
        let session = try await signedInResponder(contacts: #"[{"id":"sam","name":"Sam","push_enabled":true}]"#)
        let push = try #require(session.connected?.push)
        #expect(push.isReady)
        let gate = Gate()
        server.hold("GET /api/auth/me", gate)
        let asked = server.count("GET /api/auth/me")
        let slow = Task { await session.refreshPaging() } // answered with the contact, but late
        await eventually("the slow request starts") { server.count("GET /api/auth/me") == asked + 1 }

        server.hold("GET /api/auth/me", nil)
        responder(contacts: "[]")
        await session.refreshPaging()
        #expect(!push.isReady)
        let registrations = server.count("POST /api/devices")
        gate.open()
        await slow.value
        #expect(session.principal?.eligibleContacts == [] && push.contacts.isEmpty && !push.isReady)
        #expect(push.contactCheck == .unavailable(.noneForAccount) && server.count("POST /api/devices") == registrations)
    }

    /// The same, with the delay in the second request of a refresh.
    @Test func lateContactListCannotRestoreOldContacts() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        let gate = Gate()
        server.hold("GET /api/contacts", gate)
        let asked = server.count("GET /api/contacts")
        let slow = Task { await session.refreshPaging() }
        await eventually("the slow request starts") { server.count("GET /api/contacts") == asked + 1 }
        server.hold("GET /api/contacts", nil)
        server.set("GET /api/contacts", 200, "[]")
        await session.refreshPaging()
        gate.open()
        await slow.value
        #expect(push.contacts.isEmpty && !push.isReady)
    }

    @Test func cancelledRefreshSaysNothingAboutTheServer() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        let gate = Gate()
        server.hold("GET /api/auth/me", gate)
        let asked = server.count("GET /api/auth/me")
        let refreshing = Task { await session.refreshPaging() }
        await eventually("the request starts") { server.count("GET /api/auth/me") == asked + 1 }
        refreshing.cancel()
        gate.open()
        await refreshing.value
        #expect(push.isReady && push.contactCheck == .loaded)
    }

    /// The registration alone proves nothing while nobody can say what became of the contact.
    @Test func readinessNeedsAConfirmedContact() async throws {
        let session = try await registered()
        let push = try #require(session.connected?.push)
        #expect(push.isReady)
        server.set("GET /api/contacts", 500, "")
        await push.refresh(principal: Principal(actor: "owner", scopes: [.admin], authMethod: "bearer"))
        guard case .registered = push.state else { Issue.record("\(push.state)"); return }
        #expect(push.contactCheck == .unavailable(.requestFailed) && !push.isReady && push.contactProblem != nil)
        #expect(await push.sendTest(critical: false).contains("nothing was sent"))
        #expect(await push.selectContact("owner") == false)

        await push.refresh(principal: nil)
        #expect(push.contactCheck == .unavailable(.requestFailed) && push.isWorthRetrying)
        server.set("GET /api/contacts", 200, "[]")
        await session.refreshPaging()
        #expect(push.contactCheck == .loaded && !push.isReady && push.contactProblem != nil) // an empty list is an answer
    }

    @Test func newContactIsNotReadyBeforeTheServerConfirmsIt() async throws {
        let session = try await signedInResponder(contacts: #"[{"id":"a","name":"A","push_enabled":true},{"id":"b","name":"B","push_enabled":true}]"#)
        let push = try #require(session.connected?.push)
        await push.selectContact("a")
        #expect(push.isReady)
        let gate = Gate()
        server.hold("POST /api/devices", gate)
        let registrations = server.count("POST /api/devices")
        let choosing = Task { await push.selectContact("b") }
        await eventually("the registration starts") { server.count("POST /api/devices") == registrations + 1 }
        #expect(push.contactID == "b" && !push.isReady)
        server.set("POST /api/devices", 400, #"{"error":"push_disabled"}"#)
        gate.open()
        _ = await choosing.value
        #expect(push.isReady) // answered before the change took effect
        await push.register()
        #expect(!push.isReady && push.state == .failed("Push is turned off for this contact on the server."))
    }

    @Test func pushToStartTokenSurvivesUntilSignInAndIsNeverBlanked() async throws {
        await session().didReceive(pushToStartToken: Data([0x0F])) // nobody is signed in yet
        let session = try await registered()
        #expect(server.body("POST /api/devices")?["push_to_start_token"] as? String == "0f")
        await session.didReceive(pushToStartToken: Data()) // blanks nothing
        #expect(defaults.string(forKey: "triage.push-to-start-token") == "0f")
    }

    @Test func pushToStartTokenIsSentOnceAndAgainWhenLost() async throws {
        await session().didReceive(pushToStartToken: Data([0x0F]))
        let session = try await signedIn()
        let push = try #require(session.connected?.push)
        func sent() -> String? { server.body("POST /api/devices")?["push_to_start_token"] as? String }

        // The server shows only the end of the token.
        server.set("POST /api/devices", 200, #"{"push_to_start_token":"***"}"#)
        await session.didReceive(deviceToken: Data([0xAB]))
        await session.refreshPaging()
        #expect(sent() == "0f")
        await push.register()
        #expect(sent() == nil) // unchanged, so the server keeps what it has
        await session.didReceive(pushToStartToken: Data([0x10]))
        #expect(sent() == "10")

        // The device was deleted on the server, so its new record has no token.
        server.set("POST /api/devices", 200, #"{"push_to_start_token":""}"#)
        let registrations = server.count("POST /api/devices")
        await push.register()
        #expect(sent() == "10" && server.count("POST /api/devices") == registrations + 2)
    }

    @Test func unknownPushToStartTokenIsLeftOut() async throws {
        _ = try await registered()
        let body = try #require(server.body("POST /api/devices"))
        #expect(body["push_to_start_token"] == nil)
    }

    @Test func criticalAlertsNeedTheEntitlement() async throws {
        let push = try #require(try await registered().connected?.push)
        #expect(push.isReady && !push.canTestCriticalAlerts)
        #expect(await push.sendTest(critical: true).contains("nothing was sent"))
        #expect(!server.calls.contains { $0.hasSuffix("/test-push") })

        let entitled = try #require(try await registered(critical: true).connected?.push)
        #expect(entitled.canTestCriticalAlerts)
        #expect(server.body("POST /api/devices")?["critical_alerts_enabled"] as? Bool == true)
    }

    @Test func mutedContactsCannotBeChosen() async throws {
        let push = try #require(try await registered().connected?.push)
        await push.selectContact("muted")
        #expect(push.contactID == "owner")

        // Turned off on the server later on.
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":false}]"#)
        await push.refresh(principal: Principal(actor: "owner", scopes: [.admin], authMethod: "bearer"))
        #expect(push.contactProblem != nil && !push.isReady)
    }

    @Test func testPushIsReportedHonestly() async throws {
        let push = try #require(try await registered().connected?.push)
        let route = "POST /api/devices/\(push.deviceID)/test-push"
        func result(_ status: Int, _ body: String) async -> String {
            server.set(route, status, body)
            return await push.sendTest(critical: false)
        }
        #expect(await result(200, #"{"channel":"IosPush","dry_run":false,"status":"Sent"}"#).hasPrefix("Sent."))
        #expect(await result(200, #"{"channel":"IosPush","dry_run":true,"status":"skipped_dry_run"}"#).hasPrefix("Nothing was sent"))
        #expect(await result(200, #"{"channel":"IosPush","status":"SkippedDryRun"}"#).hasPrefix("Nothing was sent"))
        #expect(await result(200, #"{"channel":"IosPush","status":"Pending"}"#).contains("didn’t confirm"))
        #expect(await result(400, #"{"error":"x","message":"No"}"#) == "No")
    }

    private static func idToken(nonce: String, key: P256.Signing.PrivateKey) throws -> String {
        let time = Date().timeIntervalSince1970.rounded()
        let claims: [String: Any] = [
            "iss": "https://auth.example.com", "sub": "user-1", "aud": "triage-ios", "nonce": nonce, "iat": time, "exp": time + 300,
        ]
        let signed = try [["alg": "ES256"], claims].map { try JSONSerialization.data(withJSONObject: $0).base64URLEncodedString() }.joined(separator: ".")
        return try "\(signed).\(key.signature(for: Data(signed.utf8)).rawRepresentation.base64URLEncodedString())"
    }

    @Test(arguments: [TokenExchangeMode.direct, .server])
    func completesSingleSignOn(mode: TokenExchangeMode) async throws {
        let key = P256.Signing.PrivateKey(), point = key.publicKey.rawRepresentation
        server.set("GET /jwks", 200, #"{"keys":[{"kty":"EC","crv":"P-256","x":"\#(point.prefix(32).base64URLEncodedString())","y":"\#(point.suffix(32).base64URLEncodedString())"}]}"#)
        server.set("GET /.well-known/openid-configuration", 200, #"{"issuer":"https://auth.example.com","authorization_endpoint":"https://auth.example.com/authorize","token_endpoint":"https://auth.example.com/token","jwks_uri":"https://auth.example.com/jwks"}"#)
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["IncidentsRead"],"auth_method":"oidc"}"#)
        let endpoint = mode == .server ? "POST /api/auth/oidc/exchange" : "POST /token"
        let credentials = InMemoryCredentialStore()
        let session = session(credentials)
        let config = OidcPublicConfig(enabled: true, issuerURL: "https://auth.example.com", clientID: "triage-ios", tokenExchangeMode: mode)
        var issued = ""
        func signIn(replayedNonce: String? = nil) async throws {
            try await session.signIn(server: home, oidc: config) { url, scheme in
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                func value(_ name: String) -> String { query.first { $0.name == name }?.value ?? "" }
                #expect(url.host() == "auth.example.com" && value("redirect_uri") == "triage://auth/callback")
                issued = try Self.idToken(nonce: replayedNonce ?? value("nonce"), key: key)
                server.set(endpoint, 200, #"{"access_token":"at","refresh_token":"rt","expires_in":300,"id_token":"\#(issued)"}"#)
                return URL(string: "\(scheme)://auth/callback?code=c&state=\(value("state"))")!
            }
        }
        await #expect(throws: OIDCError.invalidIDToken(.nonce)) { try await signIn(replayedNonce: "from another sign-in") }
        #expect(credentials.load() == nil && !server.calls.contains("GET /api/auth/me"))

        try await signIn()
        guard case .oidc(let tokens)? = credentials.load()?.credential else { Issue.record("not stored"); return }
        #expect(tokens.bearerToken == issued && tokens.issuer == "https://auth.example.com" && session.principal?.actor == "owner")
        #expect(tokens.exchangeMode == mode && server.count("POST /token") == (mode == .server ? 0 : 2))
        // The stored session belongs to this client, so it can use its own token.
        server.set("GET /api/incidents", 200, "[]")
        _ = try await session.api?.fetchIncidents()
        #expect(server.bearers == ["Bearer \(issued)"])
    }

    @Test func opensDeepLinks() {
        let session = session()
        session.open(TriageSession.deepLink(incidentID: "inc_1"))
        #expect(session.path == ["inc_1"])
        session.open(URL(string: "triage://auth/callback?code=x")!)
        session.open(URL(string: "https://incidents/inc_2")!)
        #expect(session.path == ["inc_1"])
    }

    // MARK: Durable sessions

    private func configureOIDCProvider(key: P256.Signing.PrivateKey) {
        let point = key.publicKey.rawRepresentation
        server.set("GET /jwks", 200, #"{"keys":[{"kty":"EC","crv":"P-256","x":"\#(point.prefix(32).base64URLEncodedString())","y":"\#(point.suffix(32).base64URLEncodedString())"}]}"#)
        server.set("GET /.well-known/openid-configuration", 200, #"{"issuer":"https://auth.example.com","authorization_endpoint":"https://auth.example.com/authorize","token_endpoint":"https://auth.example.com/token","jwks_uri":"https://auth.example.com/jwks"}"#)
    }

    private func oidcSignIn(
        _ session: TriageSession,
        key: P256.Signing.PrivateKey,
        mode: TokenExchangeMode = .server,
        replyJSON: @escaping (String) -> String
    ) async throws {
        let endpoint = mode == .server ? "POST /api/auth/oidc/exchange" : "POST /token"
        let config = OidcPublicConfig(enabled: true, issuerURL: "https://auth.example.com", clientID: "triage-ios", tokenExchangeMode: mode)
        try await session.signIn(server: home, oidc: config) { url, scheme in
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func value(_ name: String) -> String { query.first { $0.name == name }?.value ?? "" }
            let idToken = try Self.idToken(nonce: value("nonce"), key: key)
            server.set(endpoint, 200, replyJSON(idToken))
            return URL(string: "\(scheme)://auth/callback?code=c&state=\(value("state"))")!
        }
    }

    @Test(arguments: [TokenExchangeMode.server, .direct])
    func oidcSignInStoresSessionTokenWhenReturned(mode: TokenExchangeMode) async throws {
        let key = P256.Signing.PrivateKey()
        configureOIDCProvider(key: key)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let expiresMs = nowMs + 7 * 24 * 60 * 60 * 1000
        let absoluteMs = nowMs + 30 * 24 * 60 * 60 * 1000
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["IncidentsRead"],"auth_method":"session","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#)
        if mode == .direct {
            server.set("POST /api/auth/session", 200, #"{"session_token":"tsb_minted_\#(mode.rawValue)","expires_at_ms":\#(expiresMs),"absolute_expires_at_ms":\#(absoluteMs)}"#)
        }
        let credentials = InMemoryCredentialStore()
        let session = session(credentials)
        try await oidcSignIn(session, key: key, mode: mode) { idToken in
            if mode == .server {
                return #"{"id_token":"\#(idToken)","session_token":"tsb_minted_\#(mode.rawValue)","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
            return #"{"access_token":"at","refresh_token":"rt","expires_in":300,"id_token":"\#(idToken)"}"#
        }
        guard case .session(let tokens)? = credentials.load()?.credential else {
            Issue.record("expected .session credential")
            return
        }
        #expect(tokens.token == "tsb_minted_\(mode.rawValue)")
        #expect(tokens.issuer == "https://auth.example.com")
        #expect(tokens.absoluteExpiresAt == Date(timeIntervalSince1970: Double(absoluteMs) / 1000))
        #expect(session.sessionAbsoluteExpiresAt == Date(timeIntervalSince1970: Double(absoluteMs) / 1000))
        server.set("GET /api/incidents", 200, "[]")
        _ = try await session.api?.fetchIncidents()
        #expect(server.bearers(for: "GET /api/incidents") == ["Bearer tsb_minted_\(mode.rawValue)"])
    }

    @Test func cancelSwitchDiscardAndSignOutRevokeSessionTokens() async throws {
        let key = P256.Signing.PrivateKey()
        configureOIDCProvider(key: key)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let expiresMs = nowMs + 7 * 24 * 60 * 60 * 1000
        let absoluteMs = nowMs + 30 * 24 * 60 * 60 * 1000
        server.set("POST /api/auth/session/logout", 200, #"{"ok":true}"#)
        server.set("POST /api/devices", 200, "{}")
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true}]"#)
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session"}"#)

        let credentials = InMemoryCredentialStore()
        let session = session(credentials)
        try await oidcSignIn(session, key: key) { idToken in
            #"{"id_token":"\#(idToken)","session_token":"tsb_initial","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
        }
        await session.didReceive(deviceToken: Data([0xAB, 0xCD]))
        await session.refreshPaging()
        let oldDevice = try #require(session.connected?.push.deviceID)
        let removal = "DELETE /api/devices/\(oldDevice)"
        server.set(removal, 503, "")

        // 1. Switch that needs confirmation -> cancelSwitch revokes tsb_cancelled.
        become("second")
        await #expect(throws: AccountSwitchError.needsConfirmation) {
            try await oidcSignIn(session, key: key) { idToken in
                #"{"id_token":"\#(idToken)","session_token":"tsb_cancelled","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
        }
        session.cancelSwitch()
        await eventually("cancelled switch token is revoked") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_cancelled")
        }
        #expect(!server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_initial"))

        // 2. Starting a new sign-in discards an existing pendingSwitch and revokes its token.
        await #expect(throws: AccountSwitchError.needsConfirmation) {
            try await oidcSignIn(session, key: key) { idToken in
                #"{"id_token":"\#(idToken)","session_token":"tsb_discarded","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
        }
        await #expect(throws: AccountSwitchError.needsConfirmation) {
            try await oidcSignIn(session, key: key) { idToken in
                #"{"id_token":"\#(idToken)","session_token":"tsb_confirmed","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
        }
        await eventually("discarded pending switch token is revoked") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_discarded")
        }

        // 3. Confirming switch adopts tsb_confirmed and revokes previous tsb_initial.
        let pending = try #require(session.pendingSwitch)
        #expect(try await session.confirm(pending))
        await eventually("previous session token is revoked after switch") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_initial")
        }
        #expect(!server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_confirmed"))

        // 4. Abandoned sign-in where fetchMe fails revokes the newly minted session token.
        session.establishRetryDelays = [.milliseconds(1), .milliseconds(1), .milliseconds(1)]
        server.set("GET /api/auth/me", 503, "")
        await #expect(throws: (any Error).self) {
            try await oidcSignIn(session, key: key) { idToken in
                #"{"id_token":"\#(idToken)","session_token":"tsb_abandoned","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
        }
        await eventually("abandoned sign-in token is revoked") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_abandoned")
        }

        // 5. signOut clears Keychain and revokes tsb_confirmed via base transport.
        try await session.signOut(force: true)
        #expect(credentials.load() == nil)
        await eventually("signed-out session token is revoked") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_confirmed")
        }
    }

    @Test func durableSessionConfirmsTransient401AndClearsNeedsSignInOnRefresh() async throws {
        let now = Date()
        let initialExpires = now.addingTimeInterval(3600)
        let initialAbsolute = now.addingTimeInterval(20 * 24 * 60 * 60)
        let stored = StoredSession(
            server: home,
            credential: .session(SessionTokens(
                token: "tsb_durable", issuer: "https://auth.example.com",
                expiresAt: initialExpires, absoluteExpiresAt: initialAbsolute
            ))
        )
        let credentials = InMemoryCredentialStore(stored)
        let updatedExpiresMs = Int64(now.addingTimeInterval(7 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let updatedAbsoluteMs = Int64(now.addingTimeInterval(29 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session","session_expires_at_ms":\#(updatedExpiresMs),"session_absolute_expires_at_ms":\#(updatedAbsoluteMs)}"#)
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true}]"#)
        let session = session(credentials)
        let store = try #require(session.connected?.store)

        // Single transient 401 does not immediately flip needsSignIn.
        store.onUnauthenticated()
        store.onUnauthenticated() // deduplicated
        #expect(!session.needsSignIn)
        await eventually("confirmation fetchMe updates expiry and keeps session signed in") {
            session.sessionAbsoluteExpiresAt == Date(timeIntervalSince1970: Double(updatedAbsoluteMs) / 1000)
        }
        #expect(!session.needsSignIn)
        if case .session(let updated)? = credentials.load()?.credential {
            #expect(updated.expiresAt == Date(timeIntervalSince1970: Double(updatedExpiresMs) / 1000))
            #expect(updated.absoluteExpiresAt == Date(timeIntervalSince1970: Double(updatedAbsoluteMs) / 1000))
        } else {
            Issue.record("expected .session credential in vault")
        }

        // Confirmed 401 sets needsSignIn = true, then a succeeding refreshPaging clears it.
        server.set("GET /api/auth/me", 401, "{}")
        store.onUnauthenticated()
        await eventually("confirmed 401 sets needsSignIn") { session.needsSignIn }

        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session","session_expires_at_ms":\#(updatedExpiresMs),"session_absolute_expires_at_ms":\#(updatedAbsoluteMs)}"#)
        await session.refreshPaging()
        #expect(!session.needsSignIn)
    }

    @Test func transientIncident401ResumesStoreAfterMeRecovery() async throws {
        let now = Date()
        let expiresMs = Int64(now.addingTimeInterval(7 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let absoluteMs = Int64(now.addingTimeInterval(29 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let stored = StoredSession(
            server: home,
            credential: .session(SessionTokens(
                token: "tsb_resume", issuer: "https://auth.example.com",
                expiresAt: now.addingTimeInterval(3600),
                absoluteExpiresAt: now.addingTimeInterval(20 * 24 * 60 * 60)
            ))
        )
        let credentials = InMemoryCredentialStore(stored)
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true}]"#)
        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#)
        server.set("GET /api/incidents", 401, "{}")

        let session = session(credentials)
        let store = try #require(session.connected?.store)
        await store.run() // returns once reload hits 401
        #expect(store.accessProblem == .unauthenticated)

        // Delayed confirmation succeeds via /me -> clears accessProblem & increments restarts.
        server.set("GET /api/incidents", 200, "[]")
        await eventually("delayed confirmation resumes store after 401") {
            store.accessProblem == nil && store.restarts == 1
        }
        #expect(!session.needsSignIn)
        #expect(store.loadError == nil)

        // SSE 401 followed by confirmed /me 401, then refreshPaging recovery -> resumes same store.
        server.set("STREAM /events", 401, "{}")
        server.set("GET /api/auth/me", 401, "{}")
        await store.run()
        #expect(store.accessProblem == .unauthenticated)
        await eventually("confirmed SSE 401 sets needsSignIn") { session.needsSignIn }

        server.set("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#)
        await session.refreshPaging()
        #expect(!session.needsSignIn)
        #expect(store.accessProblem == nil)
        #expect(store.loadError == nil)
        #expect(store.restarts == 2)

        // A passing /me must NOT clear .forbidden on IncidentStore.
        server.set("GET /api/incidents", 403, #"{"error":"forbidden"}"#)
        await store.run()
        #expect(store.accessProblem == .forbidden)
        await session.refreshPaging()
        #expect(store.accessProblem == .forbidden)
        #expect(store.restarts == 2)
    }

    @Test func upgradeInFlightDuringSignOutStillRevokesMintedSession() async throws {
        let now = Date()
        let expiresMs = Int64(now.addingTimeInterval(7 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let absoluteMs = Int64(now.addingTimeInterval(20 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let oidcTokens = OIDCTokens(
            bearerToken: "id-token-race",
            refreshToken: "rt-race",
            expiresAt: now.addingTimeInterval(300),
            tokenEndpoint: URL(string: "https://auth.example.com/token")!,
            clientID: "triage-ios",
            issuer: "https://auth.example.com"
        )
        let credentials = InMemoryCredentialStore(StoredSession(server: home, credential: .oidc(oidcTokens)))
        let session = session(credentials)
        let gate = Gate()
        server.set("POST /api/auth/session", 200, #"{"session_token":"tsb_raced_upgrade","expires_at_ms":\#(expiresMs),"absolute_expires_at_ms":\#(absoluteMs)}"#)
        server.set("POST /api/auth/session/logout", 200, #"{"ok":true}"#)
        server.hold("POST /api/auth/session", gate)

        let upgradeTask = Task { await session.maybeUpgradeOIDCSession() }
        await eventually("upgrade request reached server") { server.count("POST /api/auth/session") == 1 }

        // Sign out invalidates connected.transport while createSession is still in flight.
        try await session.signOut(force: true)
        #expect(credentials.load() == nil)
        gate.open()
        await upgradeTask.value

        #expect(credentials.load() == nil)
        await eventually("raced upgrade session token is revoked via base transport") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_raced_upgrade")
        }
    }

    @Test func establishRetries503ForDurableSessionBeforeAdoptingOrRevoking() async throws {
        let key = P256.Signing.PrivateKey()
        configureOIDCProvider(key: key)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let expiresMs = nowMs + 7 * 24 * 60 * 60 * 1000
        let absoluteMs = nowMs + 30 * 24 * 60 * 60 * 1000
        server.set("POST /api/auth/session/logout", 200, #"{"ok":true}"#)
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true}]"#)

        let credentials = InMemoryCredentialStore()
        let session = session(credentials)
        #expect(session.establishRetryDelays == [.seconds(1), .seconds(2), .seconds(2)])

        let recordedDelays = OSAllocatedUnfairLock(initialState: [Duration]())
        session.establishSleep = { delay in
            recordedDelays.withLock { $0.append(delay) }
        }

        // 1. Two transient 503s followed by 200 succeeds without revoking the minted session.
        server.enqueue("GET /api/auth/me", 503, #"{"error":"unavailable","message":"lag"}"#)
        server.enqueue("GET /api/auth/me", 503, #"{"error":"unavailable","message":"lag"}"#)
        server.enqueue("GET /api/auth/me", 200, #"{"actor":"owner","scopes":["Admin"],"auth_method":"session"}"#)
        try await oidcSignIn(session, key: key) { idToken in
            #"{"id_token":"\#(idToken)","session_token":"tsb_retry_ok","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
        }
        #expect(server.count("GET /api/auth/me") == 3)
        #expect(recordedDelays.withLock { $0 } == [.seconds(1), .seconds(2)])
        #expect(!server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_retry_ok"))
        if case .session(let active)? = credentials.load()?.credential {
            #expect(active.token == "tsb_retry_ok")
        } else {
            Issue.record("expected .session credential after 503 retry success")
        }

        // 2. Four consecutive 503s exhaust retries (1 initial + 3 retries) and revoke the minted session.
        recordedDelays.withLock { $0.removeAll() }
        let beforeMeCount = server.count("GET /api/auth/me")
        server.set("GET /api/auth/me", 503, #"{"error":"unavailable","message":"still down"}"#)
        await #expect(throws: TriageAPIError.server(status: 503, code: "unavailable", message: "still down")) {
            try await oidcSignIn(session, key: key) { idToken in
                #"{"id_token":"\#(idToken)","session_token":"tsb_retry_fail","session_expires_at_ms":\#(expiresMs),"session_absolute_expires_at_ms":\#(absoluteMs)}"#
            }
        }
        #expect(server.count("GET /api/auth/me") - beforeMeCount == 4)
        #expect(recordedDelays.withLock { $0 } == [.seconds(1), .seconds(2), .seconds(2)])
        await eventually("exhausted 503 session token is revoked") {
            server.bearers(for: "POST /api/auth/session/logout").contains("Bearer tsb_retry_fail")
        }
    }

    @Test func maybeUpgradeOIDCSessionUpgradesOncePerToken() async throws {
        let now = Date()
        let oidcTokens = OIDCTokens(
            bearerToken: "id-token-fresh",
            refreshToken: "rt-1",
            expiresAt: now.addingTimeInterval(300),
            tokenEndpoint: URL(string: "https://auth.example.com/token")!,
            clientID: "triage-ios",
            issuer: "https://auth.example.com"
        )
        let credentials = InMemoryCredentialStore(StoredSession(server: home, credential: .oidc(oidcTokens)))
        let session = session(credentials)

        // Forbidden does not loop on repeated calls with the same token.
        server.set("POST /api/auth/session", 403, #"{"error":"forbidden","message":"nope"}"#)
        await session.maybeUpgradeOIDCSession()
        await session.maybeUpgradeOIDCSession()
        #expect(server.count("POST /api/auth/session") == 1)
        guard case .oidc? = credentials.load()?.credential else {
            Issue.record("expected .oidc credential to remain")
            return
        }

        // Fresh session with a new token upgrades cleanly.
        let expiresMs = Int64(now.addingTimeInterval(7 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let absoluteMs = Int64(now.addingTimeInterval(10 * 24 * 60 * 60).timeIntervalSince1970 * 1000)
        let otherTokens = OIDCTokens(
            bearerToken: "id-token-upgraded",
            refreshToken: "rt-2",
            expiresAt: now.addingTimeInterval(300),
            tokenEndpoint: URL(string: "https://auth.example.com/token")!,
            clientID: "triage-ios",
            issuer: "https://auth.example.com"
        )
        let upgradeCredentials = InMemoryCredentialStore(StoredSession(server: home, credential: .oidc(otherTokens)))
        let upgradeSession = self.session(upgradeCredentials)
        server.set("POST /api/auth/session", 200, #"{"session_token":"tsb_upgraded","expires_at_ms":\#(expiresMs),"absolute_expires_at_ms":\#(absoluteMs)}"#)
        await upgradeSession.maybeUpgradeOIDCSession()
        guard case .session(let upgraded)? = upgradeCredentials.load()?.credential else {
            Issue.record("expected upgraded .session credential")
            return
        }
        #expect(upgraded.token == "tsb_upgraded")
        #expect(upgradeSession.sessionAbsoluteExpiresAt == Date(timeIntervalSince1970: Double(absoluteMs) / 1000))
        #expect(upgradeSession.sessionExpiryWarningDays != nil)
    }

    @Test func sessionExpiryWarningDaysReportsWithinFourteenDays() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        func session(absoluteExpiresAt: Date) -> TriageSession {
            let stored = StoredSession(
                server: home,
                credential: .session(SessionTokens(
                    token: "tsb_test", issuer: "https://auth.example.com",
                    expiresAt: now.addingTimeInterval(3600),
                    absoluteExpiresAt: absoluteExpiresAt
                ))
            )
            return self.session(InMemoryCredentialStore(stored))
        }

        #expect(self.session(InMemoryCredentialStore()).sessionExpiryWarningDays(asOf: now) == nil)
        #expect(session(absoluteExpiresAt: now.addingTimeInterval(15 * 24 * 60 * 60)).sessionExpiryWarningDays(asOf: now) == nil)
        #expect(session(absoluteExpiresAt: now.addingTimeInterval(14 * 24 * 60 * 60)).sessionExpiryWarningDays(asOf: now) == 14)
        #expect(session(absoluteExpiresAt: now.addingTimeInterval(5.5 * 24 * 60 * 60)).sessionExpiryWarningDays(asOf: now) == 5)
        #expect(session(absoluteExpiresAt: now.addingTimeInterval(3_600)).sessionExpiryWarningDays(asOf: now) == 0)
        #expect(session(absoluteExpiresAt: now.addingTimeInterval(-3_600)).sessionExpiryWarningDays(asOf: now) == 0)
    }
}

@MainActor @Suite(.language("en")) struct TriageProfileSessionTests {
    private let server = FakeServer()
    private let defaults = UserDefaults(suiteName: "triage-profile-tests-\(UUID().uuidString)")!
    private let home = try! ServerConfiguration(userInput: "triage.example.com")

    private func session(_ credentials: InMemoryCredentialStore = .init()) -> TriageSession {
        TriageSession(
            credentials: credentials, transport: server,
            pushSystem: PushSystem(
                supportsCriticalAlerts: false,
                permissions: {
                    PushPermissions(isDetermined: true, isAllowed: true, timeSensitive: .enabled, criticalAlerts: .notSupported)
                },
                requestAuthorization: {}, requestDeviceToken: {}, stopNotifications: {}
            ),
            network: AlwaysOnline(), environment: .development, defaults: defaults
        )
    }

    private func profileJSON(
        ownerKey: String = "owner", actor: String = "owner", displayName: String,
        avatarDataURL: String = "", updatedAtMs: Int64
    ) -> String {
        #"{"owner_key":"\#(ownerKey)","actor":"\#(actor)","display_name":"\#(displayName)","avatar_data_url":"\#(avatarDataURL)","updated_at_ms":\#(updatedAtMs)}"#
    }

    private func meJSON(profile: String) -> String {
        "{\"actor\":\"owner\",\"scopes\":[\"Admin\"],\"auth_method\":\"bearer\",\"profile\":\(profile)}"
    }

    @Test func updateMyProfileUpdatesPrincipalCacheAndStoredSession() async throws {
        let credentials = InMemoryCredentialStore()
        let owner = profileJSON(displayName: "Owner", updatedAtMs: 100)
        let other = profileJSON(ownerKey: "other", actor: "other@example.com", displayName: "Other", updatedAtMs: 50)
        server.set("GET /api/auth/me", 200, meJSON(profile: owner))
        server.set("GET /api/contacts", 200, #"[{"id":"owner","name":"Primary responder","push_enabled":true}]"#)
        server.set("GET /api/profiles", 200, "[\(owner),\(other)]")
        let session = session(credentials)
        try await session.signIn(server: home, apiToken: "token")
        await session.refreshPaging()
        #expect(session.profiles.map(\.actor) == ["owner", "other@example.com"])
        #expect(session.myProfile?.displayName == "Owner")

        let avatar = "data:image/png;base64,iVBORw0KGgo="
        server.set("PUT /api/profile", 200, profileJSON(displayName: "Jane Rivera", avatarDataURL: avatar, updatedAtMs: 200))
        let saved = try await session.updateMyProfile(displayName: "  Jane Rivera  ", avatarDataURL: avatar, clearAvatar: false)
        #expect(saved.displayName == "Jane Rivera")
        let body = try #require(server.body("PUT /api/profile"))
        #expect(body["display_name"] as? String == "Jane Rivera")
        #expect(body["avatar_data_url"] as? String == avatar)
        #expect(body["clear_avatar"] == nil)
        #expect(session.principal?.profile?.displayName == "Jane Rivera")
        #expect(session.myProfile?.displayName == "Jane Rivera")
        #expect(session.profile(forActor: "owner")?.displayName == "Jane Rivera")
        #expect(session.profiles.map(\.displayName) == ["Jane Rivera", "Other"])
        #expect(credentials.load()?.profile?.displayName == "Jane Rivera")
        #expect(credentials.load()?.profile?.avatarDataURL == avatar)
        #expect(!session.needsSignIn)

        server.set("PUT /api/profile", 200, profileJSON(displayName: "Jane Rivera", updatedAtMs: 300))
        _ = try await session.updateMyProfile(displayName: "Jane Rivera", avatarDataURL: nil, clearAvatar: true)
        let clearBody = try #require(server.body("PUT /api/profile"))
        #expect(clearBody["clear_avatar"] as? Bool == true)
        #expect(clearBody["avatar_data_url"] == nil)
        #expect(session.principal?.profile?.avatarDataURL == "")
        #expect(session.myProfile?.avatarDataURL == "")
        #expect(credentials.load()?.profile?.avatarDataURL == "")
        #expect(session.profiles.count == 2)
    }

    @Test func profilesTolerateServersWithoutProfileRoutes() async throws {
        let credentials = InMemoryCredentialStore()
        let owner = profileJSON(displayName: "Owner", updatedAtMs: 1)
        server.set("GET /api/auth/me", 200, meJSON(profile: owner))
        server.set("GET /api/contacts", 200, "[]")
        // No /api/profile or /api/profiles routes: an older server answers 404.
        let session = session(credentials)
        try await session.signIn(server: home, apiToken: "token")
        await session.refreshPaging()
        #expect(session.connected != nil && !session.needsSignIn)
        #expect(server.count("GET /api/profiles") >= 1)
        #expect(session.profiles.map(\.displayName) == ["Owner"])
        #expect(session.myProfile?.displayName == "Owner")
        #expect(session.profile(forActor: "owner")?.displayName == "Owner")
        #expect(session.profile(forActor: "system:escalation") == nil)
        #expect(credentials.load()?.profile?.displayName == "Owner")
    }

    @Test func myProfileNeverFallsBackToAnotherUser() async throws {
        // A restored sign-in without a stored profile must not wear someone else's avatar from the directory.
        let restored = session(InMemoryCredentialStore(StoredSession(server: home, credential: .apiToken("token"))))
        #expect(restored.connected != nil && restored.principal == nil)
        let other = profileJSON(ownerKey: "other", actor: "other@example.com", displayName: "Other", updatedAtMs: 5)
        server.set("GET /api/profiles", 200, "[\(other)]")
        await restored.connected?.store.loadProfiles()
        #expect(restored.profiles.map(\.displayName) == ["Other"])
        #expect(restored.myProfile == nil)

        // Even with a known actor, a shared email local part is not proof of identity.
        server.set("GET /api/auth/me", 200, #"{"actor":"owner@example.com","email":"owner@example.com","scopes":["Admin"],"auth_method":"bearer"}"#)
        server.set("GET /api/contacts", 200, "[]")
        let decoy = profileJSON(
            ownerKey: "owner-elsewhere", actor: "owner@different.example", displayName: "Decoy", updatedAtMs: 6
        )
        server.set("GET /api/profiles", 200, "[\(other),\(decoy)]")
        let signedIn = session()
        try await signedIn.signIn(server: home, apiToken: "token")
        await signedIn.refreshPaging()
        #expect(signedIn.principal?.profile == nil)
        #expect(signedIn.profiles.map(\.displayName) == ["Other", "Decoy"])
        #expect(signedIn.myProfile == nil)

        // A profile stored with this sign-in is verified and remains usable before /api/auth/me answers.
        let stored = UserProfile(ownerKey: "owner", actor: "owner@example.com", displayName: "Stored Me", updatedAtMs: 3)
        let withStored = session(
            InMemoryCredentialStore(StoredSession(server: home, credential: .apiToken("token"), profile: stored))
        )
        server.set("GET /api/profiles", 200, "[\(other)]")
        await withStored.connected?.store.loadProfiles()
        #expect(withStored.profiles.contains(where: { $0.actor == "other@example.com" }))
        #expect(withStored.myProfile == stored)
    }

    @Test func changingProfileDuringTokenRefreshDoesNotEndTheSession() async throws {
        let oldProfile = UserProfile(ownerKey: "owner", actor: "owner", displayName: "Old Name", updatedAtMs: 10)
        let newProfile = UserProfile(
            ownerKey: "owner", actor: "owner", displayName: "New Name",
            avatarDataURL: "data:image/png;base64,AAAA", updatedAtMs: 20
        )
        let tokens = OIDCTokens(
            bearerToken: "stale", refreshToken: "rt", expiresAt: Date().addingTimeInterval(-60),
            tokenEndpoint: home.baseURL.appending(path: "api/auth/oidc/refresh"), exchangeMode: .server,
            clientID: "triage-ios", issuer: "https://auth.example.com"
        )
        let stored = StoredSession(server: home, sessionID: "s1", credential: .oidc(tokens), profile: oldProfile)
        let credentials = InMemoryCredentialStore(stored)
        let session = session(credentials)
        #expect(session.connected != nil && session.myProfile == oldProfile)

        server.refuse(bearer: "stale")
        let gate = Gate()
        server.hold("POST /api/auth/oidc/refresh", gate)
        server.set("POST /api/auth/oidc/refresh", 200, #"{"access_token":"fresh","refresh_token":"rt2","expires_in":300}"#)
        server.set(
            "GET /api/auth/me", 200,
            #"{"actor":"owner","scopes":["Admin"],"auth_method":"oidc","profile":{"owner_key":"owner","actor":"owner","display_name":"New Name","avatar_data_url":"data:image/png;base64,AAAA","updated_at_ms":20}}"#
        )
        server.set("GET /api/contacts", 200, "[]")
        server.set("GET /api/profiles", 200, "[]")

        let refreshing = Task { await session.refreshPaging() }
        await eventually("the refresh starts") { server.count("POST /api/auth/oidc/refresh") == 1 }
        // A profile save lands while the token refresh is in flight.
        var during = try #require(credentials.load())
        during.profile = newProfile
        credentials.save(during)
        gate.open()
        await refreshing.value

        #expect(!session.needsSignIn)
        let now = try #require(credentials.load())
        #expect(now.profile == newProfile)
        guard case .oidc(let fresh) = now.credential else { Issue.record("credential was not refreshed"); return }
        #expect(fresh.bearerToken == "fresh")
        #expect(session.principal?.profile?.displayName == "New Name")
        #expect(session.myProfile?.displayName == "New Name")
        #expect(session.profiles.map(\.displayName) == ["New Name"])
        #expect(server.bearers.contains("Bearer fresh"))
    }
}

@MainActor @Suite(.language("en")) struct IncidentStoreProfileTests {
    @Test func loadsProfilesAndKeepsTheNewerUpdate() async throws {
        let server = FakeServer()
        let store = try makeStore(server)
        await store.loadProfiles() // 404 is quiet
        #expect(store.profiles.isEmpty)

        let owner = #"{"owner_key":"owner","actor":"owner","display_name":"Owner","updated_at_ms":10}"#
        let other = #"{"owner_key":"other","actor":"other@example.com","display_name":"Other","updated_at_ms":5}"#
        server.set("GET /api/profiles", 200, "[\(owner),\(other)]")
        await store.loadProfiles()
        #expect(store.profiles.map(\.displayName) == ["Owner", "Other"])

        store.upsertProfile(UserProfile(ownerKey: "owner", actor: "owner", displayName: "New Name", updatedAtMs: 20))
        #expect(store.profiles.map(\.displayName) == ["New Name", "Other"])
        // A stale list never overwrites the newer local profile.
        await store.loadProfiles()
        #expect(store.profiles.map(\.displayName) == ["New Name", "Other"])

        server.set("GET /api/profiles", 500, "")
        await store.loadProfiles()
        #expect(store.profiles.map(\.displayName) == ["New Name", "Other"])
    }
}

@MainActor @Suite(.language("en")) struct PresentationTests {
    @Test func formatsCountdown() {
        #expect(EscalationCard.clock(179.2) == "3:00")
        #expect(EscalationCard.clock(9) == "0:09")
        #expect(EscalationCard.clock(3661) == "1:01:01")
    }

    @Test func speaksBothLanguages() {
        let expected = [
            "en": ["Needs response", "Critical", "Responder", "My incidents", "Step 1: SMS failed"],
            "pl": ["Wymaga reakcji", "Krytyczny", "Dyżurny", "Moje incydenty", "Krok 1: SMS – błąd"],
        ]
        // A step index no server should send, which must not crash either.
        let step = IncidentEvent(id: "1", incidentID: "i", eventType: "escalation_step_executed", actor: "a", message: "raw", payloadJSON: #"{"step_index":\#(Int.min),"channel":"hardware_sms","failed":true}"#, createdAtMs: 0)
        for (language, texts) in expected {
            Localization.$override.withValue(language) {
                #expect([
                    IncidentStatus.new.label, IncidentSeverity.critical.label, PrincipalRole.responder.label, IncidentScope.mine.label,
                    TimelineSection.style(step).title,
                ] == texts)
            }
        }
    }

    @Test func describesTimelineEvents() {
        let step = IncidentEvent(id: "1", incidentID: "i", eventType: "escalation_step_executed", actor: "system:escalation", message: "raw", payloadJSON: #"{"step_index":1,"channel":"hardware_sms","failed":true}"#, createdAtMs: 0)
        #expect(TimelineSection.style(step).title == "Step 2: SMS failed")
        let alarm = IncidentEvent(id: "2", incidentID: "i", eventType: "incident_false_alarm", actor: "owner", message: "Marked as false alarm by owner: Courier", createdAtMs: 0)
        #expect(TimelineSection.style(alarm).detail == "Courier")
        let camJoined = IncidentEvent(id: "3", incidentID: "i", eventType: "signal_camera_detected", actor: "source:frigate", message: "Person detected on driveway", payloadJSON: #"{"attributes":{"camera":"driveway"}}"#, createdAtMs: 1000)
        #expect(TimelineSection.style(camJoined).title == "Also detected on driveway")
        // Legacy partial clear with raw detection ID still renders cleanly by camera
        let legacyClear = IncidentEvent(id: "4", incidentID: "i", eventType: "signal_clear_partial", actor: "source:frigate", message: "Detection 179844-abc ended; other correlated detections remain active", payloadJSON: #"{"attributes":{"camera":"front_door"}}"#, createdAtMs: 2000)
        #expect(TimelineSection.style(legacyClear).title == "front_door went quiet")
        let silence = IncidentEvent(id: "5", incidentID: "i", eventType: "alertmanager_silence_created", actor: "owner", message: "Created Alertmanager silence sil-abc for 7200s", createdAtMs: 3000)
        #expect(TimelineSection.style(silence).title.contains("Silenced in Alertmanager for "))
        #expect(!TimelineSection.style(silence).title.contains("sil-abc"))
        #expect(TimelineSection.actor("source:frigate") == "Frigate" && TimelineSection.actor("owner") == "owner")
    }

    @Test func describesSMSDeliveryEventsWithoutRawNumbers() {
        let confirmed = IncidentEvent(
            id: "1", incidentID: "i", eventType: "sms_delivery_confirmed", actor: "system:hardware_sms",
            message: "SMS delivered to +15550100001",
            payloadJSON: #"{"destination":"+15550100001","masked_destination":"••• 001"}"#, createdAtMs: 0
        )
        let confirmedStyle = TimelineSection.style(confirmed)
        #expect(confirmedStyle.title == "SMS to ••• 001 delivered")
        #expect(confirmedStyle.detail == nil)
        #expect(confirmedStyle.symbol == "checkmark.circle.fill")
        #expect(confirmedStyle.tint == TriageTheme.positive)
        #expect(!confirmedStyle.title.contains("15550100001"))

        let confirmedFallback = IncidentEvent(
            id: "2", incidentID: "i", eventType: "sms_delivery_confirmed", actor: "system:hardware_sms",
            message: "SMS delivered to +15550100001", payloadJSON: #"{"destination":"+15550100001"}"#, createdAtMs: 0
        )
        let confirmedFallbackStyle = TimelineSection.style(confirmedFallback)
        #expect(confirmedFallbackStyle.title == "SMS delivered")
        #expect(!confirmedFallbackStyle.title.contains("1555"))

        let failed = IncidentEvent(
            id: "3", incidentID: "i", eventType: "sms_delivery_failed", actor: "system:hardware_sms",
            message: "SMS delivery failed for +15550100001 (GSM TP-ST 0x46)",
            payloadJSON: #"{"destination":"+15550100001","masked_destination":"••• 001","error":"GSM TP-ST 0x46"}"#, createdAtMs: 0
        )
        let failedStyle = TimelineSection.style(failed)
        #expect(failedStyle.title == "SMS to ••• 001 failed")
        #expect(failedStyle.detail == "GSM TP-ST 0x46")
        #expect(failedStyle.symbol == "xmark.circle.fill")
        #expect(failedStyle.tint == TriageTheme.accentText)
        #expect(!failedStyle.title.contains("15550100001"))

        let failedFallback = IncidentEvent(
            id: "4", incidentID: "i", eventType: "sms_delivery_failed", actor: "system:hardware_sms",
            message: "SMS delivery failed for +15550100001 (GSM TP-ST 0x46)",
            payloadJSON: #"{"destination":"+15550100001"}"#, createdAtMs: 0
        )
        let failedFallbackStyle = TimelineSection.style(failedFallback)
        #expect(failedFallbackStyle.title == "SMS delivery failed")
        #expect(!failedFallbackStyle.title.contains("1555"))
    }

    @Test func groupsConsecutiveRoutineSignalUpdates() {
        let events = [
            IncidentEvent(id: "1", incidentID: "i", eventType: "incident_created", actor: "source:frigate", message: "Person", createdAtMs: 1000),
            IncidentEvent(id: "2", incidentID: "i", eventType: "signal_update", actor: "source:frigate", message: "Person", payloadJSON: #"{"attributes":{"camera":"cam1"}}"#, createdAtMs: 2000),
            IncidentEvent(id: "3", incidentID: "i", eventType: "signal_update", actor: "source:frigate", message: "Person", payloadJSON: #"{"attributes":{"camera":"cam2"}}"#, createdAtMs: 3000),
            IncidentEvent(id: "4", incidentID: "i", eventType: "signal_clear_partial", actor: "source:frigate", message: "cam1 went quiet", payloadJSON: #"{"attributes":{"camera":"cam1"}}"#, createdAtMs: 4000),
            IncidentEvent(id: "5", incidentID: "i", eventType: "signal_clear_quiet", actor: "source:frigate", message: "Quiet", createdAtMs: 5000),
        ]
        let rows = TimelineSection.groupedRows(from: events)
        #expect(rows.count == 4)
        if case .group(_, let kind, let actor, let cameras, let grouped) = rows[1] {
            #expect(kind == .updates)
            #expect(actor == "source:frigate")
            #expect(cameras == ["cam1", "cam2"])
            #expect(grouped.count == 2)
        } else {
            Issue.record("Expected consecutive signal_update events to collapse into a group")
        }
    }

    @Test func resolvesPeopleForTimelineRows() {
        let profile = UserProfile(ownerKey: "owner", actor: "owner", displayName: "Jane Rivera", updatedAtMs: 1)
        #expect(TimelineSection.isHumanActor("owner") && TimelineSection.isHumanActor("sam@example.com"))
        #expect(!TimelineSection.isHumanActor("system:escalation") && !TimelineSection.isHumanActor("source:frigate"))
        #expect(TimelineSection.person(for: "owner", profiles: [profile])?.name == "Jane Rivera")
        #expect(TimelineSection.person(for: "stranger", profiles: [profile])?.name == "stranger")
        #expect(TimelineSection.person(for: "system:escalation", profiles: [profile]) == nil)
        #expect(UserProfile(ownerKey: "o", actor: "handle", displayName: "  ").shownName == "handle")
    }
}
