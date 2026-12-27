import CryptoKit
import Foundation

/// Runs lock-screen actions against the API without opening the app.
public struct NotificationActionDispatcher: Sendable {
    public enum Outcome: Hashable, Sendable {
        case completed(TriageNotificationContract.Action, incidentID: String)
        /// Someone else already closed the incident, so there is nothing left to do.
        case alreadyClosed(incidentID: String)
        /// The action did not take effect, or nobody can tell. The responder must be told, or they will
        /// assume it worked.
        case failed(TriageNotificationContract.Action, incidentID: String, Failure)
        /// Not a Triage action: a plain tap, a dismissal, or an unrelated notification.
        case ignored
    }

    /// Why an action failed, in fixed words that are safe on a Lock Screen. Never quotes the server.
    public enum Failure: Error, Hashable, Sendable, CaseIterable {
        case appNotReady
        case signedOut
        case signInExpired
        /// The button belongs to another account, or might, so pressing it must not count for this one.
        case otherAccount
        case notPermitted
        case refused
        case notAlertmanager
        /// An Alertmanager incident without the labels a silence needs.
        case nothingToMatch
        case sourceUnknown
        case silencingUnsupported
        case silenceFailed
        /// The request may have reached the server, but no usable answer came back.
        case unconfirmed

        public var message: String {
            switch self {
            case .appNotReady: L("Triage wasn’t ready, so nothing was sent. Open the app to respond.")
            case .signedOut: L("You’re signed out, so nothing was sent. Open Triage and sign in to respond.")
            case .signInExpired: L("Your sign-in has expired and the incident is unchanged. Open Triage to sign in again.")
            case .otherAccount: L("This alert may belong to another account, so nothing was sent. Open Triage to check the incident.")
            case .notPermitted: L("Your account isn’t allowed to do this. The incident is unchanged.")
            case .refused: L("The server refused this action. The incident is unchanged. Tap to open it.")
            case .notAlertmanager: L("Only Alertmanager alerts can be silenced. The incident is unchanged.")
            case .nothingToMatch: L("This alert has no labels to match, so it wasn’t silenced. It can still fire.")
            case .sourceUnknown: L("Triage couldn’t check this incident, so nothing was silenced. Tap to open it.")
            case .silencingUnsupported: L("This server can’t silence alerts. The alert can still fire.")
            case .silenceFailed: L("Alertmanager didn’t accept the silence. The alert can still fire.")
            case .unconfirmed: L("The server didn’t confirm it, so it may or may not have worked. Tap to check.")
            }
        }

        public func title(for action: TriageNotificationContract.Action) -> String {
            self == .unconfirmed ? L("“\(action.title)” isn’t confirmed") : L("“\(action.title)” didn’t go through")
        }
    }

    private let api: TriageAPIClient

    public init(api: TriageAPIClient) { self.api = api }

    /// - Parameters:
    ///   - notificationID: `UNNotificationRequest.identifier`. The same button on the same notification always
    ///     produces the same idempotency key, so a relaunch cannot repeat the command.
    ///   - limit: Time for everything together: refreshing the sign-in, looking the incident up, and the
    ///     command itself.
    public func handle(
        actionIdentifier: String, payload: TriageNotificationPayload?, notificationID: String, limit: Duration
    ) async -> Outcome {
        let deadline = ContinuousClock.now + limit
        guard let action = TriageNotificationContract.Action(rawValue: actionIdentifier), let payload else {
            return .ignored
        }
        let id = payload.incidentID
        let key = Self.idempotencyKey(action: action, incidentID: id, notificationID: notificationID)
        do {
            if action == .silence2h { try await requireAlertmanager(payload, before: deadline) }
            try await withDeadline(deadline - .now) { [api] in
                switch action {
                case .ack: try await api.ack(incidentID: id, key: key)
                case .falseAlarm: try await api.markFalseAlarm(incidentID: id, key: key)
                case .silence2h: try await api.createSilence(incidentID: id, duration: .twoHours, key: key)
                }
            }
            return .completed(action, incidentID: id)
        } catch let error as TriageAPIError where error.isAlreadyClosed {
            return .alreadyClosed(incidentID: id)
        } catch {
            return .failed(action, incidentID: id, Self.classify(error, action: action))
        }
    }

    /// Notifications from older servers do not name their source, so look the incident up before muting.
    /// Nothing has been sent yet, so running out of time here is not ``Failure/unconfirmed``.
    private func requireAlertmanager(_ payload: TriageNotificationPayload, before deadline: ContinuousClock.Instant) async throws {
        var isAlertmanager = payload.isAlertmanager
        if isAlertmanager == nil {
            do {
                isAlertmanager = try await withDeadline(deadline - .now) { [api] in
                    try await api.fetchIncident(id: payload.incidentID).incident.isAlertmanager
                }
            } catch {
                throw error as? TriageAPIError == .unauthenticated ? Failure.signInExpired : .sourceUnknown
            }
            guard deadline > .now else { throw Failure.sourceUnknown }
        }
        guard isAlertmanager == true else { throw Failure.notAlertmanager }
    }

    static func classify(_ error: any Error, action: TriageNotificationContract.Action) -> Failure {
        if let failure = error as? Failure { return failure }
        guard let error = error as? TriageAPIError else { return .unconfirmed }
        switch error {
        case .unauthenticated: return .signInExpired
        case .server(_, "unknown_operation", _) where action == .silence2h: return .silencingUnsupported
        case .server(_, "alertmanager_unconfigured", _) where action == .silence2h: return .silencingUnsupported
        case .server(_, "invalid_source", _): return .notAlertmanager
        case .server(_, "missing_matchers", _): return .nothingToMatch
        case .server(_, "alertmanager_dispatch_failed", _), .server(_, "silence_not_dispatched", _): return .silenceFailed
        // Any other failure may have come after the command took effect, or from a proxy that lost the answer.
        case .server(500..., _, _): return .unconfirmed
        case .server(403, _, _): return .notPermitted
        case .server: return .refused
        case .unreachable, .invalidResponse: return .unconfirmed
        }
    }

    static func idempotencyKey(
        action: TriageNotificationContract.Action, incidentID: String, notificationID: String
    ) -> IdempotencyKey {
        let seed = Data("\(action.rawValue)\n\(incidentID)\n\(notificationID)".utf8)
        var bytes = Array(SHA256.hash(data: seed).prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x80 // UUID version 8: application-defined
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        let uuid = bytes.withUnsafeBytes { NSUUID(uuidBytes: $0.bindMemory(to: UInt8.self).baseAddress) }
        return IdempotencyKey(uuid.uuidString.lowercased())
    }
}

extension NotificationActionDispatcher.Failure: LocalizedError, CustomLocalizedStringResourceConvertible {
    public var errorDescription: String? { message }
    /// What the system shows when an App Intent throws this.
    public var localizedStringResource: LocalizedStringResource { "\(message)" }
}
