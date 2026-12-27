import Foundation

public enum TriageAPIError: Error, Equatable, Sendable {
    /// The token is missing, expired, or revoked.
    case unauthenticated
    /// A structured `{"error", "message"}` reply.
    case server(status: Int, code: String, message: String)
    /// The server could not be reached.
    case unreachable(URLError.Code)
    /// The reply was not what the API contract promises.
    case invalidResponse(String)

    /// Another responder already closed the incident.
    public var isAlreadyClosed: Bool {
        if case .server(_, "already_terminal", _) = self { return true }
        return false
    }

    /// The server build does not expose the requested operation.
    public var isUnsupportedOperation: Bool {
        if case .server(_, "unknown_operation", _) = self { return true }
        return false
    }
}

/// In-app wording. Never put it on the Lock Screen, because it can quote the server; use
/// ``NotificationActionDispatcher/Failure`` there.
extension TriageAPIError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .unauthenticated:
            L("Your sign-in has expired. Sign in again to keep responding.")
        case .server(_, "already_terminal", _):
            L("This incident is already closed.")
        case .server(_, "not_escalatable", _):
            L("Only a new incident can be escalated.")
        case .server(_, "invalid_source", _):
            L("Only Alertmanager alerts can be silenced.")
        case .server(_, "missing_matchers", _):
            L("This alert has no labels to match, so it can’t be silenced here. It can still fire.")
        case .server(_, "alertmanager_unconfigured", _):
            L("This server isn’t connected to Alertmanager, so it can’t silence alerts.")
        case .server(_, "silence_not_dispatched", _), .server(_, "alertmanager_dispatch_failed", _):
            L("Alertmanager didn’t accept the silence. The alert can still fire.")
        case .server(_, "unknown_contact", _):
            L("The chosen contact isn’t a responder on this server anymore. Choose another one.")
        case .server(_, "push_disabled", _):
            L("Push is turned off for this contact on the server.")
        case .server(403, _, _):
            L("Your account doesn’t have permission to do that.")
        case .server(let status, _, let message):
            DisplayText.sanitize(message, limit: 200, fallback: L("The server replied with an error (\(status))."))
        case .unreachable(let code):
            switch code {
            case .notConnectedToInternet: L("You’re offline.")
            case .timedOut: L("The server took too long to answer.")
            default: L("Can’t reach your Triage server.")
            }
        case .invalidResponse:
            L("The server sent a reply this app doesn’t understand. Check the server address and version.")
        }
    }
}
