import Foundation
import Testing
@testable import TriageKit
@testable import TriageUI

/// The Triage server and its Watchdog, each up, broken, or gone. Keyed by "host/path".
private final class FakeNetwork: HTTPTransport, @unchecked Sendable {
    enum Reply { case json(Int, String), slow(String), failure(URLError.Code), hang }

    private let lock = NSLock()
    private var routes: [String: Reply] = [:]
    private var log: [String] = []
    private var bearers: [String: String] = [:]

    static let health = "triage.example.com/healthz", status = "watchdog.example.com/v1/status", me = "triage.example.com/api/auth/me"

    init() {
        api(.json(200, #"{"status":"ok","service":"triage-server"}"#))
        set("triage.example.com/api/contacts", .json(200, "[]"))
        set("triage.example.com/api/incidents", .json(200, "[]"))
    }

    func set(_ route: String, _ reply: Reply) { lock.withLock { routes[route] = reply } }
    func api(_ reply: Reply) { set(Self.health, reply) }
    func watchdog(_ status: String, age: Int = 14) {
        set(Self.status, .json(200, #"{"status":"\#(status)","monitor_state":"","instance_id":"primary","last_heartbeat_unix":1767200000,"seconds_since_heartbeat":\#(age),"timeout_sec":120}"#))
    }
    func count(_ route: String) -> Int { lock.withLock { log.count { $0 == route } } }
    func bearer(_ route: String) -> String? { lock.withLock { bearers[route] } }

    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
        let route = request.url!.host()! + request.url!.path
        let reply = lock.withLock {
            log.append(route)
            bearers[route] = request.value(forHTTPHeaderField: "Authorization")
            return routes[route]
        }
        switch reply {
        case .json(let status, let body):
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        case .slow(let body):
            try await Task.sleep(for: .milliseconds(100))
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        case .failure(let code): throw URLError(code)
        case .hang:
            try await Task.sleep(for: .seconds(3600))
            throw URLError(.timedOut)
        case nil: throw URLError(.cannotConnectToHost)
        }
    }

    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream { throw URLError(.cannotConnectToHost) }
}

/// The phone's own connection.
private final class FakePath: NetworkPathMonitoring, @unchecked Sendable {
    private let lock = NSLock()
    private var status: NetworkPathStatus
    private var listeners: [AsyncStream<NetworkPathStatus>.Continuation] = []

    init(_ status: NetworkPathStatus = .satisfied) { self.status = status }

    func become(_ status: NetworkPathStatus) {
        let all = lock.withLock {
            self.status = status
            return listeners
        }
        all.forEach { $0.yield(status) }
    }

    func updates() -> AsyncStream<NetworkPathStatus> {
        let (stream, continuation) = AsyncStream<NetworkPathStatus>.makeStream()
        lock.withLock {
            listeners.append(continuation)
            continuation.yield(status)
        }
        return stream
    }
}

private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var date = Date(timeIntervalSince1970: 1_800_000_000)
    var now: Date { lock.withLock { date } }
    func advance(_ seconds: TimeInterval) { lock.withLock { date += seconds } }
}

private let watchdogConfig = WatchdogConfig(publicURL: "https://watchdog.example.com", instanceID: "primary", statusToken: "read-only")

@MainActor
private func eventually(_ what: Comment, _ condition: () -> Bool) async {
    for _ in 0..<1000 {
        if condition() { return }
        try? await Task.sleep(for: .milliseconds(2))
    }
    Issue.record(what)
}

@MainActor
private func makeMonitor(_ network: FakeNetwork, _ path: FakePath, _ clock: Clock, watchdog: WatchdogConfig? = watchdogConfig) throws -> APIHealthMonitor {
    let api = TriageAPIClient(server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider("sign-in"), transport: network)
    return APIHealthMonitor(api: api, transport: network, network: path, watchdog: watchdog, now: { clock.now })
}

extension HealthState {
    fileprivate var verdict: WatchdogCheckResult? { if case .apiUnreachable(_, _, let verdict) = self { verdict } else { nil } }
    fileprivate var reason: UnreachableReason? { if case .apiUnreachable(_, let reason, _) = self { reason } else { nil } }
}

@MainActor @Suite(.timeLimit(.minutes(1))) struct APIHealthMonitorTests {
    private let network = FakeNetwork(), path = FakePath(), clock = Clock()

    private func monitor(watchdog: WatchdogConfig? = watchdogConfig) throws -> APIHealthMonitor { try makeMonitor(network, path, clock, watchdog: watchdog) }

    @Test func healthyServerNeedsNoSecondOpinion() async throws {
        let health = try monitor()
        #expect(health.state == .unknown && health.lastSuccessfulContactAt == nil)
        await health.checkNow()
        #expect(health.state == .healthy(lastContact: clock.now) && health.lastSuccessfulContactAt == clock.now)
        #expect(network.count(FakeNetwork.status) == 0 && !health.isChecking)
    }

    @Test func watchdogIsAskedWhenTheServerIsSilent() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("alerting", age: 600)
        let health = try monitor()
        await health.checkNow()
        #expect(health.state == .apiUnreachable(since: clock.now, reason: .timeout, watchdog: .confirmedPrimaryDown(ageSec: 600)))
        #expect(network.bearer(FakeNetwork.status) == "Bearer read-only") // and never the sign-in
        #expect(health.watchdogStatus?.status == .alerting && health.watchdogCheckedAt == clock.now)

        network.watchdog("healthy")
        await health.checkNow()
        #expect(health.state.verdict == .watchdogReportsHealthy(ageSec: 14))
        network.set(FakeNetwork.status, .failure(.cannotFindHost))
        await health.checkNow()
        #expect(health.state.verdict == .watchdogUnreachable && health.isWatchdogSilent)
        // It answered, so the connection is not to blame, but it says nothing about the server.
        for reply in [FakeNetwork.Reply.json(401, "{}"), .json(302, "")] {
            network.set(FakeNetwork.status, reply)
            await health.checkNow()
            #expect(health.state.verdict == .inconclusive)
        }
        for instance in ["", #","instance_id":"""#, #","instance_id":"other""#] {
            network.set(FakeNetwork.status, .json(200, #"{"status":"alerting"\#(instance)}"#))
            await health.checkNow()
            #expect(health.state.verdict == .inconclusive)
        }
        network.watchdog("waiting")
        await health.checkNow()
        #expect(health.state.verdict == .inconclusive && !health.isWatchdogSilent)
    }

    @Test func worksWithoutAWatchdog() async throws {
        network.api(.json(503, ""))
        // An address this app would never send a token to is as good as none.
        for config in [nil, WatchdogConfig(publicURL: "http://watchdog.example.com"), WatchdogConfig(publicURL: "")] {
            let health = try monitor(watchdog: config)
            await health.checkNow()
            #expect(health.state == .apiUnreachable(since: clock.now, reason: .serverError(503), watchdog: .notConfigured))
            await health.refreshWatchdogStatus()
            #expect(health.watchdogConfig == nil)
        }
        #expect(network.count(FakeNetwork.status) == 0)
    }

    @Test(arguments: [
        (URLError.Code.timedOut, UnreachableReason.timeout), (.cannotConnectToHost, .cannotConnect), (.cannotFindHost, .cannotConnect),
        (.serverCertificateUntrusted, .tlsError), (.secureConnectionFailed, .tlsError), (.badServerResponse, .other),
    ])
    func namesTheReason(code: URLError.Code, reason: UnreachableReason) async throws {
        network.api(.failure(code))
        let health = try monitor(watchdog: nil)
        await health.checkNow()
        #expect(health.state.reason == reason)
    }

    // MARK: This phone or the server

    @Test func phoneWithoutNetworkNeverBlamesTheServer() async throws {
        path.become(.unsatisfied)
        network.api(.failure(.notConnectedToInternet))
        let health = try monitor()
        await eventually("the phone is known to be offline") { health.state == .deviceOffline }
        #expect(!health.isNetworkAvailable)
        await health.checkNow()
        health.reportFailure()
        #expect(health.state == .deviceOffline && !health.isChecking)
        #expect(network.count(FakeNetwork.health) == 0 && network.count(FakeNetwork.status) == 0)
    }

    @Test func returningNetworkTriggersACheck() async throws {
        path.become(.unsatisfied)
        let health = try monitor()
        await eventually("offline") { health.state == .deviceOffline }
        path.become(.satisfied)
        await eventually("checked again") { health.state == .healthy(lastContact: clock.now) }
        #expect(network.count(FakeNetwork.health) == 1 && health.isNetworkAvailable)
    }

    @Test func losingTheNetworkDuringACheckIsNoOutage() async throws {
        network.api(.hang)
        let health = try monitor()
        let checking = Task { await health.checkNow() }
        await eventually("the check runs") { network.count(FakeNetwork.health) == 1 }
        path.become(.unsatisfied)
        await checking.value
        #expect(health.state == .deviceOffline)
    }

    /// iOS can refuse to send, for example because mobile data is off for this app, while a path exists.
    @Test func refusalByIOSIsNoOutage() async throws {
        for code in [URLError.Code.notConnectedToInternet, .dataNotAllowed] {
            network.api(.failure(code))
            let health = try monitor()
            await health.checkNow()
            #expect(health.state == .deviceOffline)
        }
        #expect(network.count(FakeNetwork.status) == 0)
    }

    @Test func watchdogProbeCanShowThatThePhoneIsCutOff() async throws {
        for code in [URLError.Code.notConnectedToInternet, .dataNotAllowed] {
            network.api(.failure(.timedOut))
            network.set(FakeNetwork.status, .failure(code))
            let health = try monitor()
            await health.checkNow()
            #expect(health.state == .deviceOffline)
            // That was no outage, so a later one starts later.
            clock.advance(600)
            network.watchdog("alerting")
            await health.checkNow()
            #expect(health.state == .apiUnreachable(since: clock.now, reason: .timeout, watchdog: .confirmedPrimaryDown(ageSec: 14)))
        }
    }

    // MARK: One answer for everybody

    @Test func checkingEverythingAsksTheWatchdogOnce() async throws {
        network.watchdog("alerting")
        // Whichever is faster, the server's failure or the Watchdog's answer.
        for (api, status) in [
            (FakeNetwork.Reply.failure(.timedOut), FakeNetwork.Reply.slow(#"{"status":"alerting","instance_id":"primary"}"#)),
            (.slow("not Triage"), .json(200, #"{"status":"alerting","instance_id":"primary"}"#)),
        ] {
            network.api(api)
            network.set(FakeNetwork.status, status)
            let health = try monitor(), before = network.count(FakeNetwork.status)
            await health.checkEverything()
            #expect(network.count(FakeNetwork.status) == before + 1)
            #expect(health.state.verdict == .confirmedPrimaryDown(ageSec: nil) && health.watchdogStatus?.status == .alerting)
            #expect(!health.isChecking && !health.isRefreshingWatchdog)
        }
        // With a healthy server the Watchdog is asked all the same, and changes nothing.
        network.api(.json(200, #"{"status":"ok"}"#))
        let health = try monitor()
        await health.checkEverything()
        #expect(health.state == .healthy(lastContact: clock.now) && health.watchdogStatus?.status == .alerting)
    }

    @Test func refreshDuringAnOutageUpdatesTheVerdictToo() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("healthy")
        let health = try monitor(), start = clock.now
        await health.checkNow()
        clock.advance(120)
        network.watchdog("alerting", age: 130)
        async let first: Void = health.refreshWatchdogStatus()
        async let second: Void = health.refreshWatchdogStatus()
        _ = await (first, second)
        #expect(network.count(FakeNetwork.status) == 2)
        #expect(health.state == .apiUnreachable(since: start, reason: .timeout, watchdog: .confirmedPrimaryDown(ageSec: 130)))
    }

    // MARK: Over time

    @Test func outageKeepsItsStartAndEndsWithAnyContact() async throws {
        network.api(.failure(.cannotConnectToHost))
        network.watchdog("alerting")
        let health = try monitor()
        health.recordContact()
        let lastContact = clock.now
        clock.advance(60)
        let start = clock.now
        await health.checkNow()
        clock.advance(300)
        // A gap in the phone's own connection does not start a new outage.
        path.become(.unsatisfied)
        await eventually("offline") { health.state == .deviceOffline }
        path.become(.satisfied)
        await eventually("down again") { health.state.verdict == .confirmedPrimaryDown(ageSec: 14) && !health.isChecking }
        #expect(health.state == .apiUnreachable(since: start, reason: .cannotConnect, watchdog: .confirmedPrimaryDown(ageSec: 14)))
        #expect(health.lastSuccessfulContactAt == lastContact)

        health.recordContact()
        #expect(health.state == .healthy(lastContact: clock.now))
        clock.advance(60)
        await health.checkNow()
        #expect(health.state == .apiUnreachable(since: clock.now, reason: .cannotConnect, watchdog: .confirmedPrimaryDown(ageSec: 14)))
        network.api(.json(200, #"{"status":"ok"}"#))
        await health.checkNow()
        #expect(health.state == .healthy(lastContact: clock.now))
    }

    @Test func contactDuringACheckOutweighsItsFailure() async throws {
        network.api(.failure(.timedOut))
        network.set(FakeNetwork.status, .slow(#"{"status":"alerting","instance_id":"primary"}"#))
        let health = try monitor()
        let checking = Task { await health.checkNow() }
        await eventually("the Watchdog is asked") { health.state.verdict == .checking }
        health.recordContact()
        await checking.value
        #expect(health.watchdogStatus?.status == .alerting) // it did answer, only too late to matter
        #expect(health.state == .healthy(lastContact: clock.now))
    }

    @Test func repeatedFailuresDoNotFloodTheWatchdog() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        let health = try monitor()
        health.reportFailure()
        await eventually("checked") { health.state.verdict == .confirmedPrimaryDown(ageSec: 14) && !health.isChecking }
        for _ in 0..<5 { health.reportFailure() }
        #expect(!health.isChecking && network.count(FakeNetwork.status) == 1)
        clock.advance(11)
        health.reportFailure()
        await eventually("checked once more") { network.count(FakeNetwork.status) == 2 }
    }

    @Test func concurrentChecksShareOneRequest() async throws {
        let health = try monitor()
        async let first: Void = health.checkNow()
        async let second: Void = health.checkNow()
        _ = await (first, second)
        #expect(network.count(FakeNetwork.health) == 1)
    }

    @Test func refreshingTheWatchdogLeavesTheVerdictAlone() async throws {
        network.watchdog("healthy")
        let health = try monitor()
        await health.refreshWatchdogStatus()
        #expect(health.state == .unknown && health.watchdogStatus?.secondsSinceHeartbeat == 14)
        health.setWatchdog(nil)
        #expect(health.watchdogStatus == nil && health.watchdogCheckedAt == nil)
    }

    @Test func invalidatedMonitorStaysSilent() async throws {
        network.api(.hang)
        let health = try monitor()
        let checking = Task { await health.checkNow() }
        await eventually("the check runs") { network.count(FakeNetwork.health) == 1 }
        health.invalidate()
        await checking.value
        health.recordContact()
        health.reportFailure()
        path.become(.unsatisfied)
        await health.checkNow()
        await health.refreshWatchdogStatus()
        #expect(health.state == .unknown && health.lastSuccessfulContactAt == nil && health.watchdogConfig == nil)
        #expect(network.count(FakeNetwork.health) == 1 && network.count(FakeNetwork.status) == 0)
    }

    // MARK: Wording

    @Test func verdictsReadWellInBothLanguages() {
        Localization.$override.withValue("en") {
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: 300).message == "Confirmed by external Watchdog (no heartbeat for 5 min)")
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: 0).message == "Confirmed by external Watchdog (last heartbeat less than a minute ago)")
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: nil).message == "Confirmed by external Watchdog")
            #expect(HealthAlert(isConfirmedByWatchdog: false).title == "Triage API Unreachable")
        }
        Localization.$override.withValue("pl") {
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: 359).message == "Potwierdzone przez zewnętrzny Watchdog (brak sygnału od 5 min)")
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: 59).message == "Potwierdzone przez zewnętrzny Watchdog (ostatni sygnał mniej niż minutę temu)")
            #expect(WatchdogCheckResult.confirmedPrimaryDown(ageSec: 60).message == "Potwierdzone przez zewnętrzny Watchdog (brak sygnału od 1 min)")
            #expect(HealthAlert(isConfirmedByWatchdog: false).body == "Serwer Triage nie odpowiada. Sprawdź infrastrukturę.")
        }
        #expect(WatchdogCheckResult.notConfigured.message == nil)
    }
}

/// Records what would have been scheduled and shown.
@MainActor
private final class Recorder: Sendable {
    var scheduled: [Date] = []
    var cancels = 0
    var alerts: [HealthAlert] = []
    var refusesToSchedule = false
    var refusesToNotify = false

