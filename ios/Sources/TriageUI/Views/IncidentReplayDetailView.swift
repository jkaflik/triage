import SwiftUI
import TriageKit

/// One simulated incident: what holds its alerts together, and when it would have paged.
struct ReplayGroupView: View {
    let group: ReplayGroup
    let replay: IncidentReplay
    let openIncident: (String) -> Void

    var body: some View {
        let alerts = replay.alerts(in: group), suggestions = replay.suggestions(for: group)
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                header
                if alerts.count > 1 || !group.root.isEmpty { evidence(alerts) } else { standsAlone(alerts.first) }
                ReplayChronology(group: group, replay: replay)
                if !suggestions.isEmpty { related(suggestions) }
            }
            .padding(TriageTheme.gutter)
        }
        .background(TriageTheme.background)
        .inlineNavigationTitle(L("Simulated incident"))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { badges }
                VStack(alignment: .leading, spacing: 6) { badges }
            }
            Text(group.title.breakable).font(.title.bold()).foregroundStyle(TriageTheme.text)
                .accessibilityLabel(group.title).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 6) {
                Text("\(ReplayCount.alerts(group.alertCount)) · \(ReplayCount.pages(replay.pages(for: group).count)) · \(L("Still active: \(group.activeCount)"))")
                    .font(.subheadline).monospacedDigit().foregroundStyle(TriageTheme.textSecondary)
                ShadowLine()
            }
            if replay.isHistory {
                Button { openIncident(group.id) } label: { Label(L("Open the actual incident"), systemImage: "arrow.up.forward.square").multilineTextAlignment(.leading).padding(.horizontal, 12).padding(.vertical, 8) }
                    .buttonStyle(.triageSecondary)
            }
        }
    }

    @ViewBuilder
    private var badges: some View {
        SeverityBadge(severity: group.severity)
        // Without crimson and without "needs response": nobody has to act on a simulation.
        switch group.status {
        case .new: Badge(text: L("Open [status]"), symbol: "circle.dotted")
        default: Badge(text: group.status.label, symbol: group.status.symbol)
        }
    }

    // MARK: Evidence

    private func evidence(_ alerts: [ReplayAlert]) -> some View {
        let effects = alerts.filter { $0.id != group.id }
        let common = ReplayStory.commonReason(effects)
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(effects.isEmpty ? L("Likely cause") : L("Why these alerts belong together"))
            Card {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .top, spacing: 12) {
                        ReplayNode(symbol: group.root.isEmpty ? "questionmark" : "server.rack", tint: TriageTheme.text, isSolid: true, size: ReplayBranches.trunk)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(group.root.isEmpty ? L("No shared cause found") : group.root).font(.title3.bold()).foregroundStyle(TriageTheme.text)
                                .textSelection(.enabled)
                            Text(ReplayReason.text(group.reason)).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(alignment: .leading) { if !effects.isEmpty { ReplayStem() } }
                    .accessibilityElement(children: .combine)
                    if !effects.isEmpty {
                        ReplayBranches(branches: ReplayStory.branches(effects), common: common, replay: replay, group: group, openIncident: openIncident)
                    }
                }
            }
        }
    }

    private func standsAlone(_ alert: ReplayAlert?) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Why it stands alone"))
            Card {
                VStack(alignment: .leading, spacing: 14) {
                    ReplayPoint(symbol: "circle.slash", tint: TriageTheme.slate) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(ReplayReason.text(group.reason)).fontWeight(.semibold).foregroundStyle(TriageTheme.text)
                            if let alert, !alert.resource.isEmpty || !alert.node.isEmpty {
                                Text(ReplayStory.names([alert.resource, alert.node]).joined(separator: " · ")).foregroundStyle(TriageTheme.textSecondary)
                            }
                        }
                    }
                    if let other = alert?.suggestedGroupID.flatMap({ replay.group(id: $0) }), other.id != group.id {
                        neighbor(other, L("May belong to"))
                    } else if let other = ReplayStory.outage(during: group, in: replay) {
                        neighbor(other, L("Happening at the same time"))
                    }
                }
            }
        }
    }

    /// The incident this one was compared with.
    private func neighbor(_ other: ReplayGroup, _ label: String) -> some View {
        NavigationLink(value: other) {
            HStack(spacing: 12) {
                ReplayNode(symbol: "server.rack", size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                    Text(other.title.breakable).font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text).accessibilityLabel(other.title)
                    Text(([other.root].filter { !$0.isEmpty } + [ReplayCount.alerts(other.alertCount)]).joined(separator: " · "))
                        .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary).accessibilityHidden(true)
            }
            .padding(12)
            .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 12, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }

    private func related(_ alerts: [ReplayAlert]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Possibly related"), detail: "\(alerts.count)")
            Text(L("Kept separate, because the evidence isn’t strong enough to merge them."))
                .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            Card {
                ReplayBranches(
                    branches: ReplayStory.branches(alerts), common: ReplayStory.commonReason(alerts), replay: replay, group: group,
                    openIncident: openIncident, isAttached: false
                )
            }
        }
    }
}

