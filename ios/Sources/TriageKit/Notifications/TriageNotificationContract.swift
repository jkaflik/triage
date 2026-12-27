import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif

/// Names shared between the server's APNs payloads and the app.
public enum TriageNotificationContract {
    public enum Category: String, CaseIterable, Sendable {
        case incident = "TRIAGE_INCIDENT"
        case incidentAlertmanager = "TRIAGE_INCIDENT_ALERTMANAGER"
        case incidentCritical = "TRIAGE_INCIDENT_CRITICAL"

        /// Lock-screen actions, most important first. Only Alertmanager incidents have something to silence,
        /// and critical ones offer it in the app only: muting one for two hours should not be a single tap.
        public var actions: [Action] {
            switch self {
            case .incident, .incidentCritical: [.ack, .falseAlarm]
            case .incidentAlertmanager: [.ack, .falseAlarm, .silence2h]
            }
        }
    }

    public enum Action: String, CaseIterable, Sendable {
        case ack = "ACTION_ACK"
        case falseAlarm = "ACTION_FALSE_ALARM"
        case silence2h = "ACTION_SILENCE_2H"

        public var title: String {
            switch self {
            case .ack: L("Acknowledge")
            case .falseAlarm: L("False alarm")
            case .silence2h: L("Silence 2h")
            }
        }

        public var systemImage: String {
            switch self {
            case .ack: "checkmark.circle"
            case .falseAlarm: "bell.slash"
            case .silence2h: "moon.zzz"
            }
        }

        /// Acknowledging is instant. Actions that stand other responders down or mute an alert need the
        /// phone's owner.
        public var requiresAuthentication: Bool { self != .ack }
        public var isDestructive: Bool { self == .falseAlarm }
    }

    #if canImport(UserNotifications)
    /// Categories to register at every launch, before any notification can arrive.
    public static func makeCategories() -> Set<UNNotificationCategory> {
        Set(Category.allCases.map { category in
            UNNotificationCategory(
                identifier: category.rawValue,
                actions: category.actions.map(makeAction),
                intentIdentifiers: [],
                options: []
            )
        })
    }

    // No action uses `.foreground`: all of them run in the background without opening the app.
    private static func makeAction(_ action: Action) -> UNNotificationAction {
        var options: UNNotificationActionOptions = []
        if action.requiresAuthentication { options.insert(.authenticationRequired) }
        if action.isDestructive { options.insert(.destructive) }
        return UNNotificationAction(
            identifier: action.rawValue, title: action.title, options: options,
            icon: UNNotificationActionIcon(systemImageName: action.systemImage)
        )
    }
    #endif
}

public enum NotificationInterruptionLevel: String, Codable, Hashable, Sendable {
    case passive
    case active
    case timeSensitive = "time-sensitive"
    case critical
}

/// The text-only content of a Triage push.
///
/// By design there is no field for an image, clip, or URL. Media stays on the local network and is
/// fetched by ``CameraMediaClient`` after the app opens.
public struct TriageNotificationPayload: Hashable, Sendable {
    public var incidentID: String
    public var severity: IncidentSeverity
    public var interruptionLevel: NotificationInterruptionLevel
    public var escalationStep: Int?
    public var isTest: Bool
    public var category: TriageNotificationContract.Category?
    /// The adapter that raised the incident, for example `alertmanager`. Older servers leave it out.
    public var sourceType: String?
    /// Whose notification this is. Older servers leave it out.
    public var origin: IncidentOrigin

    public init(
        incidentID: String, severity: IncidentSeverity = .unknown,
        interruptionLevel: NotificationInterruptionLevel = .active,
        escalationStep: Int? = nil, isTest: Bool = false,
        category: TriageNotificationContract.Category? = nil, sourceType: String? = nil,
        origin: IncidentOrigin = IncidentOrigin()
    ) {
        self.incidentID = incidentID
        self.severity = severity
        self.interruptionLevel = interruptionLevel
        self.escalationStep = escalationStep
        self.isTest = isTest
        self.category = category
        self.sourceType = sourceType
        self.origin = origin
    }

    /// Whether this came from Alertmanager, or `nil` when the payload does not say.
    public var isAlertmanager: Bool? {
        if let sourceType, !sourceType.isEmpty { return sourceType == Incident.alertmanagerSource }
        return category == .incidentAlertmanager ? true : nil
    }

    /// Returns `nil` for notifications that do not reference an incident, such as a test push.
    public init?(userInfo: [AnyHashable: Any]) {
        guard let id = userInfo["incident_id"] as? String, !id.isEmpty else { return nil }
        let aps = userInfo["aps"] as? [AnyHashable: Any]
        let level = (userInfo["interruption_level"] ?? aps?["interruption-level"]) as? String
        self.init(
            incidentID: id,
            severity: (userInfo["severity"] as? String).flatMap(IncidentSeverity.init(wireValue:)) ?? .unknown,
            interruptionLevel: level
                .map { $0.replacingOccurrences(of: "_", with: "-") }
                .flatMap(NotificationInterruptionLevel.init(rawValue:)) ?? .active,
            escalationStep: Self.integer(userInfo["escalation_step"]),
            isTest: (userInfo["is_test"] as? Bool) ?? false,
            category: (aps?["category"] as? String).flatMap(TriageNotificationContract.Category.init(rawValue:)),
            sourceType: userInfo["source_type"] as? String,
            origin: IncidentOrigin(userInfo: userInfo)
        )
    }

    private static func integer(_ value: Any?) -> Int? {
        (value as? Int) ?? (value as? String).flatMap(Int.init)
    }

    /// Key paths in a payload that would break the "no media over APNs" rule. Empty for a valid payload.
    ///
    /// The app ignores such fields rather than dropping the alert; this is for tests and diagnostics.
    public static func mediaViolations(in userInfo: [AnyHashable: Any]) -> [String] {
        let forbiddenWords = ["image", "photo", "picture", "media", "attachment", "snapshot", "thumbnail", "video", "clip", "stream", "url"]
        let forbiddenExtensions = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".mp4", ".mov", ".m3u8", ".mjpeg"]
        var found: [String] = []

        func visit(_ value: Any, path: String) {
            if let dictionary = value as? [AnyHashable: Any] {
                for (key, child) in dictionary {
                    let name = String(describing: key.base)
                    let childPath = path.isEmpty ? name : "\(path).\(name)"
                    if forbiddenWords.contains(where: name.lowercased().contains) { found.append(childPath) }
                    else { visit(child, path: childPath) }
                }
            } else if let array = value as? [Any] {
                for (index, child) in array.enumerated() { visit(child, path: "\(path)[\(index)]") }
            } else if let text = (value as? String)?.lowercased() {
                if text.contains("://") || text.hasPrefix("data:") || forbiddenExtensions.contains(where: text.contains) {
                    found.append(path)
                }
            }
        }
        visit(userInfo, path: "")
        return found.sorted()
    }
}
