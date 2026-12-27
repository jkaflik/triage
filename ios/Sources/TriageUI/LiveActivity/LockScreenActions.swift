import TriageKit

/// Connects App Intents, which run in the app's process, to the app's signed-in session.
@MainActor
public enum LockScreenActions {
    public typealias Handler =
        @MainActor (TriageNotificationContract.Action, _ incidentID: String, IncidentOrigin) async -> NotificationActionDispatcher.Outcome

    /// Set by the app before it finishes launching.
    public static var handler: Handler?

    /// Returns only if the action worked or is no longer needed, so the system never confirms a failure.
    public static func perform(
        _ action: TriageNotificationContract.Action, incidentID: String, origin: IncidentOrigin
    ) async throws {
        guard let handler else { throw NotificationActionDispatcher.Failure.appNotReady }
        switch await handler(action, incidentID, origin) {
        case .completed, .alreadyClosed: return
        case .failed(_, _, let failure): throw failure
        case .ignored: throw NotificationActionDispatcher.Failure.appNotReady
        }
    }
}