    nonisolated var system: BackgroundHealthSystem {
        BackgroundHealthSystem(
            schedule: { [self] in
                if refusesToSchedule { throw URLError(.unknown) }
                scheduled.append($0)
            },
            cancel: { [self] in cancels += 1 },
            notify: { [self] in try await add($0) }
        )
    }

    private func add(_ alert: HealthAlert) throws {
        if refusesToNotify { throw URLError(.unknown) }
        alerts.append(alert)
    }
}

@MainActor @Suite(.timeLimit(.minutes(1))) struct BackgroundHealthCheckerTests {
    private let network = FakeNetwork(), path = FakePath(), clock = Clock(), recorder = Recorder()
    private let defaults = UserDefaults(suiteName: "triage-tests-\(UUID().uuidString)")!

    private func checker(isEnabled: Bool = true) -> BackgroundHealthChecker {
        let checker = BackgroundHealthChecker(system: recorder.system, defaults: defaults, confirmationDelay: .zero, now: { [clock] in clock.now })
        if isEnabled { checker.setEnabled(true, isSignedIn: true) }
        return checker
    }

    private func monitor(for checker: BackgroundHealthChecker, watchdog: WatchdogConfig? = watchdogConfig) throws -> APIHealthMonitor {
        let health = try makeMonitor(network, path, clock, watchdog: watchdog)
        health.onContact = { checker.recovered() }
        return health
    }

    @Test func isOffByDefaultAndRemembersTheChoice() async throws {
        let checker = checker(isEnabled: false)
        #expect(!checker.isEnabled)
        #expect(await checker.run(try monitor(for: checker)) == .skipped)
        #expect(network.count(FakeNetwork.health) == 0)
        checker.setEnabled(true, isSignedIn: true)
        #expect(recorder.scheduled == [clock.now.addingTimeInterval(900)] && self.checker(isEnabled: false).isEnabled)
        let cancels = recorder.cancels
        checker.setEnabled(false, isSignedIn: true)
        #expect(recorder.cancels == cancels + 1 && !self.checker(isEnabled: false).isEnabled)
        checker.setEnabled(true, isSignedIn: false)
        #expect(recorder.cancels == cancels + 2 && recorder.scheduled.count == 1) // nobody to check for
    }

    @Test func tellsWhenIOSRefuses() {
        recorder.refusesToSchedule = true
        let checker = checker()
        #expect(checker.isRefusedBySystem)
        recorder.refusesToSchedule = false
        checker.updateSchedule(isSignedIn: true)
        #expect(!checker.isRefusedBySystem)
    }

    @Test func offlinePhoneStaysQuiet() async throws {
        path.become(.unsatisfied)
        let checker = checker()
        #expect(await checker.run(try monitor(for: checker)) == .deviceOffline)
        #expect(network.count(FakeNetwork.health) == 0 && recorder.alerts.isEmpty)
    }

    @Test func healthyServerIsRecorded() async throws {
        let checker = checker(), health = try monitor(for: checker)
        #expect(await checker.run(health) == .healthy)
        #expect(health.lastSuccessfulContactAt == clock.now && recorder.alerts.isEmpty && network.count(FakeNetwork.health) == 1)
    }

    @Test func confirmedOutageIsReportedAtMostEveryHalfHour() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        let checker = checker()
        #expect(await checker.run(try monitor(for: checker)) == .notified)
        #expect(recorder.alerts.map(\.isConfirmedByWatchdog) == [true])
        #expect(network.count(FakeNetwork.health) == 1) // confirmed, so no second try
        clock.advance(29 * 60)
        // Another launch of the app remembers it.
        let relaunched = self.checker()
        #expect(await relaunched.run(try monitor(for: relaunched)) == .alreadyNotified)
        clock.advance(60)
        #expect(await relaunched.run(try monitor(for: relaunched)) == .notified)
        #expect(recorder.alerts.count == 2)
    }

