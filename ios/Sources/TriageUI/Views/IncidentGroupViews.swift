import SwiftUI
import TriageKit

/// Alerts behind the main incident. Those that page on their own come first and say so.
struct RelatedAlertsSection: View {
    let incident: Incident
    let related: [Incident]
    @ViewState private var showsAll = false

    private static let first = 5

    var body: some View {
        if incident.group.isCause, incident.group.total > 0 || !related.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(L("Related incidents"))
                if incident.group.total > 0 {
                    Text(L("Covered by this incident: \(incident.group.total). Still active: \(incident.group.active). They send no pages of their own."))
                        .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                }
                if !related.isEmpty { list }
            }
        }
    }

    private var list: some View {
        let sorted = related.filter { !$0.group.isSilent } + related.filter(\.group.isSilent)
        let shown = showsAll ? sorted : Array(sorted.prefix(Self.first))
        return Card(padding: 0) {
            VStack(spacing: 0) {
                ForEach(shown) { alert in
                    NavigationLink(value: alert.id) { row(alert) }.buttonStyle(.plain)
                    if alert.id != shown.last?.id { Divider().overlay(TriageTheme.border).padding(.leading, 16) }
                }
                if sorted.count > Self.first {
                    Divider().overlay(TriageTheme.border)
                    Button { withAnimation(.snappy) { showsAll.toggle() } } label: {
                        Text(showsAll ? L("Show fewer") : L("Show all (\(sorted.count))"))
                            .font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.accentText)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func row(_ alert: Incident) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(alert.title).font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                if let subject = Self.subject(alert) {
                    Text(subject).font(.footnote).foregroundStyle(TriageTheme.textSecondary).lineLimit(1).truncationMode(.middle)
                }
                if !alert.group.isSilent {
                    Text(L("Pages separately")).font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.accentText)
                }
            }
            Spacer(minLength: 8)
            if alert.isActive {
                SeverityBadge(severity: alert.severity)
            } else {
                StatusBadge(status: alert.status)
            }
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary)
                .accessibilityHidden(true)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    /// Tells apart alerts with the same name. The workload comes first, because on workload alerts the pod is
    /// only the exporter that reported it.
    static func subject(_ alert: Incident) -> String? {
        let names = ["deployment", "daemonset", "statefulset", "pod", "job", "node", "instance"]
        let name = names.lazy.compactMap { alert.attributes[$0] }.first { !$0.isEmpty }
        let parts = [alert.attributes["namespace"], name].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: "/")
    }
}

/// Which incident this alert belongs to, and a way out if that is wrong.
struct GroupMembershipCard: View {
    let incident: Incident
    let rootID: String
    let rootTitle: String?
    let isBusy: Bool
    let split: () -> Void
    @ViewState private var confirms = false

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 12) {
                NavigationLink(value: rootID) {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L("Probably caused by")).font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                            Text(rootTitle ?? L("Main incident")).font(.headline).foregroundStyle(TriageTheme.text)
                                .multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary)
                            .accessibilityHidden(true)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                Text(incident.group.isSilent
                    ? L("Pages go out for that incident only. Acknowledging it also covers this incident.")
                    : L("This incident still pages separately and needs its own acknowledgment."))
                    .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                if incident.isActive {
                    Button { confirms = true } label: {
                        BusyLabel(title: L("Separate"), symbol: "arrow.triangle.branch", isBusy: isBusy, tint: TriageTheme.text)
                            .padding(.horizontal, 14)
                    }
                    .buttonStyle(SecondaryButtonStyle(minHeight: 44))
                    .fixedSize()
                    .disabled(isBusy)
                }
            }
        }
        .alert(L("Separate this incident from the group?"), isPresented: $confirms) {
            Button(L("Separate"), action: split)
            Button(L("Cancel"), role: .cancel) {}
        } message: {
            Text(incident.group.isSilent && incident.status == .new
                ? L("It becomes its own incident and pages right away if it is still active. It will not join a group again.")
                : L("It becomes its own incident and will not join a group again."))
        }
    }
}