// MARK: - Evidence tree

/// Alerts by kind, hanging off what they have in common. Each kind opens to show what it was about.
private struct ReplayBranches: View {
    static let trunk = 36.0

    let branches: [ReplayStory.Branch]
    /// Said once instead of on every branch.
    let common: String?
    let replay: IncidentReplay
    let group: ReplayGroup
    let openIncident: (String) -> Void
    /// Whether a line ties the branches to a cause. Merely suspected ones get none.
    var isAttached = true
    @ViewState private var expanded: Set<String> = []
    @ScaledMetric(relativeTo: .subheadline) private var scale = 1.0

    var body: some View {
        let width = ReplayNode.width(Self.trunk, scale: scale)
        VStack(alignment: .leading, spacing: 0) {
            if let common, !common.isEmpty {
                Label(ReplayReason.text(common), systemImage: isAttached ? "link" : "questionmark.circle")
                    .font(.footnote.weight(.medium)).foregroundStyle(TriageTheme.slate)
                    .padding(.leading, isAttached ? width + 12 : 0).padding(.top, isAttached ? 14 : 0).padding(.bottom, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(alignment: .leading) { if isAttached { ReplayStem() } }
            }
            ForEach(Array(branches.enumerated()), id: \.element.id) { i, branch in
                row(branch)
                    .padding(.leading, isAttached ? width + 12 : 0)
                    .background(alignment: .leading) {
                        if isAttached {
                            Connector(isLast: i == branches.count - 1, bend: 22 * min(scale, 1.5))
                                .stroke(TriageTheme.slate.opacity(0.45), style: .init(lineWidth: 1.5, lineCap: .round))
                                .frame(width: width)
                        }
                    }
            }
        }
    }

    private func row(_ branch: ReplayStory.Branch) -> some View {
        let isOpen = expanded.contains(branch.id)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.snappy(duration: 0.25)) { if expanded.remove(branch.id) == nil { expanded.insert(branch.id) } }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(branch.title.breakable).font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                        if branch.severity.rank > IncidentSeverity.warning.rank {
                            Label(branch.severity.label, systemImage: branch.severity.symbol)
                                .font(.footnote.weight(.semibold)).foregroundStyle(branch.severity.tint)
                        }
                        if branch.reason != common, !branch.reason.isEmpty {
                            Text(ReplayReason.text(branch.reason)).font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                        }
                        if !isOpen { Text(summary(branch)).font(.footnote).foregroundStyle(TriageTheme.textSecondary) }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Text("\(branch.alerts.count)").font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(TriageTheme.text)
                    ReplayChevron(isExpanded: isOpen)
                }
                .padding(.vertical, 11)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(
                // The common reason is read once, above.
                ([branch.title, branch.severity.label] + (branch.reason == common || branch.reason.isEmpty ? [] : [ReplayReason.text(branch.reason)]))
                    .joined(separator: ", ")
            )
            .accessibilityValue("\(ReplayCount.alerts(branch.alerts.count)), \(isOpen ? L("Expanded") : L("Collapsed"))")
            .accessibilityAddTraits(.isButton)
            if isOpen {
                LazyVStack(alignment: .leading, spacing: 0) { ForEach(branch.alerts) { leaf($0) } }.padding(.bottom, 8)
            }
        }
    }

    private func summary(_ branch: ReplayStory.Branch) -> String {
        let names = ReplayStory.names(branch.alerts.map(\.shortResource))
        return names.prefix(2).joined(separator: ", ") + (names.count > 2 ? " +\u{2060}\(names.count - 2)" : "")
    }

    @ViewBuilder
    private func leaf(_ alert: ReplayAlert) -> some View {
        let line = VStack(alignment: .leading, spacing: 0) {
            Divider().overlay(TriageTheme.border)
            HStack(spacing: 8) {
                ReplayTitleLine(
                    title: alert.resource.isEmpty ? alert.shortResource : alert.resource,
                    detail: [ReplayTime.clock(alert.startedAtMs, in: replay, since: group.openedAtMs), alert.active ? nil : L("Cleared")]
                        .compactMap(\.self).joined(separator: " · "),
                    weight: .regular
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                if replay.isHistory || alert.groupID != group.id {
                    Image(systemName: alert.groupID == group.id ? "arrow.up.forward.square" : "chevron.right")
                        .font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary).accessibilityHidden(true)
                }
            }
            .padding(.vertical, 10).frame(minHeight: 44)
        }
        .contentShape(.rect)
        if alert.groupID != group.id, let other = replay.group(id: alert.groupID) {
            NavigationLink(value: other) { line }.buttonStyle(.plain)
        } else if replay.isHistory {
            Button { openIncident(alert.id) } label: { line }.buttonStyle(.plain).accessibilityHint(L("Open the actual incident"))
        } else {
            line.accessibilityElement(children: .combine)
        }
    }
}

