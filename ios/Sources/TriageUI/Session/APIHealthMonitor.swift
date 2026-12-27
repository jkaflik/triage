import Foundation
import Observation
import TriageKit

/// Why the Triage API could not be reached, as far as this phone can tell.
public enum UnreachableReason: Hashable, Sendable {
    case timeout
    case cannotConnect
    case serverError(Int)
    case tlsError
    case other

    init(_ error: any Error) {
        switch error as? TriageAPIError {
        case .unreachable(let code):
            switch code {
            case .timedOut: self = .timeout
            case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .networkConnectionLost: self = .cannotConnect
            case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
                 .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
                 .clientCertificateRequired: self = .tlsError
            default: self = .other
            }
        case .server(let status, _, _): self = .serverError(status)
        default: self = .other
        }
    }
}

/// What the external Watchdog adds to a failed check. Ages are in seconds since the last heartbeat.
public enum WatchdogCheckResult: Hashable, Sendable {
    case notConfigured
    case checking
    case confirmedPrimaryDown(ageSec: Int?)
    case watchdogReportsHealthy(ageSec: Int?)
    case watchdogUnreachable
    /// It answered, but has never had a heartbeat, or refused to say.
    case inconclusive
}

public enum HealthState: Hashable, Sendable {
    /// Before the first check, and while the network is coming back.
    case unknown
    case healthy(lastContact: Date)
    /// This phone has no network. That says nothing about the server.
    case deviceOffline
    case apiUnreachable(since: Date, reason: UnreachableReason, watchdog: WatchdogCheckResult)
}

/// Tells apart "the server is down" from "this phone is cut off", for one signed-in session.
///
/// Any answer from the server counts as contact. A failure anywhere only leads to a check of `GET /healthz`, and
/// if that fails too while the phone has a network, the external Watchdog is asked for a second opinion.
@MainActor @Observable
public final class APIHealthMonitor {
    public private(set) var state: HealthState = .unknown
    public private(set) var lastSuccessfulContactAt: Date?
    /// Assumed until iOS says otherwise.
    public private(set) var isNetworkAvailable = true
    /// As the server last published it. `nil` if there is none, or its address is not one this app would use.
    public private(set) var watchdogConfig: WatchdogConfig?
    /// The Watchdog's latest answer, received at ``watchdogCheckedAt``.
    public private(set) var watchdogStatus: WatchdogStatus?
    public private(set) var watchdogCheckedAt: Date?
    /// The latest attempt to ask the Watchdog brought no usable answer.
    public private(set) var isWatchdogSilent = false
    public var isRefreshingWatchdog: Bool { watchdogRequest != nil }
    public var isChecking: Bool { check != nil }

    /// Called on every contact with the server.
    @ObservationIgnored var onContact: () -> Void = {}

    private struct Running {
        let id: Int
        let task: Task<Void, Never>
    }

    private enum WatchdogAnswer {
        case verdict(WatchdogCheckResult)
        /// The question never left this phone.
        case phoneIsCutOff
    }

    private var check: Running?
    /// The only request to the Watchdog at any time. Everybody who wants to know waits for the same one.
    private var watchdogRequest: Running?
    @ObservationIgnored private var tasksStarted = 0
    @ObservationIgnored private var lastAnswer: WatchdogAnswer?
    @ObservationIgnored private var answers = 0
    @ObservationIgnored private var lastCheckAt: Date?
    /// Counts contacts, so a failed check can tell that the server has answered someone else meanwhile.
    @ObservationIgnored private(set) var contacts = 0
    /// Survives a loss of the network, which does not end an outage.
    @ObservationIgnored private var outageStartedAt: Date?
    @ObservationIgnored private(set) var isInvalidated = false
    @ObservationIgnored private var pathUpdates: Task<Void, Never>?

    private let api: TriageAPIClient
    private let transport: any HTTPTransport
    private let network: any NetworkPathMonitoring
    private let allowInsecureLoopbackHTTP: Bool
    private let now: @Sendable () -> Date

