import Foundation
import Testing
@testable import TriageKit
@testable import TriageUI

/// Answers replays by scenario, and holds some of them back.
private final class ReplayServer: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var log: [String] = []
    private var failure: (Int, String)?
    private var held: Set<String> = []

    var calls: [String] { lock.withLock { log } }
    func fail(_ status: Int, _ code: String) { lock.withLock { failure = (status, #"{"error":"\#(code)","message":"No"}"#) } }
    func recover() { lock.withLock { failure = nil } }
    func hold(_ scenario: ReplayScenario) { lock.withLock { _ = held.insert(scenario.rawValue) } }
    func release() { lock.withLock { held = [] } }

    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
        let sent = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
        let scenario = sent?["scenario"] as? String ?? ""
        let failure = lock.withLock {
            log.append("\(request.httpMethod ?? "") \(request.url!.path) \(scenario)")
            return self.failure
        }
        while lock.withLock({ held.contains(scenario) }) { try await Task.sleep(for: .milliseconds(2)) }
        let ok = #"{"scenario":"\#(scenario)","from_ms":1000,"until_ms":2000,"truncated":false,"alert_count":0,"incident_count":0,"initial_pages":0,"repeat_pages":0,"missed_criticals":null,"false_merges":null,"groups":[],"alerts":[],"pages":[]}"#
        let (status, body) = failure ?? (200, ok)
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.cannotConnectToHost) }
}

@MainActor @Suite(.timeLimit(.minutes(1)), .language("en")) struct IncidentReplayModelTests {
    private let server = ReplayServer()

    private func model() throws -> IncidentReplayModel {
        IncidentReplayModel(api: TriageAPIClient(
            server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider("t"), transport: server
        ))
    }

    /// Shadow mode: the replay operation is the only thing this screen ever asks the server for.
    @Test func onlyEverReplays() async throws {
        let model = try model()
        for scenario in ReplayScenario.allCases {
            model.selection.scenario = scenario
            await model.load()
            #expect(model.replay?.scenario == scenario.rawValue && model.error == nil && !model.isLoading)
        }
        #expect(server.calls == ReplayScenario.allCases.map { "POST /api/ops/intelligence_replay \($0.rawValue)" })
    }

    @Test func anotherSelectionClearsOldNumbersAndIgnoresLateAnswers() async throws {
        let model = try model()
        await model.load()
        #expect(model.replay != nil)
        server.hold(.nodeLoss)
        model.selection.scenario = .nodeLoss
        #expect(model.replay == nil)
        let late = Task { await model.load() }
        while server.calls.count < 2 { await Task.yield() }
        model.selection.scenario = .impactChange
        await model.load()
        server.release()
        await late.value
        #expect(model.replay?.scenario == "impact_change" && !model.isLoading)
    }

    @Test func failuresAreExplainedAndCanBeRetried() async throws {
        let model = try model()
        server.fail(404, "unknown_operation")
        await model.load()
        #expect(model.error == "This server doesn’t support replays yet." && model.replay == nil && !model.isLoading && model.remedy == .none)
        server.fail(403, "forbidden")
        await model.load()
        #expect(model.error == "Your account doesn’t have permission to do that." && model.remedy == .none)
        server.fail(401, "unauthorized")
        await model.load()
        #expect(model.error != nil && model.remedy == .signIn) // asking again cannot help
        server.fail(400, "invalid")
        await model.load()
        #expect(model.remedy == .retry)
        server.recover()
        await model.load()
        #expect(model.error == nil && model.replay != nil)
    }

    @Test func closingTheScreenIsNotAFailure() async throws {
        let model = try model()
        server.hold(.history)
        let load = Task { await model.load() }
        while server.calls.isEmpty { await Task.yield() }
        load.cancel()
        await load.value
        #expect(model.error == nil && !model.isLoading)
    }
}

