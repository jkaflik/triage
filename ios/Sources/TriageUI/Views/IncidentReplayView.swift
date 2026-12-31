import SwiftUI
import TriageKit

/// Shadow mode: what intelligent triage would have made of past or made-up alerts.
///
/// Read-only by design. The only way out is ``openIncident``, which leaves the simulation for a real incident.
struct IncidentReplayView: View {
    let openIncident: (String) -> Void
    /// Leaves the replay for the sign-in form.
    let signIn: () -> Void
    @ViewState private var model: IncidentReplayModel
    @Environment(\.dismiss) private var dismiss

    init(api: TriageAPIClient, signIn: @escaping () -> Void, openIncident: @escaping (String) -> Void) {
        self.openIncident = openIncident
        self.signIn = signIn
        _model = ViewState(initialValue: IncidentReplayModel(api: api))
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    ReplayPicker(selection: $model.selection)
                    if let error = model.error { failure(error) }
                    if let replay = model.replay {
                        if replay.truncated {
                            Notice(message: L("The server could replay only part of this period, so these numbers are incomplete."))
                        }
                        if replay.groups.isEmpty { empty(replay) } else {
                            // A new outage draws its own picture, instead of changing the last one.
                            ReplayOutcome(replay: replay).id(model.selection)
                            incidents(replay)
                        }
                    } else if model.error == nil {
                        ProgressView(L("Replaying alerts…"))
                            .foregroundStyle(TriageTheme.textSecondary)
                            .frame(maxWidth: .infinity).padding(.vertical, 80)
                    }
                }
                .padding(TriageTheme.gutter)
            }
            .background(TriageTheme.background)
            .refreshable { await model.load() }
            .inlineNavigationTitle(L("Triage replay"))
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } } }
            .navigationDestination(for: ReplayGroup.self) { group in
                if let replay = model.replay {
                    ReplayGroupView(group: group, replay: replay, openIncident: openIncident)
                }
            }
        }
        // On the stack, so that coming back from a group doesn't load everything again.
        .task(id: model.selection) { await model.load() }
        .tint(TriageTheme.accentText)
    }

    private func failure(_ message: String) -> some View {
        VStack(spacing: 12) {
            Notice(message: message)
            switch model.remedy {
            case .retry:
                Button { Task { await model.load() } } label: {
                    BusyLabel(title: L("Try Again"), symbol: "arrow.clockwise", isBusy: model.isLoading, tint: TriageTheme.text)
                }
                .buttonStyle(.triageSecondary)
                .disabled(model.isLoading)
            case .signIn: Button(L("Sign In Again"), action: signIn).buttonStyle(.triageSecondary)
            case .none: EmptyView()
            }
        }
    }

    private func empty(_ replay: IncidentReplay) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "tray").font(.system(size: 40, weight: .light)).foregroundStyle(TriageTheme.slate)
                .accessibilityHidden(true)
            Text(L("Nothing to replay")).font(.title3.weight(.semibold)).foregroundStyle(TriageTheme.text)
            // An incomplete replay cannot rule out that some did.
            if !replay.truncated {
                Text(L("No alerts arrived in this period.")).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity).padding(.vertical, 48)
    }

    private func incidents(_ replay: IncidentReplay) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Simulated incidents"), detail: "\(replay.groups.count)")
            ForEach(ReplayStory.rows(replay)) { row in
                switch row {
                case .group(let group):
                    NavigationLink(value: group) { ReplayGroupRow(group: group, replay: replay) }.buttonStyle(.plain)
                case .alike(let groups):
                    ReplayAlikeRow(groups: groups, replay: replay)
                }
            }
        }
    }
}

// MARK: - Overview

/// Says on every replay screen that none of this is real, without taking the place of what matters.
struct ShadowLine: View {
    var body: some View {
        Label(L("Simulation. Nobody is paged and nothing changes."), systemImage: "eye")
            .font(.footnote.weight(.medium))
            .foregroundStyle(TriageTheme.slate)
    }
}

