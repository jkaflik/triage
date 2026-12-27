import AppIntents
import TriageKit
import TriageUI

/// The Acknowledge button on a Live Activity. Compiled into both the app and the widget extension.
struct AcknowledgeIncidentIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Acknowledge Incident"
    static let isDiscoverable = false

    @Parameter(title: "Incident")
    var incidentID: String

    // Whose incident it is. The app refuses to acknowledge it for anyone else.
    @Parameter(title: "Account")
    var accountID: String?

    @Parameter(title: "Device")
    var deviceID: String?

    @Parameter(title: "Server")
    var serverOrigin: String?

    init() {}

    init(incident: TriageIncidentActivityAttributes) {
        incidentID = incident.incidentID
        accountID = incident.origin.accountID
        deviceID = incident.origin.deviceID
        serverOrigin = incident.origin.serverOrigin
    }

    /// Throws unless the server has accepted the acknowledgement, so the system never reports a false success.
    func perform() async throws -> some IntentResult {
        try await LockScreenActions.perform(
            .ack, incidentID: incidentID,
            origin: IncidentOrigin(accountID: accountID, deviceID: deviceID, serverOrigin: serverOrigin)
        )
        return .result()
    }
}