@Suite(.language("en")) struct ReplayWordingTests {
    private func replay(_ scenario: ReplayScenario) -> IncidentReplay {
        IncidentReplay(
            scenario: scenario.rawValue, fromMs: 60_000, untilMs: 600_000, truncated: false, alertCount: 0, incidentCount: 0,
            initialPages: 0, repeatPages: 0, missedCriticals: nil, falseMerges: nil, groups: [], alerts: [], pages: []
        )
    }

    @Test func madeUpOutagesHaveNoDates() {
        #expect(ReplayTime.moment(60_000, in: replay(.nodeLoss)) == "At the start")
        #expect(ReplayTime.moment(360_000, in: replay(.nodeLoss)) == "5 min after the start")
        #expect(ReplayTime.moment(360_000, in: replay(.history)).contains("1970") == false)
        #expect(ReplayTime.moment(360_000, in: replay(.history)).contains("Jan"))
    }

    /// Past midnight a time of day alone would point to the wrong day.
    @Test func laterDaysAreNamed() {
        let history = replay(.history), noon: Int64 = 43_200_000, twoDays: Int64 = 172_800_000
        #expect(!ReplayTime.clock(noon + 60_000, in: history, since: noon).contains("Jan"))
        #expect(ReplayTime.clock(noon + twoDays, in: history, since: noon).contains("Jan"))
    }

    @Test(.language("pl")) func speaksPolish() {
        #expect(ReplayTime.moment(360_000, in: replay(.nodeLoss)) == "5 min od początku")
        #expect(ReplayReason.text("Severity increased") == "Wyższy priorytet" && ReplayReason.text("Something new") == "Something new")
        #expect(ReplayPeriod.allCases.map(\.label) == ["24 godziny", "3 dni", "7 dni"])
    }

    @Test func affectedNamesAreListedOnce() {
        #expect(ReplayStory.names(["b", "", "a", "b"]) == ["b", "a"])
    }
}