    /// During an outage every reconnect fails. The Watchdog should not be asked each time.
    private static let recheckInterval: TimeInterval = 10

    /// - Parameter transport: Has to belong to the session, so that nothing outlives it.
    init(
        api: TriageAPIClient, transport: any HTTPTransport, network: any NetworkPathMonitoring,
        watchdog: WatchdogConfig? = nil, allowInsecureLoopbackHTTP: Bool = false,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.api = api
        self.transport = transport
        self.network = network
        self.allowInsecureLoopbackHTTP = allowInsecureLoopbackHTTP
        self.now = now
        setWatchdog(watchdog)
        pathUpdates = Task { [weak self, network] in
            for await status in network.updates() { self?.setNetwork(status) }
        }
    }

    /// Ends this object's life when its session is replaced or signed out. Late answers change nothing.
    func invalidate() {
        isInvalidated = true
        pathUpdates?.cancel()
        cancelCheck()
        onContact = {}
        setWatchdog(nil)
        state = .unknown
    }

    // MARK: What others found out

    /// The server has answered somebody in this session.
    func recordContact() {
        guard !isInvalidated else { return }
        let date = now()
        contacts += 1
        lastSuccessfulContactAt = date
        outageStartedAt = nil
        if isNetworkAvailable { state = .healthy(lastContact: date) }
        onContact()
    }

    /// Something in this session could not reach the server. Finds out whether that is more than a hiccup.
    func reportFailure() {
        guard !isInvalidated, isNetworkAvailable else { return }
        if case .apiUnreachable = state, let lastCheckAt, abs(now().timeIntervalSince(lastCheckAt)) < Self.recheckInterval { return }
        startCheck()
    }

    func setWatchdog(_ config: WatchdogConfig?) {
        let usable = config.flatMap { try? client(for: $0) }?.config
        guard usable != watchdogConfig else { return }
        cancelWatchdogRequest()
        lastAnswer = nil
        watchdogConfig = usable
        watchdogStatus = nil
        watchdogCheckedAt = nil
        isWatchdogSilent = false
    }

    private func setNetwork(_ status: NetworkPathStatus) {
        guard !isInvalidated else { return }
        let wasAvailable = isNetworkAvailable
        isNetworkAvailable = status == .satisfied
        if !isNetworkAvailable {
            cancelCheck()
            state = .deviceOffline
        } else if !wasAvailable {
            state = .unknown
            startCheck()
        }
    }

    /// Asks iOS directly instead of waiting to be told, for a launch in the background.
    func updateNetwork() async {
        if let status = await network.currentStatus() { setNetwork(status) }
    }

    // MARK: Checking

    /// Asks both the server and the Watchdog, whatever the server says.
    public func checkEverything() async {
        async let server: Void = checkNow()
        async let watchdog: Void = refreshWatchdogStatus()
        _ = await (server, watchdog)
    }

    /// Asks `GET /healthz`, and the Watchdog if that fails. Joins a check that is already running.
    public func checkNow() async {
        guard !isInvalidated else { return }
        startCheck()
        await settle()
    }

    /// Like ``checkNow()``, but ignores a check left over from before the app was suspended, and stops when the
    /// caller is cancelled.
    func checkAfresh() async {
        guard !isInvalidated, !Task.isCancelled else { return }
        cancelCheck()
        startCheck()
        await withTaskCancellationHandler { await settle() } onCancel: {
            Task { @MainActor in self.cancelCheck() }
        }
    }

    private func startCheck() {
        guard check == nil else { return }
        tasksStarted += 1
        let id = tasksStarted
        lastCheckAt = now()
        check = Running(id: id, task: Task {
            await runCheck(id)
            if check?.id == id { check = nil }
        })
    }

    private func cancelCheck() {
        check?.task.cancel()
        check = nil
        cancelWatchdogRequest() // the check may be waiting for it
    }

    private func cancelWatchdogRequest() {
        watchdogRequest?.task.cancel()
        watchdogRequest = nil
    }

