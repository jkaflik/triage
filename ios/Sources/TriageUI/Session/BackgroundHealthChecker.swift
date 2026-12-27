import Foundation
import Observation
import TriageKit
#if os(iOS)
import BackgroundTasks
import UserNotifications
#endif

/// Fixed wording only: this shows on the Lock Screen, where neither addresses nor server replies belong.
public struct HealthAlert: Hashable, Sendable {
    /// Always the same, so a repeated alert replaces the previous one.
    public static let identifier = "triage.health.unreachable"

    public let isConfirmedByWatchdog: Bool

    public var title: String { L("Triage API Unreachable") }
    public var body: String {
        isConfirmedByWatchdog
            ? L("The external Watchdog no longer hears from your Triage server. Check your infrastructure.")
            : L("Your Triage server did not respond. Check your infrastructure.")
    }
}

/// Background scheduling and local notifications, replaceable in tests.
public struct BackgroundHealthSystem: Sendable {
    /// Replaces a request that is still waiting. Throws if iOS does not allow background refresh.
    public var schedule: @MainActor @Sendable (_ earliest: Date) throws -> Void
    public var cancel: @MainActor @Sendable () -> Void
    public var notify: @Sendable (HealthAlert) async throws -> Void

    public init(
        schedule: @escaping @MainActor @Sendable (_ earliest: Date) throws -> Void,
        cancel: @escaping @MainActor @Sendable () -> Void,
        notify: @escaping @Sendable (HealthAlert) async throws -> Void
    ) {
        self.schedule = schedule
        self.cancel = cancel
        self.notify = notify
    }

    /// Has to be listed under `BGTaskSchedulerPermittedIdentifiers` in the app's `Info.plist`.
    public static let taskIdentifier = "\(Bundle.main.bundleIdentifier ?? "com.triage.app").health-refresh"

    #if os(iOS)
    public static func live() -> BackgroundHealthSystem {
        BackgroundHealthSystem(
            schedule: { earliest in
                let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
                request.earliestBeginDate = earliest
                try BGTaskScheduler.shared.submit(request)
            },
            cancel: { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier) },
            notify: { alert in
                let content = UNMutableNotificationContent()
                content.title = alert.title
                content.body = alert.body
                content.sound = .default
                content.interruptionLevel = .timeSensitive
                try await UNUserNotificationCenter.current()
                    .add(UNNotificationRequest(identifier: HealthAlert.identifier, content: content, trigger: nil))
            }
        )
    }
    #else
    public static func live() -> BackgroundHealthSystem {
        BackgroundHealthSystem(schedule: { _ in }, cancel: {}, notify: { _ in })
    }
    #endif
}

/// Checks now and then whether the server is still up while the app is closed, if the user wants that.
///
/// iOS decides when, and whether at all. This is an extra for the external Watchdog, never a replacement.
@MainActor @Observable
public final class BackgroundHealthChecker {
    public enum Outcome: Hashable, Sendable {
        /// Turned off, or nobody is signed in.
        case skipped
        /// iOS ran out of patience, or the session ended meanwhile.
        case interrupted
        case deviceOffline
        case healthy
        /// The Watchdog still hears from the server, so the problem is on this phone's side.
        case serverIsFineElsewhere
        /// Down, but the user has been told recently.
        case alreadyNotified
        case notified
        case couldNotNotify
    }

    /// Off until the user turns it on. A choice about this phone, so it outlives the account.
    public private(set) var isEnabled: Bool
    /// iOS refused the last request, for example because Background App Refresh is off.
    public private(set) var isRefusedBySystem = false

    @ObservationIgnored private var lastAlertAt: Date? {
        didSet { defaults.set(lastAlertAt, forKey: Key.lastAlert) }
    }
    private let system: BackgroundHealthSystem
    private let defaults: UserDefaults
    private let now: @Sendable () -> Date
    private let confirmationDelay: Duration

    private enum Key {
        static let enabled = "triage.background-health.enabled"
        static let lastAlert = "triage.background-health.last-alert"
    }

    static let interval: TimeInterval = 15 * 60
    static let cooldown: TimeInterval = 30 * 60

    init(
        system: BackgroundHealthSystem, defaults: UserDefaults, confirmationDelay: Duration = .seconds(2),
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.system = system
        self.defaults = defaults
        self.confirmationDelay = confirmationDelay
        self.now = now
        isEnabled = defaults.bool(forKey: Key.enabled)
        lastAlertAt = defaults.object(forKey: Key.lastAlert) as? Date
    }

    func setEnabled(_ isEnabled: Bool, isSignedIn: Bool) {
        self.isEnabled = isEnabled
        defaults.set(isEnabled, forKey: Key.enabled)
        updateSchedule(isSignedIn: isSignedIn)
    }

    /// Asks iOS for the next check, or takes the request back if there is nothing to check.
    func updateSchedule(isSignedIn: Bool) {
        guard isEnabled, isSignedIn else {
            isRefusedBySystem = false
            return system.cancel()
        }
        do {
            try system.schedule(now().addingTimeInterval(Self.interval))
            isRefusedBySystem = false
        } catch { isRefusedBySystem = true }
    }

    /// The next outage is news again.
    func recovered() {
        if lastAlertAt != nil { lastAlertAt = nil }
    }

    /// One background check. Cancel the surrounding task to stop it early.
    func run(_ health: APIHealthMonitor) async -> Outcome {
        guard isEnabled, !health.isInvalidated else { return .skipped }
        await health.updateNetwork()
        guard !Task.isCancelled else { return .interrupted }
        guard health.isNetworkAvailable else { return .deviceOffline }

        // From here on any answer to anybody in the app proves that the server is up.
        let contacts = health.contacts
        await health.checkAfresh()
        if let settled = settle(health, since: contacts) { return settled }
        if !Self.isConfirmed(health.state) {
            // One failure from a phone that has just woken up proves little.
            try? await Task.sleep(for: confirmationDelay)
            if let settled = settle(health, since: contacts) { return settled }
            await health.checkAfresh()
            if let settled = settle(health, since: contacts) { return settled }
        }
        // The checks took a while. If the network has gone since, they say nothing about the server.
        await health.updateNetwork()
        if let settled = settle(health, since: contacts) { return settled }

        if let lastAlertAt, (0..<Self.cooldown).contains(now().timeIntervalSince(lastAlertAt)) { return .alreadyNotified }
        do {
            try await system.notify(HealthAlert(isConfirmedByWatchdog: Self.isConfirmed(health.state)))
        } catch { return .couldNotNotify }
        // If the user has signed out or the server has answered meanwhile, the next outage is news again.
        if !health.isInvalidated, health.contacts == contacts { lastAlertAt = now() }
        return .notified
    }

    /// The outcome if there is nothing to report.
    /// - Parameter contacts: ``APIHealthMonitor/contacts`` from before the first check.
    private func settle(_ health: APIHealthMonitor, since contacts: Int) -> Outcome? {
        guard !Task.isCancelled, !health.isInvalidated, isEnabled else { return .interrupted }
        guard health.contacts == contacts else { return .healthy }
        return switch health.state {
        case .healthy: .healthy
        case .deviceOffline: .deviceOffline
        case .unknown: .interrupted
        case .apiUnreachable(_, _, .watchdogReportsHealthy): .serverIsFineElsewhere
        case .apiUnreachable: nil
        }
    }

    private static func isConfirmed(_ state: HealthState) -> Bool {
        if case .apiUnreachable(_, _, .confirmedPrimaryDown) = state { true } else { false }
    }
}
