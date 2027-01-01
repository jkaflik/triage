import BackgroundTasks
import TriageKit
import TriageUI
import UIKit
import UserNotifications

@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate {
    let session: TriageSession
    private let isScreenshotSession: Bool
    private let activities = LiveActivityController()

    override init() {
        let made = AppDelegate.makeSession()
        self.session = made.session
        self.isScreenshotSession = made.isScreenshot
        super.init()
    }

    private static func makeSession() -> (session: TriageSession, isScreenshot: Bool) {
        #if DEBUG
        if let rawURL = ProcessInfo.processInfo.environment["TRIAGE_SCREENSHOT_SERVER"],
           let server = try? ServerConfiguration(userInput: rawURL, allowInsecureLoopbackHTTP: true) {
            let token = ProcessInfo.processInfo.environment["TRIAGE_SCREENSHOT_TOKEN"] ?? "screenshot-demo-token"
            let stored = StoredSession(server: server, credential: .apiToken(token))
            let suiteName = "triage.screenshot.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: suiteName) ?? .standard
            defaults.set(true, forKey: "triage.setup-complete")
            defaults.set("jan.kowalski", forKey: "triage.contact-id")
            defaults.set("dev-jan-iphone", forKey: "triage.device-id")
            let pushSystem = PushSystem(
                supportsCriticalAlerts: true,
                permissions: {
                    PushPermissions(
                        isDetermined: true,
                        isAllowed: true,
                        timeSensitive: .enabled,
                        criticalAlerts: .enabled
                    )
                },
                requestAuthorization: {},
                requestDeviceToken: {}
            )
            return (
                TriageSession(
                    credentials: InMemoryScreenshotCredentials(stored),
                    pushSystem: pushSystem,
                    environment: AppDelegate.apnsEnvironment,
                    defaults: defaults,
                    allowInsecureLoopbackHTTP: true
                ),
                true
            )
        }
        #endif
        let sharedDefaults = TriageSharedConfig.sharedDefaults()
        let credentials = KeychainCredentialStore(accessGroup: TriageSharedConfig.keychainAccessGroup())
        return (
            TriageSession(
                credentials: credentials,
                pushSystem: .live(supportsCriticalAlerts: AppDelegate.supportsCriticalAlerts),
                environment: AppDelegate.apnsEnvironment,
                sharedDefaults: sharedDefaults
            ),
            false
        )
    }

    /// Resolves the APNs environment from `embedded.mobileprovision` first (matching the actual signing
    /// entitlement even on Development-signed Release device builds), falling back to `TriageAPNsEnvironment`
    /// in `Info.plist` for App Store / TestFlight / Simulator builds.
    private static var apnsEnvironment: APNsEnvironment {
        APNsEnvironment.resolve(bundle: .main)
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
        #if DEBUG
        if isScreenshotSession {
            let env = ProcessInfo.processInfo.environment
            if let incidentID = env["TRIAGE_SCREENSHOT_INCIDENT_ID"], !incidentID.isEmpty {
                session.open(incidentID: incidentID)
            }
            if let filename = env["TRIAGE_SCREENSHOT_FILENAME"], !filename.isEmpty {
                Task { @MainActor [weak self] in
                    await self?.captureScreenshot(named: filename)
                }
            }
        }
        #endif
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
            if case .completed = outcome {
                _ = try? await session.api?.fetchMe()
            }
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

#if DEBUG
private extension AppDelegate {
    func captureScreenshot(named filename: String) async {
        guard isScreenshotSession else { return }
        let env = ProcessInfo.processInfo.environment
        let incidentID = env["TRIAGE_SCREENSHOT_INCIDENT_ID"] ?? ""
        let scrollY = Double(env["TRIAGE_SCREENSHOT_SCROLL_Y"] ?? "") ?? 0

        var ready = false
        for _ in 0..<80 {
            if let connected = session.connected {
                let store = connected.store
                let push = connected.push
                if store.loadError != nil { return }
                let listReady = store.hasLoaded && !store.incidents.isEmpty
                let pushReady = push.contactCheck == .loaded && push.contactID != nil
                if incidentID.isEmpty {
                    if listReady && pushReady {
                        ready = true
                        break
                    }
                } else {
                    if store.contextErrors[incidentID] != nil { return }
                    if listReady && store.contexts[incidentID] != nil {
                        ready = true
                        break
                    }
                }
            }
            try? await Task.sleep(for: .milliseconds(150))
        }
        guard ready, let connected = session.connected else { return }

        // Verify detail media / chart backends respond cleanly before accepting capture.
        if !incidentID.isEmpty, let incident = connected.store.incidents[incidentID] {
            if incident.hasPromqlTrigger {
                guard let promql = try? await connected.api.fetchIncidentPromql(incidentID: incidentID, range: .h1),
                      promql.configured, !promql.series.isEmpty else {
                    return
                }
            }
            if let snap = incident.snapshotEvidence.first {
                guard let bytes = try? await connected.store.media.fetchEvidence(snap),
                      let decoded = UIImage(data: bytes),
                      decoded.size.width > 100 else {
                    return
                }
            }
        }

        // Wait for SwiftUI layout, chart animation, or async camera image to settle.
        try? await Task.sleep(for: .milliseconds(incidentID.isEmpty ? 900 : 1800))

        // Reject active non-refresh spinners or rendered error states so incomplete/failed views never write a PNG.
        guard let window = Self.keyWindow(),
              !Self.containsVisibleSpinner(in: window),
              !Self.containsRenderedError(in: window) else { return }

        // Optional vertical scroll to frame chart/content cleanly above the bottom action bar.
        if scrollY > 0, let scrollView = Self.primaryScrollView(in: window) {
            let maxY = max(0, scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height)
            let targetY = min(CGFloat(scrollY), maxY)
            scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: targetY), animated: false)
            scrollView.layoutIfNeeded()
            try? await Task.sleep(for: .milliseconds(250))
        }

        // Reject error states so broken captures fail loudly instead of writing a PNG.
        if connected.store.loadError != nil { return }
        if !incidentID.isEmpty && connected.store.contextErrors[incidentID] != nil { return }

        let bounds = window.bounds
        let format = UIGraphicsImageRendererFormat()
        format.scale = window.screen.scale
        format.opaque = true

        let image = UIGraphicsImageRenderer(bounds: bounds, format: format).image { ctx in
            window.drawHierarchy(in: bounds, afterScreenUpdates: true)
            Self.drawMarketingChrome(in: ctx.cgContext, bounds: bounds, safeArea: window.safeAreaInsets)
        }
        guard let data = image.pngData() else { return }
        let tmp = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let staging = tmp.appendingPathComponent(".\(filename).part")
        let target = tmp.appendingPathComponent(filename)
        try? FileManager.default.removeItem(at: target)
        try? data.write(to: staging, options: .atomic)
        try? FileManager.default.moveItem(at: staging, to: target)
    }

    static func drawMarketingChrome(in cg: CGContext, bounds: CGRect, safeArea: UIEdgeInsets) {
        let topHeight = max(safeArea.top, 54)
        let ink = UIColor.label

        // Time on left ("9:41")
        let timeFont = UIFont.systemFont(ofSize: 16, weight: .semibold)
        let timeAttrs: [NSAttributedString.Key: Any] = [.font: timeFont, .foregroundColor: ink]
        let timeStr = NSAttributedString(string: "9:41", attributes: timeAttrs)
        let timeSize = timeStr.size()
        timeStr.draw(at: CGPoint(x: 34, y: (topHeight - timeSize.height) / 2 - 2))

        // Dynamic Island pill centered
        let pillW: CGFloat = 122
        let pillH: CGFloat = 35
        let pillRect = CGRect(x: (bounds.width - pillW) / 2, y: 11, width: pillW, height: pillH)
        let pillPath = UIBezierPath(roundedRect: pillRect, cornerRadius: pillH / 2)
        UIColor.black.setFill()
        pillPath.fill()

        // Status icons on right (cellular, wifi, battery)
        let symCfg = UIImage.SymbolConfiguration(pointSize: 13.5, weight: .semibold)
        let icons: [(String, CGFloat)] = [
            ("cellularbars", 18),
            ("wifi", 17),
            ("battery.100percent", 26),
        ]
        var cursorX = bounds.width - 26
        for (name, width) in icons.reversed() {
            cursorX -= width
            if let sym = UIImage(systemName: name, withConfiguration: symCfg)?.withTintColor(ink, renderingMode: .alwaysOriginal) {
                let sz = sym.size
                let y = (topHeight - sz.height) / 2 - 2
                sym.draw(in: CGRect(x: cursorX + (width - sz.width) / 2, y: y, width: sz.width, height: sz.height))
            }
            cursorX -= 5
        }

        // Home indicator pill at bottom
        let homeW: CGFloat = 138
        let homeH: CGFloat = 5
        let homeRect = CGRect(x: (bounds.width - homeW) / 2, y: bounds.height - 13, width: homeW, height: homeH)
        UIColor.label.withAlphaComponent(0.85).setFill()
        UIBezierPath(roundedRect: homeRect, cornerRadius: homeH / 2).fill()
    }

    static func keyWindow() -> UIWindow? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)
    }

    static func containsVisibleSpinner(in view: UIView) -> Bool {
        if view.isHidden || view.alpha <= 0.01 || view is UIRefreshControl {
            return false
        }
        if let indicator = view as? UIActivityIndicatorView, indicator.isAnimating {
            return true
        }
        return view.subviews.contains { containsVisibleSpinner(in: $0) }
    }

    static func containsRenderedError(in view: UIView) -> Bool {
        if view.isHidden || view.alpha <= 0.01 { return false }
        let markers = ["Try Again", "Couldn’t load", "doesn’t understand", "Choose who this phone rings for"]
        let texts = [
            (view as? UILabel)?.text,
            (view as? UIButton)?.currentTitle,
            view.accessibilityLabel,
            view.accessibilityValue,
        ].compactMap { $0 }
        if texts.contains(where: { text in markers.contains(where: { text.contains($0) }) }) {
            return true
        }
        return view.subviews.contains { containsRenderedError(in: $0) }
    }

    static func primaryScrollView(in view: UIView) -> UIScrollView? {
        var best: UIScrollView?
        func walk(_ node: UIView) {
            if let sv = node as? UIScrollView, !sv.isHidden, sv.contentSize.height > sv.bounds.height + 20 {
                if best == nil || sv.bounds.height > best!.bounds.height {
                    best = sv
                }
            }
            for child in node.subviews { walk(child) }
        }
        walk(view)
        return best
    }
}

private final class InMemoryScreenshotCredentials: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: StoredSession?

    init(_ session: StoredSession) {
        self.stored = session
    }

    func load() throws -> StoredSession? {
        lock.withLock { stored }
    }

    func save(_ session: StoredSession) throws {
        lock.withLock { stored = session }
    }

    func clear() throws {
        lock.withLock { stored = nil }
    }
}
#endif