@Suite(.language("en")) struct ReplayStoryTests {
    private func alert(_ id: String, _ group: String, at second: Int64, _ title: String = "Pod down", _ severity: IncidentSeverity = .warning, near: String? = nil) -> ReplayAlert {
        ReplayAlert(
            id: id, groupID: group, title: title, severity: severity, resource: "demo/pod/\(id)", node: "", active: true,
            startedAtMs: second * 1000, reason: near == nil ? "Same node" : "Near", suggestedGroupID: near
        )
    }

    private func group(_ id: String, _ severity: IncidentSeverity = .warning, root: String = "", at second: Int64 = 0, count: Int = 1, title: String = "Pod down") -> ReplayGroup {
        ReplayGroup(id: id, title: title, severity: severity, status: .new, root: root, openedAtMs: second * 1000, alertCount: count, activeCount: count, reason: "")
    }

    private func page(_ group: String, at second: Int64, by alert: String?, _ severity: IncidentSeverity = .warning, again: Bool = false) -> ReplayPage {
        ReplayPage(groupID: group, alertID: alert, atMs: second * 1000, reason: "Because", severity: severity, repeat: again)
    }

    private func replay(_ groups: [ReplayGroup], _ alerts: [ReplayAlert], _ pages: [ReplayPage], _ timeline: [ReplayChange]? = nil) -> IncidentReplay {
        IncidentReplay(
            scenario: "node_loss", fromMs: 0, untilMs: 600_000, truncated: false, alertCount: alerts.count, incidentCount: groups.count,
            initialPages: pages.filter { !$0.repeat }.count, repeatPages: pages.filter(\.repeat).count, missedCriticals: 0, falseMerges: 0,
            groups: groups, alerts: alerts, pages: pages, timeline: timeline
        )
    }

    /// Forty alerts in a row are one step. The one that paged stays visible, right before its page.
    @Test func foldsWhatChangedNothing() {
        let node = group("a", .critical, root: "node-1", count: 5)
        let story = ReplayStory.entries(for: node, in: replay(
            [node], [alert("a", "a", at: 0), alert("b", "a", at: 5), alert("c", "a", at: 9), alert("d", "a", at: 80, "Checkout", .critical), alert("e", "a", at: 90)],
            [page("a", at: 30, by: "a"), page("a", at: 80, by: "d", .critical, again: true)],
            [ReplayChange(atMs: 30_000, groupID: "a", alertID: "a", rawKind: "ack", severity: .warning),
             ReplayChange(atMs: 95_000, groupID: "a", alertID: "b", rawKind: "clear", severity: .warning),
             ReplayChange(atMs: 99_000, groupID: "a", alertID: "c", rawKind: "clear", severity: .warning),
             ReplayChange(atMs: 99_000, groupID: "a", alertID: "c", rawKind: "teleport", severity: .warning)]
        ))
        let kinds = story.map { entry in
            switch entry.kind {
            case .alert(let alert): alert.id
            case .joined(let alerts): "+\(alerts.count)"
            case .page(let page): page.repeat ? "again" : "page"
            case .change(let kind, let alerts, _): "\(kind) \(alerts.count)"
            }
        }
        #expect(kinds == ["a", "+2", "page", "acknowledged 1", "d", "again", "+1", "cleared 2"])
        #expect(story[1].from == 5000 && story[1].until == 9000)
    }

    @Test func explainsWhyACriticalAlertPagedByItself() {
        let node = group("a", root: "node-1", count: 2), pay = group("p", .critical, at: 20, title: "Payments")
        let both = replay([node, pay], [alert("a", "a", at: 0), alert("b", "a", at: 5), alert("p", "p", at: 20, "Payments", .critical)],
                          [page("a", at: 30, by: "a"), page("p", at: 20, by: "p", .critical)], [])
        #expect(ReplayStory.reasons(both) == [.shared(alerts: 2, of: 3, root: "node-1"), .independentCritical(title: "Payments")])
        let worse = replay([node], [alert("a", "a", at: 0), alert("b", "a", at: 5, "Checkout", .critical)], [page("a", at: 30, by: "a"), page("a", at: 60, by: "b", .critical, again: true)])
        #expect(ReplayStory.reasons(worse) == [.shared(alerts: 2, of: 2, root: "node-1"), .again(reason: "Because", alert: "Checkout")])
        #expect(ReplayStory.outage(during: pay, in: both) == node && ReplayStory.outage(during: node, in: both) == nil)
        #expect(ReplayStory.rows(both).map(\.id) == ["p", "a"]) // most severe first
    }

    @Test func foldsIdenticalIncidentsButNeverCriticalOnes() {
        let quiet = (1...3).map { group("q\($0)") }, critical = (1...3).map { group("c\($0)", .critical, title: "Down") }
        #expect(ReplayStory.rows(replay(quiet + critical, [], [])).map(\.id) == ["c1", "c2", "c3", "alike-q1"])
        #expect(ReplayStory.rows(replay(Array(quiet.prefix(2)), [], [])).map(\.id) == ["q1", "q2"])
    }

    /// Folding by how incidents ended would hide a critical page among quiet ones.
    @Test func neverFoldsWhatWasOnceCriticalOrPagedAgain() {
        let groups = (1...7).map { group("q\($0)") }
        var arrivedCritical = alert("q4", "q4", at: 4)
        arrivedCritical.initialSeverity = .critical
        let alerts = [alert("q1", "q1", at: 1), alert("q2", "q2", at: 2), alert("q3", "q3", at: 3), arrivedCritical,
                      alert("q5", "q5", at: 5), alert("q6", "q6", at: 6), alert("q7", "q7", at: 7)]
        let pages = groups.map { page($0.id, at: 30, by: $0.id, $0.id == "q5" ? .critical : .warning) } + [page("q6", at: 60, by: "q6", again: true)]
        let changes = [ReplayChange(atMs: 40_000, groupID: "q7", alertID: "q7", rawKind: "severity", severity: .critical),
                       ReplayChange(atMs: 50_000, groupID: "q7", alertID: "q7", rawKind: "severity", severity: .warning)]
        #expect(ReplayStory.rows(replay(groups, alerts, pages, changes)).map(\.id) == ["alike-q1", "q4", "q5", "q6", "q7"])
    }

    /// The outage has to be under way at that moment. That it comes back later is no evidence.
    @Test func knowsAConcurrentOutageOnlyByWhatHadHappened() {
        let node = group("a", root: "node-1", count: 2), pay = group("p", .critical, at: 20, title: "Payments")
        let alerts = [alert("a", "a", at: 0), alert("b", "a", at: 5), alert("p", "p", at: 20, "Payments", .critical)]
        func outage(_ changes: [(Int64, String, String)]?) -> String? {
            let timeline = changes?.map { ReplayChange(atMs: $0.0 * 1000, groupID: "a", alertID: $0.1, rawKind: $0.2, severity: .warning) }
            return ReplayStory.outage(during: pay, in: replay([node, pay], alerts, [], timeline))?.id
        }
        #expect(outage([]) == "a")
        #expect(outage([(10, "a", "clear")]) == "a") // one alert is still active
        #expect(outage([(10, "a", "clear"), (12, "b", "clear"), (40, "a", "resume")]) == nil)
        #expect(outage([(10, "a", "clear"), (12, "b", "clear"), (15, "a", "resume")]) == "a")
        #expect(outage([(30, "a", "clear"), (31, "b", "clear")]) == "a") // over by now, but not then
        #expect(outage(nil) == nil) // an older server can't tell
    }

    @Test func outageThatOnlyGrowsLaterIsNotUnderWay() {
        let node = group("a", root: "node-1", at: 30), pay = group("p", .critical, at: 20, title: "Payments")
        #expect(ReplayStory.outage(during: pay, in: replay([node, pay], [alert("a", "a", at: 30), alert("p", "p", at: 20)], [], [])) == nil)
    }

    @Test func samplesOnlyLongReplaysAndKeepsWhatWasEverCritical() {
        let some = (0..<140).map { alert("\($0)", "g", at: Int64($0)) }
        #expect(ReplayStory.strands(replay([], some.reversed(), [])).map(\.id) == some.map(\.id))
        var many = (0..<400).map { alert("\($0)", "g", at: Int64($0)) }
        many[1].initialSeverity = .critical // calmed down since
        many[4].severity = .critical // got worse later
        many[4].initialSeverity = .warning
        // Got worse and calmed down again: only the changes tell.
        let long = replay([], many, [], [ReplayChange(atMs: 9000, groupID: "g", alertID: "7", rawKind: "severity", severity: .critical)])
        let drawn = ReplayStory.strands(long).map(\.startedAtMs)
        #expect(ReplayStory.everCritical(long) == ["1", "4", "7"])
        #expect(drawn.count == 143 && Set(drawn).isSuperset(of: [1000, 4000, 7000]) && drawn == drawn.sorted())
        #expect(ReplayStory.strands(replay([], (0..<400).map { alert("\($0)", "g", at: Int64($0)) }, [])).count == 140)
    }

    /// Cause, page, response: also when all three carry the same time.
    @Test func ordersWhatHappenedAtTheSameMoment() {
        let node = group("a", root: "node-1")
        func story(_ kind: String) -> [String] {
            ReplayStory.entries(for: node, in: replay(
                [node], [alert("a", "a", at: 0)], [page("a", at: 50, by: "a", .critical, again: true)],
                [ReplayChange(atMs: 50_000, groupID: "a", alertID: "a", rawKind: "ack", severity: .critical),
                 ReplayChange(atMs: 50_000, groupID: "a", alertID: "a", rawKind: kind, severity: .critical)]
            )).map { entry in
                switch entry.kind {
                case .alert, .joined: "alert"
                case .page: "page"
                case .change(let kind, _, _): "\(kind)"
                }
            }
        }
        #expect(story("severity") == ["alert", "severity", "page", "acknowledged"])
        #expect(story("resume") == ["alert", "resumed", "page", "acknowledged"])
        #expect(story("clear") == ["alert", "page", "acknowledged", "cleared"])
    }

    @Test func anotherConfirmedOutageIsNotCalledUnproven() {
        let groups = [group("a", root: "node-1", count: 2), group("b", .critical, root: "node-2", at: 9), group("c", at: 12)]
        let alerts = [alert("a", "a", at: 0), alert("x", "a", at: 5), alert("b", "b", at: 9), alert("c", "c", at: 12)]
        let pages = [page("b", at: 9, by: "b", .critical)]
        #expect(ReplayStory.reasons(replay(groups, alerts, pages)) == [.shared(alerts: 2, of: 4, root: "node-1"), .otherCauses(["node-2"]), .separate(1)])
        #expect(ReplayStory.reasons(replay(Array(groups.prefix(2)), Array(alerts.prefix(3)), pages)) == [.shared(alerts: 2, of: 3, root: "node-1"), .otherCauses(["node-2"])])
    }

    @Test func branchesByKindAndNamesTheReasonOnce() {
        let alerts = [alert("a", "g", at: 0, "Volume"), alert("b", "g", at: 1), alert("c", "g", at: 2), alert("d", "g", at: 3, "Disk", .critical)]
        #expect(ReplayStory.branches(alerts).map(\.title) == ["Disk", "Pod down", "Volume"])
        #expect(ReplayStory.commonReason(alerts) == "Same node" && alerts[0].shortResource == "a")
    }

    @Test(.language("pl")) func countsInPolish() {
        #expect([1, 2, 5, 12, 22, 41].map(ReplayCount.alerts) == ["1 alert", "2 alerty", "5 alertów", "12 alertów", "22 alerty", "41 alertów"])
        #expect([0, 1, 3].map(ReplayCount.pages) == ["0 wezwań", "1 wezwanie", "3 wezwania"])
    }
}