    @Test func recoveryMakesTheNextOutageNews() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        let checker = checker(), health = try monitor(for: checker)
        #expect(await checker.run(health) == .notified)
        network.api(.json(200, #"{"status":"ok"}"#))
        #expect(await checker.run(health) == .healthy)
        network.api(.failure(.timedOut))
        #expect(await checker.run(health) == .notified)
        health.recordContact() // in the foreground
        #expect(await checker.run(health) == .notified)
        #expect(recorder.alerts.count == 3)
    }

    @Test func watchdogPreventsAFalseAlarm() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("healthy")
        let checker = checker()
        #expect(await checker.run(try monitor(for: checker)) == .serverIsFineElsewhere)
        #expect(recorder.alerts.isEmpty)
    }

    @Test func withoutAVerdictASecondTryDecides() async throws {
        network.api(.failure(.timedOut))
        let checker = checker()
        #expect(await checker.run(try monitor(for: checker, watchdog: nil)) == .notified)
        #expect(network.count(FakeNetwork.health) == 2 && recorder.alerts.map(\.isConfirmedByWatchdog) == [false])
        checker.recovered()
        // The same goes for a Watchdog that cannot be reached.
        #expect(await checker.run(try monitor(for: checker)) == .notified)
        #expect(network.count(FakeNetwork.health) == 4 && network.count(FakeNetwork.status) == 2)
    }

