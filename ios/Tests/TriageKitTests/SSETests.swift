import Foundation
import Testing
@testable import TriageKit

@Suite struct SSEParserTests {
    @Test func parsesMultipleFrames() throws {
        var parser = SSEParser()
        let frames = try parser.feed("event: a\nid: 1\ndata: one\n\n: comment\n\nevent: b\ndata: two\n\n")
        #expect(frames == [SSEFrame(event: "a", id: "1", data: "one"), SSEFrame(event: "b", id: "1", data: "two")])
    }

    @Test func joinsMultiLineData() throws {
        var parser = SSEParser()
        #expect(try parser.feed("data: {\ndata:  \"a\": 1\ndata\ndata: }\n\n") == [SSEFrame(data: "{\n \"a\": 1\n\n}")])
    }

    /// The result must not depend on where the network splits the bytes.
    @Test(arguments: ["\n", "\r\n", "\r"])
    func everyChunkSizeGivesSameFrames(newline: String) throws {
        let text = ["event: incident.note", "id: 7", "data: zażółć 🚨", "data: second", "", "retry: 2500", "data: next", "", ""]
            .joined(separator: newline)
        let bytes = Array(text.utf8)
        let expected = [
            SSEFrame(event: "incident.note", id: "7", data: "zażółć 🚨\nsecond"), SSEFrame(id: "7", data: "next"),
        ]
        for size in 1...bytes.count {
            var parser = SSEParser()
            var frames: [SSEFrame] = []
            for start in stride(from: 0, to: bytes.count, by: size) {
                frames += try parser.feed(bytes[start..<min(start + size, bytes.count)])
            }
            #expect(frames == expected, "chunk size \(size)")
            #expect(parser.retryDelay == .milliseconds(2500))
        }
    }

    @Test func ignoresIncompleteAndEmptyFrames() throws {
        var parser = SSEParser()
        #expect(try parser.feed("event: only-name\n\ndata: pending\n").isEmpty)
        #expect(try parser.feed("\n") == [SSEFrame(data: "pending")])
    }

    @Test func stripsByteOrderMarkAndRejectsNullID() throws {
        var parser = SSEParser(lastEventID: "keep")
        #expect(try parser.feed("\u{FEFF}data: x\nid: a\u{0}b\n\n") == [SSEFrame(id: "keep", data: "x")])
    }

    @Test func refusesEventsWithoutAnEnd() throws {
        let limit = SSEParser.maximumEventSize
        func feed(_ piece: String, total: Int) throws {
            var parser = SSEParser()
            for _ in 0..<(total / piece.utf8.count) { _ = try parser.feed(piece) }
        }
        let text = String(repeating: "x", count: 1023)
        #expect(throws: SSEParser.EventTooLargeError.self) { try feed(text, total: limit + 2048) } // one endless line
        #expect(throws: SSEParser.EventTooLargeError.self) { try feed("data: \(text)\n", total: limit * 2) } // no blank line
        #expect(throws: SSEParser.EventTooLargeError.self) { try feed("data\n", total: limit) } // many empty ones
        // Neither a long-lived stream nor long comments add up.
        try feed("data: \(text)\n\n", total: limit * 3)
        try feed(": \(text)\n", total: limit * 3)

        var parser = SSEParser()
        let large = String(repeating: "y", count: limit - 6)
        #expect(try parser.feed("data: \(large)\n\n").first?.data.utf8.count == limit - 6)
    }
}

@Suite struct LiveEventTests {
    @Test func decodesEveryEventType() throws {
        let incident: Incident = try decode(Fixtures.ackedIncident)
        let note: IncidentEvent = try decode(Fixtures.note)
        func event(_ name: String, _ data: String) -> TriageLiveEvent { TriageLiveEvent(frame: SSEFrame(event: name, data: data)) }

        #expect(event("incident.created", Fixtures.ackedIncident) == .incidentCreated(incident))
        #expect(event("incident.updated", Fixtures.ackedIncident) == .incidentUpdated(incident))
        #expect(event("incident.acked", Fixtures.ackedIncident) == .incidentAcked(incident))
        #expect(event("incident.false_alarm", Fixtures.ackedIncident) == .incidentFalseAlarm(incident))
        #expect(event("incident.resolved", Fixtures.ackedIncident) == .incidentResolved(incident))
        #expect(event("incident.note", Fixtures.note) == .incidentNote(note))
        #expect(event("incident.cancel_dispatched", Fixtures.note) == .cancelDispatched(note))
        #expect(event("escalation.step", Fixtures.step).incidentID == "inc_1798392250822_9")
        #expect(event("incident.acked", "not json") == .unknown(name: "incident.acked"))
        #expect(event("future.event", "{}") == .unknown(name: "future.event"))
    }
}

