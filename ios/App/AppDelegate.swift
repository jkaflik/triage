import BackgroundTasks
import TriageKit
import TriageUI
import UIKit
import UserNotifications

@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate {
    let session = TriageSession(
        pushSystem: .live(supportsCriticalAlerts: AppDelegate.supportsCriticalAlerts), environment: AppDelegate.apnsEnvironment
    )
    private let activities = LiveActivityController()

    /// Follows the `aps-environment` entitlement, because a token is only valid in the environment that
    /// issued it. Both read the `APS_ENVIRONMENT` build setting.
    private static var apnsEnvironment: APNsEnvironment {
        (Bundle.main.object(forInfoDictionaryKey: "TriageAPNsEnvironment") as? String)
            .flatMap(APNsEnvironment.init(rawValue:)) ?? .production
    }

    /// Set together with the entitlement in `Local.xcconfig`, because an app cannot read its own entitlements.
    private static var supportsCriticalAlerts: Bool {
        Bundle.main.object(forInfoDictionaryKey: "TriageCriticalAlerts") as? String == "YES"
    }

    func application(
        _ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // Both must be in place before launch finishes, or an action that launched the app is lost.
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(TriageNotificationContract.makeCategories())

        // Likewise: iOS ends the app if it launches it for a task that nobody handles.
        BGTaskScheduler.shared.register(forTaskWithIdentifier: BackgroundHealthSystem.taskIdentifier, using: .main) { task in
            MainActor.assumeIsolated { self.checkHealth(for: task) }
        }

        session.activitySink = activities
        LockScreenActions.handler = { [weak self] action, incidentID, origin in
            guard let self else { return .ignored }
            return await perform(
                action.rawValue, payload: TriageNotificationPayload(incidentID: incidentID, origin: origin),
                notificationID: "live-activity", budget: BackgroundBudget()
            )
        }
        Task { [activities, session] in
            await activities.observePushToStartTokens { token in
                session.setLiveActivitiesEnabled(activities.isEnabled)
                await session.didReceive(pushToStartToken: token)
            }
        }
        return true
    }

    /// Completes the task exactly once: when the check is done, or soon after iOS has called time on it.
    private func checkHealth(for task: BGTask) {
        nonisolated(unsafe) let task = task // completed on the main actor only
        let work = Task { [session] in
            let outcome = await session.runBackgroundHealthCheck()
            task.setTaskCompleted(success: outcome != .interrupted)
        }
        task.expirationHandler = { work.cancel() }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        session.setLiveActivitiesEnabled(activities.isEnabled)
        Task { await session.didReceive(deviceToken: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        session.didFailToRegister(error)
    }

    private func handle(_ identifier: String, payload: TriageNotificationPayload?, notificationID: String, budget: BackgroundBudget) async {
        if identifier == UNNotificationDefaultActionIdentifier, let payload {
            session.open(incidentID: payload.incidentID)
            return
        }
        _ = await perform(identifier, payload: payload, notificationID: notificationID, budget: budget)
    }

    /// Returns once the outcome is known and any failure has been reported. Refreshing the incident goes on
    /// under a background task of its own, so it never delays the system's completion handler.
    private func perform(
        _ identifier: String, payload: TriageNotificationPayload?, notificationID: String, budget: BackgroundBudget
    ) async -> NotificationActionDispatcher.Outcome {
        let outcome = await session.runLockScreenAction(
            identifier, payload: payload, notificationID: notificationID, budget: budget, report: Self.reportFailure
        )
        reconcile(after: outcome)
        return outcome
    }

    private func reconcile(after outcome: NotificationActionDispatcher.Outcome) {
        let application = UIApplication.shared
        var background = UIBackgroundTaskIdentifier.invalid
        func finish() {
            application.endBackgroundTask(background)
            background = .invalid
        }
        let work = Task { [session] in
            await session.reconcile(after: outcome)
            finish()
        }
        background = application.beginBackgroundTask(withName: "triage.reconcile") {
            work.cancel()
            MainActor.assumeIsolated { finish() }
        }
    }

    /// A responder who tapped a button and saw it disappear will assume it worked. Say so loudly if not.
    /// Fixed wording only: this shows on the Lock Screen, where nothing from the server belongs.
    @Sendable
    private nonisolated static func reportFailure(
        _ action: TriageNotificationContract.Action, incidentID: String, failure: NotificationActionDispatcher.Failure
    ) async throws {
        let content = UNMutableNotificationContent()
        content.title = failure.title(for: action)
        content.body = failure.message
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["incident_id": incidentID]
        try await UNUserNotificationCenter.current()
            .add(UNNotificationRequest(identifier: "action-failed-\(incidentID)", content: content, trigger: nil))
    }
}

// Not the `async` variants: those call the completion handler on a background thread, where UIKit aborts the
// app while updating its snapshot after a notification action.
extension AppDelegate: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    // The system keeps the app running for about 30 seconds unless the handler is called first. The budget is
    // much smaller and starts here, before anything can wait for the main actor.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let budget = BackgroundBudget()
        let request = response.notification.request
        let action = response.actionIdentifier
        let payload = TriageNotificationPayload(userInfo: request.content.userInfo)
        let notificationID = request.identifier
        nonisolated(unsafe) let finish = completionHandler // called once, on the main actor
        Task { @MainActor in
            await handle(action, payload: payload, notificationID: notificationID, budget: budget)
            finish()
        }
    }
}