/// The part of the trunk between the cause and its first branch.
private struct ReplayStem: View {
    @ScaledMetric(relativeTo: .subheadline) private var scale = 1.0

    var body: some View {
        Rectangle().fill(TriageTheme.slate.opacity(0.45)).frame(width: 1.5)
            .frame(width: ReplayNode.width(ReplayBranches.trunk, scale: scale))
    }
}

/// A trunk with one bend to the right.
private struct Connector: Shape {
    let isLast: Bool
    let bend: CGFloat

    func path(in rect: CGRect) -> Path {
        let radius = min(10, bend)
        var path = Path()
        path.move(to: CGPoint(x: rect.midX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.midX, y: isLast ? rect.minY + bend - radius : rect.maxY))
        path.move(to: CGPoint(x: rect.midX, y: rect.minY + bend - radius))
        path.addQuadCurve(to: CGPoint(x: rect.midX + radius, y: rect.minY + bend), control: CGPoint(x: rect.midX, y: rect.minY + bend))
        path.addLine(to: CGPoint(x: rect.maxX + 6, y: rect.minY + bend))
        return path
    }
}

// MARK: - Chronology

/// What happened, in order. Pages are solid, so that what came before and after each one is plain.
private struct ReplayChronology: View {
    let group: ReplayGroup
    let replay: IncidentReplay
    @ViewState private var showsAll = false
    @ScaledMetric(relativeTo: .subheadline) private var scale = 1.0
    private static let limit = 12