@Suite struct SSEClientTests {
    private let noDelay = SSEBackoff(base: .zero, jitter: { 0 })

    private func collect(_ transport: MockTransport) async throws -> [SSEUpdate] {
        let client = SSEClient(api: try makeClient(transport), backoff: noDelay)
        var updates: [SSEUpdate] = []
        for await update in client.updates() { updates.append(update) }
        return updates
    }

    @Test func reconnectsWithLastEventID() async throws {
        let transport = MockTransport([
            .stream(200, ["event: incident.note\nid: sse_1\nda", "ta: \(Fixtures.note)\n\n"]),
            .stream(200, []),
            .json(401, "{}"),
        ])
        let updates = try await collect(transport)
        #expect(updates == [
            .connecting, .connected, .event(.incidentNote(try decode(Fixtures.note))), .disconnected(retryIn: .zero),
            .connecting, .connected, .disconnected(retryIn: .zero),
            .connecting, .unauthenticated,
        ])
        #expect(transport.requests.map { $0.value(forHTTPHeaderField: "Last-Event-ID") } == [nil, "sse_1", "sse_1"])
        #expect(transport.requests[0].url?.path == "/events")
        #expect(transport.requests[0].value(forHTTPHeaderField: "Accept") == "text/event-stream")
    }

    @Test func heartbeatsAreNotIncidentEvents() async throws {
        let transport = MockTransport([.stream(200, ["event: heartbeat\ndata: {}\n\n"]), .json(401, "{}")])
        #expect(try await collect(transport) == [
            .connecting, .connected, .heartbeat, .disconnected(retryIn: .zero), .connecting, .unauthenticated,
        ])
    }

    /// Reconnecting makes the app refetch, so nothing the oversized event said is lost.
    @Test func oversizedEventReconnects() async throws {
        let transport = MockTransport([
            .stream(200, ["event: heartbeat\ndata: {}\nid: 7\n\n", String(repeating: "x", count: SSEParser.maximumEventSize + 1)]),
            .stream(200, []), .json(401, "{}"),
        ])
        #expect(try await collect(transport) == [
            .connecting, .connected, .heartbeat, .disconnected(retryIn: .zero),
            .connecting, .connected, .disconnected(retryIn: .zero), .connecting, .unauthenticated,
        ])
        #expect(transport.requests[1].value(forHTTPHeaderField: "Last-Event-ID") == "7")
    }

    /// A consumer that falls behind loses the oldest updates, is told so, and still learns how it ended.
    @Test(arguments: 100..<230) func boundsTheBacklogAndReportsTheLoss(count: Int) async throws {
        let transport = MockTransport([.stream(200, Array(repeating: "event: heartbeat\ndata: {}\n\n", count: count)), .json(401, "{}")])
        let updates = SSEClient(api: try makeClient(transport), backoff: noDelay).updates()
        for _ in 0..<1000 where transport.requests.count < 2 { try await Task.sleep(for: .milliseconds(2)) }
        try await Task.sleep(for: .milliseconds(50))
        var received: [SSEUpdate] = []
        for await update in updates { received.append(update) }
        #expect(received.count == SSEClient.maximumBacklog)
        #expect(received.count { $0 == .overflowed } == 1 && received.contains(.unauthenticated))
    }

    @Test func forbiddenStopsReconnecting() async throws {
        let transport = MockTransport([.json(403, #"{"error":"forbidden"}"#), .stream(200, [])])
        #expect(try await collect(transport) == [.connecting, .forbidden])
        #expect(transport.requests.count == 1)
    }

    /// Only a delivered frame resets the backoff; neither a timeout nor an accepted connection does.
    @Test func backsOffUntilTheStreamProvesHealthy() async throws {
        let transport = MockTransport([
            .failure(.timedOut), .failure(.cannotConnectToHost), .stream(200, [], then: .timedOut),
            .stream(200, ["event: heartbeat\ndata: {}\n\n"], then: .timedOut), .json(401, "{}"),
        ])
        let client = SSEClient(api: try makeClient(transport), backoff: SSEBackoff(base: .milliseconds(1), jitter: { 1 }))
        var delays: [Duration] = []
        for await case .disconnected(let delay) in client.updates() { delays.append(delay) }
        #expect(delays == [.milliseconds(1), .milliseconds(2), .milliseconds(4), .milliseconds(1)])
    }

    @Test func backoffGrowsAndIsCapped() {
        let backoff = SSEBackoff(jitter: { 1 })
        #expect((0..<7).map { backoff.delay(attempt: $0) } == [1, 2, 4, 8, 16, 30, 30].map { .seconds($0) })
        #expect(backoff.delay(attempt: 0, serverRetry: .seconds(3)) == .seconds(3))
        #expect(SSEBackoff(jitter: { 0 }).delay(attempt: 0) == .milliseconds(500))
    }
}