    private func settle() async {
        while let check { await check.task.value }
    }

    private func runCheck(_ id: Int) async {
        guard isNetworkAvailable else {
            state = .deviceOffline
            return
        }
        let contactsBefore = contacts, answersBefore = answers
        do {
            try await api.checkHealth()
            if check?.id == id { recordContact() }
        } catch is CancellationError {
        } catch {
            guard check?.id == id, contacts == contactsBefore else { return }
            guard !Self.isCutOff(error) else {
                state = .deviceOffline
                return
            }
            let since = outageStartedAt ?? now()
            // The previous verdict stays until there is a new one, so the message does not flicker.
            var verdict = watchdogConfig == nil ? WatchdogCheckResult.notConfigured : .checking
            if watchdogConfig != nil, case .apiUnreachable(_, _, let previous) = state, previous != .notConfigured { verdict = previous }
            state = .apiUnreachable(since: since, reason: UnreachableReason(error), watchdog: verdict)
            // Someone else may have asked the Watchdog while the server kept this check waiting.
            if answers != answersBefore, let lastAnswer { apply(lastAnswer) } else { await askWatchdog() }
            // It is an outage only now: the Watchdog could have shown that this phone is the problem.
            if check?.id == id, case .apiUnreachable = state { outageStartedAt = since }
        }
    }

    /// iOS itself refused to send anything, although some network is there.
    private static func isCutOff(_ error: any Error) -> Bool {
        guard case TriageAPIError.unreachable(let code) = error else { return false }
        return [.notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff, .callIsActive].contains(code)
    }

    // MARK: Watchdog

    /// Brings ``watchdogStatus`` up to date, and with it the verdict on an outage that is already known. Joins a
    /// request that is already running.
    public func refreshWatchdogStatus() async { await askWatchdog() }

    private func client(for config: WatchdogConfig) throws -> WatchdogClient {
        try WatchdogClient(config: config, transport: transport, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
    }

    private func askWatchdog() async {
        if let watchdogRequest { return await watchdogRequest.task.value }
        guard !isInvalidated, let config = watchdogConfig, let client = try? client(for: config) else { return }
        tasksStarted += 1
        let id = tasksStarted
        let request = Running(id: id, task: Task {
            let result: Result<WatchdogStatus, any Error>
            do { result = .success(try await client.fetchStatus()) } catch { result = .failure(error) }
            guard watchdogRequest?.id == id else { return } // cancelled, and nobody is waiting for it anymore
            watchdogRequest = nil
            receive(result)
        })
        watchdogRequest = request
        await request.task.value
    }

    private func receive(_ result: Result<WatchdogStatus, any Error>) {
        let answer: WatchdogAnswer
        switch result {
        case .success(let status):
            watchdogStatus = status
            watchdogCheckedAt = now()
            answer = switch status.status {
            case .healthy: .verdict(.watchdogReportsHealthy(ageSec: status.secondsSinceHeartbeat))
            case .alerting: .verdict(.confirmedPrimaryDown(ageSec: status.secondsSinceHeartbeat))
            case .waiting, .unknown: .verdict(.inconclusive)
            }
        case .failure(is CancellationError): return
        case .failure(let error) where Self.isCutOff(error): answer = .phoneIsCutOff
        case .failure(TriageAPIError.unreachable): answer = .verdict(.watchdogUnreachable)
        case .failure: answer = .verdict(.inconclusive)
        }
        if case .success = result { isWatchdogSilent = false } else { isWatchdogSilent = true }
        lastAnswer = answer
        answers += 1
        apply(answer)
    }

    /// The Watchdog has a say only in an outage. Otherwise ``state`` stays as it is.
    private func apply(_ answer: WatchdogAnswer) {
        guard case .apiUnreachable(let since, let reason, _) = state else { return }
        switch answer {
        case .verdict(let verdict): state = .apiUnreachable(since: since, reason: reason, watchdog: verdict)
        case .phoneIsCutOff: state = .deviceOffline
        }
    }
}