    @Test func secondTryCanClearTheServer() async throws {
        network.api(.failure(.timedOut))
        let checker = BackgroundHealthChecker(system: recorder.system, defaults: defaults, confirmationDelay: .milliseconds(200))
        checker.setEnabled(true, isSignedIn: true)
        let health = try monitor(for: checker, watchdog: nil)
        async let outcome = checker.run(health)
        await eventually("the first try failed") { health.state.reason == .timeout }
        network.api(.json(200, #"{"status":"ok"}"#))
        #expect(await outcome == .healthy)
        #expect(recorder.alerts.isEmpty)
    }

    /// Something else in the app gets through while the check waits for its second try.
    @Test func contactDuringTheDelayCallsTheAlertOff() async throws {
        network.api(.failure(.timedOut))
        let checker = BackgroundHealthChecker(system: recorder.system, defaults: defaults, confirmationDelay: .milliseconds(200))
        checker.setEnabled(true, isSignedIn: true)
        let health = try monitor(for: checker, watchdog: nil)
        async let outcome = checker.run(health)
        await eventually("the first try failed") { health.state.reason == .timeout && !health.isChecking }
        health.recordContact()
        #expect(await outcome == .healthy)
        #expect(recorder.alerts.isEmpty && network.count(FakeNetwork.health) == 1)
    }

    /// The network goes right after the check. Its last word about it is older than the one asked for at the end.
    @Test func networkLostBeforeTheAlertCallsItOff() async throws {
        /// Says what is scripted for each time it is asked, and never announces a change.
        final class Fading: NetworkPathMonitoring, @unchecked Sendable {
            private let lock = NSLock()
            private var asked = 0
            func updates() -> AsyncStream<NetworkPathStatus> {
                // Asked by the monitor, at the start of the run, and before the alert.
                let count = lock.withLock { asked += 1; return asked }
                return AsyncStream { $0.yield(count < 3 ? .satisfied : .unsatisfied) }
            }
        }
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        let api = TriageAPIClient(server: try ServerConfiguration(userInput: "triage.example.com"), tokens: StaticTokenProvider("t"), transport: network)
        let health = APIHealthMonitor(api: api, transport: network, network: Fading(), watchdog: watchdogConfig)
        await Task.yield()
        #expect(await checker().run(health) == .deviceOffline)
        #expect(recorder.alerts.isEmpty && network.count(FakeNetwork.status) == 1 && health.state == .deviceOffline)
    }

    @Test func watchdogProbeWithoutNetworkRaisesNoAlarm() async throws {
        network.api(.failure(.timedOut))
        network.set(FakeNetwork.status, .failure(.notConnectedToInternet))
        let checker = checker()
        #expect(await checker.run(try monitor(for: checker)) == .deviceOffline)
        #expect(recorder.alerts.isEmpty)
    }

    @Test func failedNotificationIsTriedAgainNextTime() async throws {
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        recorder.refusesToNotify = true
        let checker = checker(), health = try monitor(for: checker)
        #expect(await checker.run(health) == .couldNotNotify)
        recorder.refusesToNotify = false
        #expect(await checker.run(health) == .notified)
    }

    @Test func stopsWhenTimeIsUpOrTheSessionEnds() async throws {
        network.api(.hang)
        let checker = checker()
        for isSignedOut in [false, true] {
            let health = try monitor(for: checker), before = network.count(FakeNetwork.health)
            let running = Task { await checker.run(health) }
            await eventually("the check runs") { network.count(FakeNetwork.health) > before }
            if isSignedOut { health.invalidate() } else { running.cancel() }
            #expect(await running.value == .interrupted)
        }
        #expect(recorder.alerts.isEmpty)
    }
}

/// A Keychain that can stop accepting changes.
private final class StubbornStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var session: StoredSession?
    private var refuses = false
    private var writes = 0

    var attempts: Int { lock.withLock { writes } }
    func refuseChanges(_ refuses: Bool) { lock.withLock { self.refuses = refuses } }
    func load() -> StoredSession? { lock.withLock { session } }
    func save(_ session: StoredSession) throws {
        try lock.withLock {
            writes += 1
            if refuses { throw KeychainError(status: -25308) }
            self.session = session
        }
    }
    func clear() { lock.withLock { session = nil } }
}

/// How sessions create, feed, and end the monitor.
@MainActor @Suite(.language("en"), .timeLimit(.minutes(1))) struct SessionHealthTests {
    private let network = FakeNetwork(), recorder = Recorder(), credentials = InMemoryCredentialStore()
    private let defaults = UserDefaults(suiteName: "triage-tests-\(UUID().uuidString)")!
    private let home = try! ServerConfiguration(userInput: "triage.example.com")

    private func become(_ actor: String, watchdog: String?) {
        let field = watchdog.map { #","watchdog":{"public_url":"https://watchdog.example.com","instance_id":"primary","status_token":"\#($0)"}"# } ?? ""
        network.set(FakeNetwork.me, .json(200, #"{"actor":"\#(actor)","scopes":["Admin"],"auth_method":"bearer"\#(field)}"#))
    }

    private func session(_ store: (any CredentialStore)? = nil) -> TriageSession {
        let push = PushSystem(permissions: { .unknown }, requestAuthorization: {}, requestDeviceToken: {})
        return TriageSession(credentials: store ?? credentials, transport: network, pushSystem: push, network: FakePath(), backgroundHealth: recorder.system, defaults: defaults)
    }

    @Test func watchdogIsKeptInTheCredentialStoreAndSurvivesARelaunch() async throws {
        become("owner", watchdog: "read-only")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        #expect(credentials.load()?.watchdog == watchdogConfig && session.connected?.health.watchdogConfig == watchdogConfig)
        guard case .healthy = session.connected?.health.state else { return #expect(Bool(false), "signing in is contact") }
        // Neither the token nor the address is anywhere else.
        #expect(!defaults.dictionaryRepresentation().values.contains { "\($0)".contains("read-only") || "\($0)".contains("watchdog.example.com") })

        // The server is gone, and only the stored copy says whom to ask.
        network.set(FakeNetwork.me, .failure(.cannotConnectToHost))
        network.api(.failure(.cannotConnectToHost))
        network.watchdog("alerting")
        let relaunched = self.session()
        await relaunched.refreshPaging()
        let health = try #require(relaunched.connected?.health)
        await health.checkNow()
        #expect(health.state.verdict == .confirmedPrimaryDown(ageSec: 14))
        #expect(network.bearer(FakeNetwork.status) == "Bearer read-only")
    }

    @Test func freshAnswersReplaceOrClearTheWatchdog() async throws {
        become("owner", watchdog: "first")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        become("owner", watchdog: "second")
        await session.refreshPaging()
        #expect(credentials.load()?.watchdog?.statusToken == "second" && session.connected?.health.watchdogConfig?.statusToken == "second")
        network.set(FakeNetwork.me, .json(503, "")) // no answer changes nothing
        await session.refreshPaging()
        #expect(credentials.load()?.watchdog?.statusToken == "second")
        become("owner", watchdog: nil)
        await session.refreshPaging()
        #expect(credentials.load()?.watchdog == nil && credentials.load() != nil && session.connected?.health.watchdogConfig == nil)
    }

    @Test(arguments: [nil, "second"]) func watchdogThatCouldNotBeReplacedNeverComesBack(next: String?) async throws {
        let store = StubbornStore()
        become("owner", watchdog: "first")
        let session = session(store)
        try await session.signIn(server: home, apiToken: "sign-in")
        store.refuseChanges(true)
        become("owner", watchdog: next)
        await session.refreshPaging()
        #expect(store.load()?.watchdog?.statusToken == "first") // still there
        #expect(session.connected?.health.watchdogConfig?.statusToken == next)
        #expect(!defaults.dictionaryRepresentation().values.contains { "\($0)".contains("first") || "\($0)".contains("watchdog.example.com") })

        // Another launch, with no word from the server and the Keychain still stuck.
        network.set(FakeNetwork.me, .json(403, "{}"))
        #expect(self.session(store).connected?.health.watchdogConfig == nil)

        // The next refresh tries again, even one that brings no new answer.
        let attempts = store.attempts
        await session.refreshPaging()
        #expect(store.attempts == attempts + 1)
        store.refuseChanges(false)
        await session.refreshPaging()
        #expect(store.load()?.watchdog?.statusToken == next && store.load()?.credential == .apiToken("sign-in"))
        #expect(self.session(store).connected?.health.watchdogConfig?.statusToken == next) // and is trusted again
        let settled = store.attempts
        await session.refreshPaging()
        #expect(store.attempts == settled)
    }

    @Test func signOutForgetsTheWatchdogAndStopsChecking() async throws {
        become("owner", watchdog: "read-only")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        session.setBackgroundHealthEnabled(true)
        #expect(recorder.scheduled.count == 1)
        let health = try #require(session.connected?.health), cancels = recorder.cancels
        try await session.signOut()
        #expect(credentials.load() == nil && health.watchdogConfig == nil && health.isInvalidated)
        #expect(recorder.cancels == cancels + 1 && session.backgroundHealth.isEnabled) // the choice is about the phone

        let checks = network.count(FakeNetwork.health)
        await health.checkNow()
        #expect(await session.runBackgroundHealthCheck() == .skipped)
        session.scheduleBackgroundHealthCheck()
        #expect(network.count(FakeNetwork.health) == checks && recorder.scheduled.count == 1)
    }

    @Test func nextAccountDoesNotInheritTheWatchdog() async throws {
        become("owner", watchdog: "read-only")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        let old = try #require(session.connected?.health)
        become("second", watchdog: nil)
        try await session.signIn(server: home, apiToken: "other")
        #expect(credentials.load()?.watchdog == nil && session.connected?.health.watchdogConfig == nil)
        #expect(old.isInvalidated && old.watchdogConfig == nil && session.connected?.health !== old)
    }

    @Test func incidentListFeedsTheMonitor() async throws {
        become("owner", watchdog: "read-only")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        let connected = try #require(session.connected)
        network.watchdog("healthy")
        network.api(.failure(.timedOut))
        network.set("triage.example.com/api/incidents", .json(400, "{}"))
        await connected.store.reload()
        await eventually("a failed reload leads to a check") { connected.health.state.verdict == .watchdogReportsHealthy(ageSec: 14) }
        network.set("triage.example.com/api/incidents", .json(200, "[]"))
        await connected.store.reload()
        guard case .healthy = connected.health.state else { return #expect(Bool(false), "a snapshot is contact") }
    }

    @Test func everyAnsweredCommandIsContact() async throws {
        become("owner", watchdog: nil)
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        let store = try #require(session.connected?.store), health = try #require(session.connected?.health)
        let open = Incident(id: "a", sourceType: "simulator", title: "a", severity: .high, status: .new, createdAtMs: 1, updatedAtMs: 1)
        func json(_ value: some Encodable) throws -> String { String(decoding: try JSONEncoder().encode(value), as: UTF8.self) }
        let path = "triage.example.com/api/incidents/a", incident = try json(open)
        let note = #"{"id":"e","incident_id":"a","event_type":"operator_note","actor":"owner","message":"m","payload_json":"{}","created_at_ms":1}"#
        network.set("\(path)/ack", .json(200, incident))
        network.set("\(path)/resolve", .json(200, incident))
        network.set("\(path)/false-alarm", .json(200, #"{"incident":\#(incident),"cancels_dispatched":0}"#))
        network.set("\(path)/escalate", .json(200, try json(IncidentDetail(incident: open))))
        network.set("\(path)/notes", .json(201, note))
        network.set("triage.example.com/api/ops/alertmanager_create_silence", .json(200, #"{"dispatched":true}"#))
        for action in [IncidentAction.acknowledge, .falseAlarm, .resolve, .escalate, .addNote, .silence(.twoHours)] {
            let before = health.contacts
            #expect(await store.perform(action, on: "a", note: "m"))
            #expect(health.contacts == before + 1, "\(action)")
        }
        let before = health.contacts
        await store.loadContext("a") // no route
        #expect(health.contacts == before)
        network.set(path, .json(200, try json(IncidentDetail(incident: open))))
        network.set("\(path)/timeline", .json(200, "[]"))
        await store.loadContext("a")
        #expect(health.contacts == before + 1)

        store.invalidate()
        await store.loadContext("a")
        #expect(await store.perform(.acknowledge, on: "a") == false)
        #expect(health.contacts == before + 1)
    }

    @Test func backgroundRunAsksForTheNextOneFirst() async throws {
        become("owner", watchdog: "read-only")
        let session = session()
        try await session.signIn(server: home, apiToken: "sign-in")
        session.setBackgroundHealthEnabled(true)
        network.api(.failure(.timedOut))
        network.watchdog("alerting")
        #expect(await session.runBackgroundHealthCheck() == .notified)
        #expect(recorder.scheduled.count == 2 && recorder.alerts.count == 1)
    }

    /// Between a reboot and the first unlock, "no session" does not mean "signed out".
    @Test func lockedKeychainDoesNotCancelTheSchedule() async throws {
        struct Locked: CredentialStore {
            func load() throws -> StoredSession? { throw KeychainError(status: -25308) }
            func save(_ session: StoredSession) throws { throw KeychainError(status: -25308) }
            func clear() throws {}
        }
        defaults.set(true, forKey: "triage.background-health.enabled")
        let session = TriageSession(credentials: Locked(), transport: network, network: FakePath(), backgroundHealth: recorder.system, defaults: defaults)
        #expect(await session.runBackgroundHealthCheck() == .skipped)
        #expect(recorder.cancels == 0 && recorder.scheduled.count == 1)
    }
}