/// The scenario is the title of the screen, and tapping it picks another.
private struct ReplayPicker: View {
    @Binding var selection: IncidentReplayModel.Selection
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Menu {
                Picker(L("Scenario"), selection: $selection.scenario) {
                    ForEach(ReplayScenario.allCases) { Label($0.label, systemImage: $0.symbol).tag($0) }
                }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(selection.scenario.label).font(.title2.bold()).foregroundStyle(TriageTheme.text)
                        Image(systemName: "chevron.down.circle.fill").font(.body.weight(.semibold))
                            .symbolRenderingMode(.hierarchical).foregroundStyle(TriageTheme.slate)
                    }
                    Text(selection.scenario.explanation).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("Scenario"))
            .accessibilityValue("\(selection.scenario.label). \(selection.scenario.explanation)")
            .accessibilityAddTraits(.isButton)
            ShadowLine()
            if selection.scenario == .history {
                let period = Picker(L("Period"), selection: $selection.period) {
                    ForEach(ReplayPeriod.allCases) { Text($0.label).tag($0) }
                }
                // Segments never grow with the text size.
                if typeSize.isAccessibilitySize { period.pickerStyle(.menu).labelsHidden() } else { period.pickerStyle(.segmented) }
            }
        }
    }
}

/// How many alerts became how many pages, and why.
private struct ReplayOutcome: View {
    let replay: IncidentReplay

    var body: some View {
        Card(padding: 20) {
            VStack(alignment: .leading, spacing: 20) {
                ReplayHeadline(alerts: replay.alertCount, pages: replay.initialPages + replay.repeatPages)
                ReplayConvergence(replay: replay)
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(ReplayStory.reasons(replay), id: \.self) { reason($0) }
                }
                Divider().overlay(TriageTheme.border)
                quality
            }
        }
    }

    private func reason(_ reason: ReplayStory.Reason) -> some View {
        switch reason {
        case let .shared(alerts, total, root):
            line("server.rack", alerts == total ? L("All \(total) alerts trace back to \(root).") : L("\(alerts) of \(total) alerts trace back to \(root)."))
        case .independentCritical(let title):
            line("bell.fill", L("“\(title)” is critical and has no verified link to it, so it paged separately."), TriageTheme.accentText)
        case .independentCriticals(let count):
            line("bell.fill", L("Critical, without a verified link to it, and paged separately: \(count)"), TriageTheme.accentText)
        case .otherCauses(let roots):
            line("server.rack", L("Separate, with a verified cause of its own: \(roots.prefix(3).joined(separator: ", ") + (roots.count > 3 ? " +\(roots.count - 3)" : ""))"))
        case .separate(let count):
            line("arrow.triangle.branch", L("Kept separate, because nothing proved a shared cause: \(count)"))
        case let .again(why, alert):
            line("bell.badge.fill", alert.map { L("Paged again for “\($0)”: \(ReplayReason.text(why))") } ?? L("Paged again: \(ReplayReason.text(why))"))
        }
    }

    private func line(_ symbol: String, _ text: String, _ tint: Color = TriageTheme.slate) -> some View {
        ReplayPoint(symbol: symbol, tint: tint) { Text(text).foregroundStyle(TriageTheme.text) }
    }

    @ViewBuilder
    private var quality: some View {
        if let missed = replay.missedCriticals, let merged = replay.falseMerges {
            if missed == 0, merged == 0 {
                ReplayPoint(symbol: "checkmark.circle.fill", tint: TriageTheme.positive) {
                    Text(L("No critical alert missed, and none merged by mistake.")).foregroundStyle(TriageTheme.textSecondary)
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    if missed > 0 { mistake(L("Missed critical alerts: \(missed)")) }
                    if merged > 0 { mistake(L("Wrongly merged alerts: \(merged)")) }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if replay.isHistory { Text(ReplayTime.range(replay.from, replay.until)).foregroundStyle(TriageTheme.text) }
                Text(L("Mistakes can only be counted in made-up outages, where the right answer is known."))
            }
            .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
        }
    }

    private func mistake(_ text: String) -> some View {
        ReplayPoint(symbol: "exclamationmark.triangle.fill", tint: TriageTheme.accentText) {
            Text(text).fontWeight(.semibold).foregroundStyle(TriageTheme.text)
        }
    }
}

