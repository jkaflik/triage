import AppIntents
import SwiftUI
import TriageKit
import TriageUI
import WidgetKit

@main
struct TriageWidgets: WidgetBundle {
    var body: some Widget { IncidentActivityWidget() }
}

struct IncidentActivityWidget: Widget {
    var body: some WidgetConfiguration {
        IncidentLiveActivity.configuration { incident in
            Button(intent: AcknowledgeIncidentIntent(incident: incident)) {
                Label("Acknowledge", systemImage: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
            }
            .buttonStyle(.borderedProminent)
            .tint(TriageTheme.accent)
            .foregroundStyle(.white)
        }
    }
}
