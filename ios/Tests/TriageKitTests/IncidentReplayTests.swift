import Foundation
import Testing
@testable import TriageKit

@Suite struct IncidentReplayTests {
    static let nodeLoss = #"""
    {"scenario":"node_loss","from_ms":1000,"until_ms":601000,"truncated":false,"alert_count":3,"incident_count":2,"initial_pages":2,"repeat_pages":1,"missed_criticals":0,"false_merges":0,
     "groups":[{"id":"a","title":"Node down","severity":"Critical","status":"New","root":"node-1","opened_at_ms":1000,"alert_count":2,"active_count":1,"reason":"First failure"},
               {"id":"c","title":"Slow queries","severity":"Severe","status":"Acked","root":"db","opened_at_ms":9000,"alert_count":1,"active_count":1,"reason":""}],
     "alerts":[{"id":"b","group_id":"a","title":"Pod down","severity":"High","resource":"pod-1","node":"node-1","active":true,"started_at_ms":5000,"reason":"Same node","suggested_group_id":null},
               {"id":"a","group_id":"a","title":"Node down","severity":"Critical","resource":"node-1","node":"node-1","active":false,"started_at_ms":1000,"reason":"Root","suggested_group_id":null},
               {"id":"c","group_id":"c","title":"Slow queries","severity":"Warning","resource":"db","node":"","active":true,"started_at_ms":9000,"reason":"No link","suggested_group_id":"a"}],
     "pages":[{"group_id":"a","at_ms":301000,"reason":"Not acknowledged","severity":"Critical","repeat":true},
              {"group_id":"a","at_ms":1000,"reason":"New incident","severity":"Critical","repeat":false},
              {"group_id":"c","at_ms":9000,"reason":"New incident","severity":"High","repeat":false}]}
    """#
    static let emptyHistory = #"{"scenario":"history","from_ms":0,"until_ms":86400000,"truncated":true,"alert_count":0,"incident_count":0,"initial_pages":0,"repeat_pages":0,"missed_criticals":null,"false_merges":null,"groups":[],"alerts":[],"pages":[]}"#

    private func body(_ request: URLRequest) throws -> [String: Any] {
        let data = try #require(request.httpBody)
        return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @Test func decodesAndRelatesGroupsAlertsAndPages() throws {
        let replay: IncidentReplay = try decode(Self.nodeLoss)
        let (node, database) = (replay.groups[0], replay.groups[1])
        #expect(!replay.isHistory && replay.missedCriticals == 0 && replay.falseMerges == 0)
        #expect(replay.alerts(in: node).map(\.id) == ["a", "b"]) // oldest first
        #expect(replay.suggestions(for: node).map(\.id) == ["c"] && replay.suggestions(for: database).isEmpty)
        #expect(replay.pages(for: node).map(\.repeat) == [false, true])
        #expect(replay.group(id: "c") == database && replay.group(id: "x") == nil)
        #expect(database.severity == .unknown && database.status == .acked) // a newer server must not blank the screen
    }

    @Test func decodesWhatNewerServersAdd() throws {
        let old: IncidentReplay = try decode(Self.nodeLoss)
        #expect(old.timeline == nil && old.changes(in: old.groups[0]).isEmpty && old.alerts[0].initialSeverity == nil && old.pages[0].alertID == nil)
        let new: IncidentReplay = try decode(Self.nodeLoss
            .replacing(#""reason":"Same node""#, with: #""initial_severity":"Warning","reason":"Same node""#)
            .replacing(#""at_ms":301000"#, with: #""alert_id":"b","at_ms":301000"#)
            .replacing(#""pages":["#, with: #""overrides":[],"timeline":[{"at_ms":7000,"group_id":"a","alert_id":"b","kind":"severity","severity":"High"},{"at_ms":6000,"group_id":"a","alert_id":"a","kind":"ack","severity":"Critical"},{"at_ms":8000,"group_id":"a","alert_id":"a","kind":"teleport","severity":"Critical"}],"pages":["#))
        #expect(new.alerts[0].initialSeverity == .warning && new.alerts[0].severity == .high && new.pages[0].alertID == "b")
        #expect(new.changes(in: new.groups[0]).map(\.kind) == [.acknowledged, .severity, .other("teleport")])
    }

    @Test func historyHasNoKnownAnswer() throws {
        let replay: IncidentReplay = try decode(Self.emptyHistory)
        #expect(replay.isHistory && replay.truncated && replay.missedCriticals == nil && replay.falseMerges == nil)
    }

    @Test func asksForTheDefaultWindowWithoutAnIdempotencyKey() async throws {
        let transport = MockTransport([.json(200, Self.emptyHistory)])
        _ = try await makeClient(transport).replayIntelligence(.history)
        let request = try #require(transport.requests.first)
        #expect(request.httpMethod == "POST" && request.url?.path == "/api/ops/intelligence_replay")
        #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        #expect(try body(request) as NSDictionary == ["scenario": "history"])
    }

    @Test func longerPeriodsSendAWindowOfAtMostSevenDays() async throws {
        let transport = MockTransport([.json(200, Self.emptyHistory), .json(200, Self.nodeLoss)])
        let client = try makeClient(transport), now = Date(epochMilliseconds: 1_800_000_000_000)
        _ = try await client.replayIntelligence(.history, period: .week, now: now)
        _ = try await client.replayIntelligence(.nodeLoss, period: .week, now: now)
        #expect(try body(transport.requests[0]) as NSDictionary == [
            "scenario": "history", "from_ms": 1_800_000_000_000 - 604_800_000, "until_ms": 1_800_000_000_000,
        ])
        #expect(try body(transport.requests[1]) as NSDictionary == ["scenario": "node_loss"]) // a window is for history only
    }

    @Test func scenariosUseTheServersNames() {
        #expect(ReplayScenario.allCases.map(\.rawValue) == ["history", "node_loss", "missing_topology", "independent_critical", "impact_change"])
    }
}