/// A sentence with an icon in a column of its own, so that lines stay aligned.
struct ReplayPoint<Content: View>: View {
    let symbol: String
    var tint = TriageTheme.slate
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .subheadline) private var column = 20.0

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: symbol).imageScale(.small).foregroundStyle(tint).frame(width: column).accessibilityHidden(true)
            content.fixedSize(horizontal: false, vertical: true)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }
}

private struct ReplayGroupRow: View {
    let group: ReplayGroup
    let replay: IncidentReplay

    var body: some View {
        let pages = replay.pages(for: group)
        Card {
            HStack(alignment: .top, spacing: 12) {
                ReplayNode(symbol: group.severity.symbol, tint: group.severity.tint, size: 36)
                VStack(alignment: .leading, spacing: 4) {
                    Text(group.title.breakable).font(.headline).foregroundStyle(TriageTheme.text).accessibilityLabel(group.title)
                    Text(facts).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                    Text(outcome(pages)).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary)
                    .padding(.top, 4).accessibilityHidden(true)
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var facts: String {
        ([group.severity.label] + (group.root.isEmpty ? [] : [group.root]) + [ReplayCount.alerts(group.alertCount)]).joined(separator: " · ")
    }

    private func outcome(_ pages: [ReplayPage]) -> String {
        guard let last = pages.last else { return L("Nobody would have been paged.") }
        return "\(ReplayCount.pages(pages.count)) · \(ReplayReason.text(last.reason))"
    }
}

/// Incidents that would otherwise fill screens with the same card.
private struct ReplayAlikeRow: View {
    let groups: [ReplayGroup]
    let replay: IncidentReplay
    @ViewState private var isExpanded = false

    var body: some View {
        let first = groups[0], pages = groups.reduce(0) { $0 + replay.pages(for: $1).count }
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(.snappy(duration: 0.25)) { isExpanded.toggle() } } label: {
                    HStack(alignment: .top, spacing: 12) {
                        ReplayNode(symbol: "square.stack.fill", tint: first.severity.tint, size: 36)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(first.title.breakable).font(.headline).foregroundStyle(TriageTheme.text).accessibilityLabel(first.title)
                            Text("\(first.severity.label) · \(ReplayCount.incidents(groups.count)) · \(ReplayCount.pages(pages))")
                            Text(ReplayReason.text(first.reason))
                        }
                        .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                        .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        ReplayChevron(isExpanded: isExpanded).padding(.top, 4)
                    }
                    .padding(16)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isButton)
                .accessibilityValue(isExpanded ? L("Expanded") : L("Collapsed"))
                if isExpanded {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(groups) { group in
                            Divider().overlay(TriageTheme.border)
                            NavigationLink(value: group) {
                                ReplayTitleLine(
                                    title: replay.alerts(in: group).first?.shortResource ?? group.title,
                                    detail: ReplayTime.clock(group.openedAtMs, in: replay, since: replay.untilMs), weight: .regular
                                )
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.leading, 64).padding(.trailing, 16)
                }
            }
        }
    }
}

struct ReplayChevron: View {
    let isExpanded: Bool
    var body: some View {
        Image(systemName: "chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(TriageTheme.textSecondary)
            .rotationEffect(.degrees(isExpanded ? 180 : 0)).accessibilityHidden(true)
    }
}

// MARK: - Wording

enum ReplayTime {
    /// A date in real history. A made-up outage has no date worth showing, only a time since it began.
    static func moment(_ ms: Int64, in replay: IncidentReplay) -> String {
        guard !replay.isHistory else {
            return date(ms).formatted(style)
        }
        let elapsed = max(0, ms - replay.fromMs) / 1000
        guard elapsed > 0 else { return L("At the start") }
        let duration = Duration.seconds(elapsed)
            .formatted(.units(allowed: [.days, .hours, .minutes, .seconds], width: .abbreviated, maximumUnitCount: 2).locale(Localization.locale))
        return L("\(duration) after the start")
    }

