#if canImport(ActivityKit) && os(iOS)
import ActivityKit
import Foundation
import TriageKit

/// Starts, updates, and ends Live Activities so they match the incident they show.
///
/// Scope: activities are started here only while the app is in the foreground, without a push token of their
/// own (`pushType` is nil). The server can start one remotely with the push-to-start token, but it has no
/// endpoint for per-activity update tokens. `pushTokenUpdates` is therefore not observed, and an activity
/// changes or ends only when the app runs: in the foreground, or after a lock-screen action.
@MainActor
public final class LiveActivityController: IncidentActivitySink {
    public init() {}

    public var isEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    public func sync(_ incident: Incident, run: EscalationRun?, account: LocalAccount?) async {
        let state = LiveActivityContentState(incident: incident, run: run)
        let content = ActivityContent(
            state: state,
            // Once the step is due, the countdown says nothing about what happened next.
            staleDate: state.nextEscalationAt,
            relevanceScore: Double(incident.severity.rank)
        )
        guard state.shouldBeVisible else { return await Self.end(content) { $0 == incident.id } }
        if await Self.update(content, incidentID: incident.id, account: account) { return }
        // Fails when Live Activities are off or the app is in the background; the push still rings.
        guard isEnabled else { return }
        _ = try? Activity.request(attributes: TriageIncidentActivityAttributes(incident: incident, account: account), content: content)
    }

    public func endAll(except openIDs: Set<String>) async {
        await Self.end { !openIDs.contains($0) }
    }

    public func end(_ ids: Set<String>) async {
        await Self.end { ids.contains($0) }
    }

    // `Activity` is not Sendable, so instances never leave these nonisolated helpers.

    private nonisolated static func update(
        _ content: ActivityContent<LiveActivityContentState>, incidentID: String, account: LocalAccount?
    ) async -> Bool {
        var found = false
        for activity in Activity<TriageIncidentActivityAttributes>.activities where activity.attributes.incidentID == incidentID {
            // Its button would never work for the current account, so make room for a new one.
            if account?.verdict(on: activity.attributes.origin) == .other {
                await activity.end(nil, dismissalPolicy: .immediate)
                continue
            }
            await activity.update(content)
            found = true
        }
        return found
    }

    private nonisolated static func end(
        _ content: ActivityContent<LiveActivityContentState>? = nil, where matches: @Sendable (String) -> Bool
    ) async {
        for activity in Activity<TriageIncidentActivityAttributes>.activities where matches(activity.attributes.incidentID) {
            await activity.end(content, dismissalPolicy: .immediate)
        }
    }

    /// Tokens that let the server start an activity while the app is not running (iOS 17.2+). There is one
    /// for the whole app, not one per activity, and iOS repeats it only when it changes.
    public func observePushToStartTokens(_ handler: @escaping @MainActor (Data) async -> Void) async {
        if #available(iOS 17.2, *) {
            if let token = Activity<TriageIncidentActivityAttributes>.pushToStartToken { await handler(token) }
            for await token in Activity<TriageIncidentActivityAttributes>.pushToStartTokenUpdates { await handler(token) }
        }
    }
}
#endif
