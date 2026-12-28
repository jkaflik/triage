import Foundation
import TriageKit
import UserNotifications

/// Privacy-preserving Notification Service Extension.
///
/// Outbound APNs pushes stay strictly text-only (zero images or URLs ever pass through Apple's servers).
/// Only when the user explicitly opts in via Settings does this extension fetch a Frigate snapshot directly
/// from the local Triage server over LAN/VPN and attach it to the notification on-device.
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?
    private var inFlightTask: Task<Void, Never>?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()
        let userInfo = request.content.userInfo

        let bundle = Bundle(for: Self.self)
        let appGroupID = TriageSharedConfig.appGroupID(in: bundle)
        let readState: @Sendable () -> SharedExtensionState? = {
            let defaults = TriageSharedConfig.sharedDefaults(appGroupID: appGroupID)
            return TriageSharedConfig.loadExtensionState(in: defaults)
        }

        // Opt-out is the default: deliver immediately with zero Keychain reads or network traffic.
        guard let initialState = readState(), initialState.snapshotsEnabled else {
            contentHandler(mutable)
            return
        }

        guard let payload = TriageNotificationPayload(userInfo: userInfo),
              payload.sourceType?.lowercased() == "frigate",
              !payload.incidentID.isEmpty else {
            contentHandler(mutable)
            return
        }

        Self.sweepStaleTempFiles()
        let accessGroup = TriageSharedConfig.keychainAccessGroup(in: bundle)

        lock.withLock {
            self.contentHandler = contentHandler
            self.bestAttemptContent = mutable
        }

        let task = Task { [weak self] in
            let credentials = KeychainCredentialStore(accessGroup: accessGroup)
            let result = await NotificationSnapshotEnricher.fetchSnapshot(
                payload: payload,
                stateProvider: readState,
                credentials: credentials,
                timeout: .seconds(6)
            )
            guard let self, !Task.isCancelled else { return }
            let attachment: UNNotificationAttachment?
            if case .attached(let snapshot) = result,
               let latest = readState(),
               latest.snapshotsEnabled,
               latest.sessionID == initialState.sessionID {
                attachment = Self.writeAttachment(snapshot)
            } else {
                attachment = nil
            }
            guard !Task.isCancelled else {
                if let url = attachment?.url { try? FileManager.default.removeItem(at: url) }
                return
            }
            self.deliver(attachment: attachment)
        }
        lock.withLock {
            self.inFlightTask = task
        }
    }

    override func serviceExtensionTimeWillExpire() {
        let (task, handler, content) = lock.withLock { () -> (Task<Void, Never>?, ((UNNotificationContent) -> Void)?, UNMutableNotificationContent?) in
            let t = inFlightTask
            let h = contentHandler
            let c = bestAttemptContent
            inFlightTask = nil
            contentHandler = nil
            bestAttemptContent = nil
            return (t, h, c)
        }
        task?.cancel()
        if let handler, let content {
            handler(content)
        }
    }

    private func deliver(attachment: UNNotificationAttachment?) {
        let (handler, content) = lock.withLock { () -> (((UNNotificationContent) -> Void)?, UNMutableNotificationContent?) in
            let h = contentHandler
            let c = bestAttemptContent
            inFlightTask = nil
            contentHandler = nil
            bestAttemptContent = nil
            return (h, c)
        }
        guard let handler, let content else {
            if let url = attachment?.url { try? FileManager.default.removeItem(at: url) }
            return
        }
        if let attachment {
            content.attachments = [attachment]
        }
        handler(content)
    }

    private static var snapshotTempDir: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("triage-push-snapshots", isDirectory: true)
    }

    private static func writeAttachment(_ snapshot: NotificationSnapshotAttachment) -> UNNotificationAttachment? {
        let dir = snapshotTempDir
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let fileURL = dir.appendingPathComponent("snap-\(UUID().uuidString).\(snapshot.fileExtension)")
        do {
            try snapshot.data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return try UNNotificationAttachment(identifier: "triage-snapshot", url: fileURL, options: nil)
        } catch {
            try? FileManager.default.removeItem(at: fileURL)
            return nil
        }
    }

    /// Removes abandoned extension-owned temp files older than 5 minutes without touching active attachments.
    private static func sweepStaleTempFiles() {
        let fm = FileManager.default
        let dir = snapshotTempDir
        guard let entries = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let cutoff = Date().addingTimeInterval(-300)
        for url in entries {
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if modified < cutoff {
                try? fm.removeItem(at: url)
            }
        }
    }
}