    var body: some View {
        let all = ReplayStory.entries(for: group, in: replay)
        let shown = showsAll || all.count <= Self.limit + 2 ? all : Array(all.prefix(Self.limit))
        let firstJoined = all.first { if case .joined(let alerts) = $0.kind { alerts.count > 1 } else { false } }?.id
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("What happened"), detail: ReplayTime.opened(group, in: replay))
            Card {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(shown) { entry in row(entry, isLast: entry.id == all.last?.id && !replay.pages(for: group).isEmpty, firstJoined: firstJoined) }
                    if replay.pages(for: group).isEmpty {
                        line(ReplayNode(symbol: "bell.slash"), isLast: shown.count == all.count) {
                            Text(L("Nobody would have been paged.")).font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                        }
                    }
                    if shown.count < all.count {
                        Button { withAnimation(.snappy) { showsAll = true } } label: {
                            Text(L("Show \(all.count - shown.count) more")).font(.subheadline.weight(.semibold)).frame(minHeight: 44).contentShape(.rect)
                        }
                    }
                }
            }
        }
    }

    private func line(_ node: ReplayNode, isLast: Bool, @ViewBuilder _ content: () -> some View) -> some View {
        let width = ReplayNode.width(28, scale: scale)
        return HStack(alignment: .top, spacing: 12) {
            node
            content().frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4 * min(scale, 1.5)).padding(.bottom, isLast ? 0 : 20)
        }
        .background(alignment: .topLeading) {
            if !isLast { Rectangle().fill(TriageTheme.slate.opacity(0.3)).frame(width: 1.5).frame(width: width) }
        }
        .accessibilityElement(children: .combine)
    }

    private func row(_ entry: ReplayStory.Entry, isLast: Bool, firstJoined: Int?) -> some View {
        let time = ReplayTime.clock(entry.from, entry.until, in: replay, since: group.openedAtMs)
        return line(node(entry.kind), isLast: isLast) {
            VStack(alignment: .leading, spacing: 3) {
                ReplayTitleLine(title: title(entry.kind), detail: time)
                if let detail = detail(entry.kind, isFirstJoined: entry.id == firstJoined) { Text(detail).font(.subheadline).foregroundStyle(TriageTheme.textSecondary) }
                if case .joined(let alerts) = entry.kind, alerts.count > 1 { ReplayDots(alerts: alerts).padding(.top, 5) }
            }
        }
    }

    private func node(_ kind: ReplayStory.Entry.Kind) -> ReplayNode {
        switch kind {
        case .alert(let alert): ReplayNode(symbol: alert.arrivalSeverity.symbol, tint: alert.arrivalSeverity.tint)
        case .joined: ReplayNode(symbol: "plus")
        case .page(let page): ReplayNode(symbol: "bell.fill", tint: page.severity == .critical ? TriageTheme.accent : TriageTheme.text, isSolid: true)
        case .change(.acknowledged, _, _): ReplayNode(symbol: "person.fill.checkmark")
        case .change(.cleared, _, _): ReplayNode(symbol: "checkmark", tint: TriageTheme.positive)
        case .change(.resumed, _, _): ReplayNode(symbol: "arrow.clockwise", tint: TriageTheme.caution)
        case .change(_, _, let severity): ReplayNode(symbol: severity.symbol, tint: severity.tint)
        }
    }

    private func title(_ kind: ReplayStory.Entry.Kind) -> String {
        switch kind {
        case .alert(let alert): alert.title
        case .joined(let alerts): ReplayCount.alerts(alerts.count)
        case .page(let page): page.repeat ? L("Would page again") : L("Would page")
        case .change(.acknowledged, _, _): L("Acknowledged")
        case .change(.cleared, _, _): L("Cleared")
        case .change(.resumed, _, _): L("Active again")
        case .change(_, _, let severity): L("Severity now: \(severity.label)")
        }
    }

    private func detail(_ kind: ReplayStory.Entry.Kind, isFirstJoined: Bool) -> String? {
        switch kind {
        case .alert(let alert): [alert.arrivalSeverity.label, alert.shortResource].filter { !$0.isEmpty }.joined(separator: " · ")
        case .joined(let alerts):
            // Said once. After that, what arrived is worth more.
            alerts.count == 1 ? "\(alerts[0].title) · \(alerts[0].shortResource)"
                : isFirstJoined ? L("Same incident, no separate page.") : ReplayStory.names(alerts.map(\.title)).joined(separator: ", ")
        case .page(let page): ReplayReason.text(page.reason)
        case .change(.acknowledged, _, _): nil
        case .change(_, let alerts, _): alerts.count == 1 ? alerts[0].title : alerts.isEmpty ? nil : ReplayCount.alerts(alerts.count)
        }
    }
}