    /// Short enough to stand at the end of a line: `4:45` into a made-up outage, or a time of day.
    static func clock(_ from: Int64, _ until: Int64? = nil, in replay: IncidentReplay, since start: Int64) -> String {
        let first = clock(from, in: replay, start), last = clock(until ?? from, in: replay, start)
        return first == last ? first : "\(first)–\(last)"
    }

    private static func clock(_ ms: Int64, in replay: IncidentReplay, _ start: Int64) -> String {
        guard replay.isHistory else {
            let elapsed = max(0, ms - replay.fromMs) / 1000
            return Duration.seconds(elapsed).formatted(elapsed < 3600 ? .time(pattern: .minuteSecond) : .time(pattern: .hourMinuteSecond))
        }
        let date = Self.date(ms)
        let isSameDay = Calendar.current.isDate(date, inSameDayAs: Self.date(start))
        return date.formatted(isSameDay ? Date.FormatStyle(locale: Localization.locale).hour().minute() : style)
    }

    /// Clocks alone say neither the day of a real incident nor what a made-up one counts from.
    static func opened(_ group: ReplayGroup, in replay: IncidentReplay) -> String? {
        replay.isHistory ? date(group.openedAtMs).formatted(Date.FormatStyle(locale: Localization.locale).day().month(.abbreviated)) : L("min:s from the start")
    }

    static func range(_ from: Date, _ until: Date) -> String { "\(from.formatted(style)) – \(until.formatted(style))" }

    private static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }

    private static var style: Date.FormatStyle {
        Date.FormatStyle(locale: Localization.locale).day().month(.abbreviated).hour().minute()
    }
}

/// The server explains its decisions in fixed English sentences. Translates those this build knows.
enum ReplayReason {
    static func text(_ reason: String) -> String {
        switch reason {
        case "Same failing node and scope": L("Same failing node and scope")
        case "Affected resource on the failing node at alert time": L("Affected resource on the failing node at alert time")
        case "Node failure reported directly": L("Node failure reported directly")
        case "Near a node failure, but placement is unconfirmed": L("Near a node failure, but placement is unconfirmed")
        case "No verified link to an active cause": L("No verified link to an active cause")
        case "On the failing node, but paged before its failure was reported": L("On the failing node, but paged before its failure was reported")
        case "Initial response window elapsed": L("Initial response window elapsed")
        case "Symptoms persist after the likely cause cleared": L("Symptoms persist after the likely cause cleared")
        case "Critical alert requires immediate response": L("Critical alert requires immediate response")
        case "Incident active again": L("Incident active again")
        case "Severity increased": L("Severity increased")
        case "Another responder is required": L("Another responder is required")
        case "Impact changed": L("Impact changed")
        case "Split for this replay": L("Split for this replay")
        case "Grouped for this replay": L("Grouped for this replay")
        default: reason
        }
    }
}

extension ReplayPeriod {
    var label: String {
        switch self {
        case .day: L("24 hours")
        case .threeDays: L("3 days")
        case .week: L("7 days")
        }
    }
}

extension ReplayScenario {
    var label: String {
        switch self {
        case .history: L("Recent history")
        case .nodeLoss: L("Node failure")
        case .missingTopology: L("Unknown topology")
        case .independentCritical: L("Separate critical alert")
        case .impactChange: L("Growing impact")
        }
    }

    var explanation: String {
        switch self {
        case .history: L("Real alerts from this server, grouped the new way.")
        case .nodeLoss: L("One node goes down and takes its workloads with it.")
        case .missingTopology: L("Alerts arrive without saying what depends on what.")
        case .independentCritical: L("An unrelated critical alert fires during an outage.")
        case .impactChange: L("An open incident gets worse and may need another page.")
        }
    }

    var symbol: String {
        switch self {
        case .history: "clock.arrow.circlepath"
        case .nodeLoss: "server.rack"
        case .missingTopology: "questionmark.square.dashed"
        case .independentCritical: "exclamationmark.octagon"
        case .impactChange: "chart.line.uptrend.xyaxis"
        }
    }
}
