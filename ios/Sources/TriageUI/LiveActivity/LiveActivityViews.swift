#if canImport(ActivityKit) && os(iOS)
import ActivityKit
import SwiftUI
import TriageKit
import WidgetKit

/// Lock Screen banner and Dynamic Island for an open incident.
///
/// The widget target supplies `actions` (an `AppIntent` button), because App Intents have to be compiled
/// into the app and the extension themselves.
@MainActor
public enum IncidentLiveActivity {
    public static func configuration<Actions: View>(
        @ViewBuilder actions: @escaping @Sendable @MainActor (TriageIncidentActivityAttributes) -> Actions
    ) -> some WidgetConfiguration {
        ActivityConfiguration(for: TriageIncidentActivityAttributes.self) { context in
            LockScreenIncidentView(attributes: context.attributes, state: context.state, isStale: context.isStale) {
                actions(context.attributes)
            }
            .activityBackgroundTint(TriageTheme.background)
            .activitySystemActionForegroundColor(TriageTheme.accentText)
            .widgetURL(TriageSession.deepLink(incidentID: context.attributes.incidentID))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: context.state.severity.symbol).foregroundStyle(IslandColor.crimson)
                        ActivityPill(state: context.state.activityState)
                    }
                    .environment(\.colorScheme, .dark)
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    EscalationTimer(state: context.state).font(.title3.weight(.semibold))
                        .foregroundStyle(IslandColor.crimson).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(context.attributes.title).font(.headline).lineLimit(1)
                        if context.state.shouldBeVisible { actions(context.attributes) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: context.state.severity.symbol).foregroundStyle(IslandColor.crimson)
            } compactTrailing: {
                EscalationTimer(state: context.state).font(.caption.weight(.semibold))
                    .foregroundStyle(IslandColor.crimson).frame(maxWidth: 44)
            } minimal: {
                Image(systemName: context.state.severity.symbol).foregroundStyle(IslandColor.crimson)
            }
            .widgetURL(TriageSession.deepLink(incidentID: context.attributes.incidentID))
            .keylineTint(IslandColor.crimson)
        }
    }
}

/// The Dynamic Island is always black, so it uses the dark-mode crimson directly.
private enum IslandColor {
    static let crimson = Color(light: 0xF0858F, dark: 0xF0858F)
}

struct LockScreenIncidentView<Actions: View>: View {
    let attributes: TriageIncidentActivityAttributes
    let state: LiveActivityContentState
    let isStale: Bool
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Image(systemName: state.severity.symbol).foregroundStyle(state.severity.tint)
                        ActivityPill(state: state.activityState)
                        if state.isTest { TestBadge() }
                    }
                    Text(attributes.title).font(.headline).foregroundStyle(TriageTheme.text).lineLimit(2)
                }
                Spacer(minLength: 12)
                VStack(alignment: .trailing, spacing: 2) {
                    // A timer text claims all the width it can get, which would squeeze the title.
                    EscalationTimer(state: state)
                        .font(.system(.title, design: .rounded)).fontWeight(.bold)
                        .foregroundStyle(TriageTheme.accentText)
                        .frame(maxWidth: 96, alignment: .trailing)
                    Text(isStale ? L("Open to refresh") : caption).font(.caption).foregroundStyle(TriageTheme.textSecondary)
                }
            }
            if state.shouldBeVisible { actions }
        }
        .padding(16)
    }

    private var caption: String {
        guard state.shouldBeVisible else { return state.status.label }
        return state.nextEscalationAt == nil ? L("Needs response") : L("until step \(StepNumber(index: state.currentStepIndex).rawValue)")
    }
}

/// Counts down on its own, without updates from the app.
struct EscalationTimer: View {
    let state: LiveActivityContentState

    var body: some View {
        if let remaining = state.countdown(at: Date()) {
            Text(timerInterval: remaining, countsDown: true)
                .monospacedDigit().multilineTextAlignment(.trailing)
        } else {
            Image(systemName: state.shouldBeVisible ? "bell.badge.fill" : "checkmark")
                .accessibilityLabel(state.status.label)
        }
    }
}
#endif
