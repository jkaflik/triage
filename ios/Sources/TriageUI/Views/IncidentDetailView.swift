import SwiftUI
import TriageKit

public struct IncidentDetailView: View {
    private let incidentID: String
    @Bindable private var store: IncidentStore
    @ViewState private var confirmingFalseAlarm: Incident?
    @ViewState private var confirmsEscalation = false
    @ViewState private var showsNote = false
    @ViewState private var openCamera: CameraInfo?

    public init(incidentID: String, store: IncidentStore) {
        self.incidentID = incidentID
        self.store = store
    }

    public var body: some View {
        Group {
            if let incident = store.incidents[incidentID] {
                content(incident, context: store.contexts[incidentID])
            } else if let error = store.contextErrors[incidentID] {
                ContentUnavailableView {
                    Label(L("Can’t open this incident"), systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button(L("Try Again")) { Task { await store.loadContext(incidentID) } }
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(TriageTheme.background)
        .inlineNavigationTitle(L("Incident"))
        .triageNavigationBarVisibility(.visible)
        .task(id: incidentID) {
            async let profiles: Void = store.loadProfiles()
            await store.loadContext(incidentID)
            await profiles
        }
    }

    private func content(_ incident: Incident, context: IncidentContext?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                header(incident)
                if let error = store.actionError { Notice(message: error) }
                if let error = store.contextErrors[incidentID] { Notice(message: error, symbol: "wifi.exclamationmark") }
                if let context {
                    EscalationCard(
                        incident: incident, run: context.run, profiles: store.profiles,
                        isBusy: store.pending[incidentID] == .escalate
                    ) {
                        confirmsEscalation = true
                    }
                }
                EvidenceSection(incident: incident, media: store.media) { openCamera = $0 }
                if incident.hasPromqlTrigger { PromqlCardView(incident: incident, api: store.api) }
                if incident.isAlertmanager { AlertContextSection(incident: incident) { silence(incident, for: $0) } }
                if let context {
                    if !context.deliveries.isEmpty { DeliverySection(deliveries: context.deliveries) }
                    TimelineSection(events: context.timeline, profiles: store.profiles)
                } else if store.contextErrors[incidentID] == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 24)
                }
            }
            .padding(TriageTheme.gutter)
        }
        .refreshable { await store.loadContext(incidentID) }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ActionBar(incident: incident, pending: store.pending[incidentID]) { action in
                switch action {
                case .falseAlarm: confirmingFalseAlarm = incident
                case .addNote: showsNote = true
                default: Task { await store.perform(action, on: incidentID) }
                }
            }
        }
        .sensoryFeedback(.success, trigger: store.completedActions)
        .sensoryFeedback(.error, trigger: store.actionError) { $1 != nil }
        .falseAlarmConfirmation($confirmingFalseAlarm) { _ in
            Task { await store.perform(.falseAlarm, on: incidentID) }
        }
        .alert(L("Escalate now?"), isPresented: $confirmsEscalation) {
            Button(L("Escalate Now")) { Task { await store.perform(.escalate, on: incidentID) } }
            Button(L("Cancel"), role: .cancel) {}
        } message: {
            Text(L("The next people on the escalation path are contacted immediately."))
        }
        .sheet(isPresented: $showsNote) { AddNoteSheet(incidentID: incidentID, store: store) }
        .fullScreen(item: $openCamera) { camera in
            CameraLiveView(incidentID: incidentID, initialCamera: camera, store: store)
        }
    }

    private func silence(_ incident: Incident, for duration: SilenceDuration) {
        Task { await store.perform(.silence(duration), on: incident.id) }
    }

    private func header(_ incident: Incident) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { badges(incident) }
                VStack(alignment: .leading, spacing: 6) { badges(incident) }
            }
            Text(incident.title).font(.title.bold()).foregroundStyle(TriageTheme.text)
                .accessibilityAddTraits(.isHeader)
            if !incident.summary.isEmpty {
                Text(incident.summary).foregroundStyle(TriageTheme.textSecondary)
            }
            HStack(spacing: 6) {
                Image(systemName: incident.sourceSymbol)
                RelativeTime(date: incident.createdAt, prefix: L("\(incident.sourceLabel) · opened"))
            }
            .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
        }
    }

    @ViewBuilder
    private func badges(_ incident: Incident) -> some View {
        StatusBadge(status: incident.status)
        SeverityBadge(severity: incident.severity)
        if incident.isTest { TestBadge() }
        if incident.isActive { ActivityPill(state: incident.activityState).padding(.leading, 2) }
    }
}

extension View {
    @ViewBuilder
    fileprivate func fullScreen<Item: Identifiable, Content: View>(
        item: Binding<Item?>, @ViewBuilder content: @escaping (Item) -> Content
    ) -> some View {
        #if os(iOS)
        fullScreenCover(item: item, content: content)
        #else
        sheet(item: item, content: content)
        #endif
    }
}

// MARK: - Actions

/// One primary action for the current state, with the alternatives beneath it.
struct ActionBar: View {
    let incident: Incident
    let pending: IncidentAction?
    let act: (IncidentAction) -> Void

    var body: some View {
        VStack(spacing: 10) {
            if incident.status == .new || incident.status == .unknown {
                primary(L("Acknowledge"), "checkmark", .acknowledge).buttonStyle(.triagePrimary)
                HStack(spacing: 8) {
                    secondary(L("False alarm"), "bell.slash", .falseAlarm)
                    secondary(L("Resolve"), "checkmark.circle", .resolve)
                    secondary(L("Add Note"), "square.and.pencil", .addNote)
                }
            } else if incident.status == .acked {
                primary(L("Resolve"), "checkmark.circle", .resolve, spinner: TriageTheme.background).buttonStyle(.triageNeutral)
                HStack(spacing: 8) {
                    secondary(L("False alarm"), "bell.slash", .falseAlarm)
                    secondary(L("Add Note"), "square.and.pencil", .addNote)
                }
            } else {
                secondary(L("Add Note"), "square.and.pencil", .addNote)
            }
        }
        .disabled(pending != nil)
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.top, 12)
        .padding(.bottom, 8)
        .background(alignment: .top) {
            TriageTheme.background.opacity(0.94).background(.thinMaterial).ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .top) { TriageTheme.border.frame(height: 1) }
        }
    }

    private func primary(_ title: String, _ symbol: String, _ action: IncidentAction, spinner: Color = .white) -> some View {
        Button { act(action) } label: {
            BusyLabel(title: title, symbol: symbol, isBusy: pending == action, tint: spinner)
        }
    }

    private func secondary(_ title: String, _ symbol: String, _ action: IncidentAction) -> some View {
        Button { act(action) } label: {
            VStack(spacing: 4) {
                ZStack {
                    Image(systemName: symbol).opacity(pending == action ? 0 : 1)
                    if pending == action { ProgressView().controlSize(.small) }
                }
                Text(title).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.75)
            }
            .padding(.horizontal, 4)
        }
        .buttonStyle(SecondaryButtonStyle(minHeight: 54))
        .accessibilityLabel(title)
    }
}

struct AddNoteSheet: View {
    let incidentID: String
    let store: IncidentStore
    @ViewState private var note = ""
    @FocusState private var isFocused: Bool
    @Environment(\.dismiss) private var dismiss

    private var trimmed: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                TextField(L("What did you see or do?"), text: $note, axis: .vertical)
                    .textFieldStyle(.plain)
                    .lineLimit(4...10)
                    .focused($isFocused)
                    .padding(14)
                    .background(TriageTheme.surface, in: .rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: TriageTheme.controlRadius, style: .continuous).strokeBorder(TriageTheme.border))
                if let error = store.actionError { Notice(message: error) }
                Spacer()
            }
            .padding(TriageTheme.gutter)
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Add Note"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("Save")) {
                        Task { if await store.perform(.addNote, on: incidentID, note: trimmed) { dismiss() } }
                    }
                    .disabled(trimmed.isEmpty || store.pending[incidentID] != nil)
                }
            }
        }
        .presentationDetents([.medium])
        .onAppear { isFocused = true }
    }
}

// MARK: - Escalation

/// Answers the only question that matters before acknowledging: when does the next person get paged?
struct EscalationCard: View {
    let incident: Incident
    let run: EscalationRun?
    var profiles: [UserProfile] = []
    let isBusy: Bool
    let escalateNow: () -> Void

    var body: some View {
        if incident.status == .new, let run, run.status.isRunning, let due = run.nextEscalationAt {
            Card(isUrgent: true) { countdown(run: run, due: due) }
        } else {
            Card {
                if let actor, actor.isHuman {
                    HStack(spacing: 8) {
                        UserAvatarView(profile: actor.profile, fallbackName: actor.name, size: 20)
                        Text(summary(actorName: actor.name))
                            .font(.subheadline)
                            .foregroundStyle(TriageTheme.text)
                    }
                } else {
                    Label { Text(summary(actorName: actor?.name)).foregroundStyle(TriageTheme.text) } icon: {
                        Image(systemName: summarySymbol).foregroundStyle(TriageTheme.textSecondary)
                    }
                    .font(.subheadline)
                }
            }
        }
    }

    private var actor: (profile: UserProfile?, name: String, isHuman: Bool)? {
        let raw: String? = switch incident.status {
        case .acked: incident.ackedBy
        case .resolved, .falseAlarm: incident.closedBy
        default: nil
        }
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let isHuman = TimelineSection.isHumanActor(raw)
        let profile = isHuman ? resolveProfile(forActor: raw, in: profiles, fallbackMe: nil) : nil
        let name = profile?.shownName ?? TimelineSection.actor(raw)
        return (profile, name, isHuman)
    }

    private func countdown(run: EscalationRun, due: Date) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { timeline in
            let remaining = due.timeIntervalSince(timeline.date)
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(run.status == .pendingGrace ? L("Escalation starts in") : L("Next escalation in"))
                            .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
                        Text(remaining > 0 ? Self.clock(remaining) : L("Now"))
                            .font(.system(.largeTitle, design: .rounded, weight: .bold))
                            .monospacedDigit()
                            .contentTransition(.numericText(countsDown: true))
                            .foregroundStyle(TriageTheme.accentText)
                    }
                    .accessibilityElement(children: .combine)
                    Spacer()
                    Button(action: escalateNow) {
                        BusyLabel(title: L("Escalate Now"), symbol: "arrow.up.forward", isBusy: isBusy, tint: TriageTheme.text)
                            .padding(.horizontal, 14)
                    }
                    .buttonStyle(SecondaryButtonStyle(minHeight: 44))
                    .fixedSize()
                    .disabled(isBusy)
                }
                ProgressView(value: progress(run: run, due: due, now: timeline.date))
                    .tint(TriageTheme.accentText)
                    .accessibilityHidden(true)
                Text(L("Step \(run.nextStepNumber) runs unless someone acknowledges."))
                    .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
            }
            .animation(.snappy, value: Int(remaining))
        }
    }

    private func progress(run: EscalationRun, due: Date, now: Date) -> Double {
        let start = Double(run.updatedAtMs) / 1000
        let total = due.timeIntervalSince1970 - start
        guard total > 0 else { return 1 }
        return min(1, max(0, (now.timeIntervalSince1970 - start) / total))
    }

    static func clock(_ interval: TimeInterval) -> String {
        let seconds = Int(interval.rounded(.up))
        return Duration.seconds(seconds).formatted(.time(pattern: seconds >= 3600 ? .hourMinuteSecond : .minuteSecond))
    }

    private func summary(actorName: String?) -> String {
        switch incident.status {
        case .acked:
            actorName.map { L("Escalation stopped. Acknowledged by \($0).") }
                ?? L("Escalation stopped. Someone acknowledged.")
        case .resolved:
            actorName.map { L("Closed by \($0).") } ?? L("Closed by the source.")
        case .falseAlarm:
            actorName.map { L("Marked as a false alarm by \($0).") } ?? L("Marked as false alarm")
        case .autoSuppressed: L("Suppressed automatically. Nobody was paged.")
        case .new, .unknown:
            run == nil
                ? L("No escalation path is attached. Nobody else will be paged.")
                : L("Every escalation step has run, and nobody has acknowledged.")
        }
    }

    private var summarySymbol: String {
        switch incident.status {
        case .new, .unknown: "exclamationmark.triangle"
        case .acked: "hand.raised"
        default: incident.status.symbol
        }
    }
}

// MARK: - Deliveries

struct DeliverySection: View {
    let deliveries: [DeliveryAttempt]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Who was contacted"))
            Card(padding: 0) {
                VStack(spacing: 0) {
                    ForEach(deliveries) { attempt in
                        row(attempt)
                        if attempt.id != deliveries.last?.id { Divider().overlay(TriageTheme.border).padding(.leading, 54) }
                    }
                }
            }
        }
    }

    private func row(_ attempt: DeliveryAttempt) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: attempt.isCancel ? "bell.slash.fill" : attempt.channel.symbol)
                .foregroundStyle(TriageTheme.textSecondary).frame(width: 26).padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(attempt.contactID.isEmpty ? attempt.maskedDestination : attempt.contactID)
                    .font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                Text(subtitle(attempt)).font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                if !attempt.errorMessage.isEmpty {
                    Text(attempt.errorMessage).font(.footnote).foregroundStyle(TriageTheme.accentText)
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 6) {
                Badge(text: attempt.status.label, tint: attempt.status.tint)
                if attempt.isCancel { Badge(text: L("\(attempt.channel.label) Cancel"), symbol: "arrow.uturn.backward") }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    private func subtitle(_ attempt: DeliveryAttempt) -> String {
        let time = attempt.createdAt.formatted(date: .omitted, time: .standard)
        if attempt.isCancel { return L("Told to stand down · \(time)") }
        let channel = attempt.channel == .hardwareSms ? L("SMS to \(attempt.maskedDestination)") : attempt.channel.label
        return L("Step \(attempt.stepNumber) · \(channel) · \(time)")
    }
}

// MARK: - Timeline

struct TimelineSection: View {
    let events: [IncidentEvent]
    var profiles: [UserProfile] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionTitle(L("Timeline"))
            if events.isEmpty {
                Text(L("Nothing recorded yet.")).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(events) { event in row(event, isLast: event.id == events.last?.id) }
            }
        }
    }

    private func row(_ event: IncidentEvent, isLast: Bool) -> some View {
        let style = Self.style(event)
        let person = Self.person(for: event.actor, profiles: profiles)
        return HStack(alignment: .top, spacing: 12) {
            if let person {
                UserAvatarView(profile: person.profile, fallbackName: person.name, size: 28)
            } else {
                Image(systemName: style.symbol)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(style.tint)
                    .frame(width: 28, height: 28)
                    .background(style.tint.opacity(0.12), in: .circle)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(style.title).font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                if let detail = style.detail {
                    Text(detail).font(.subheadline).foregroundStyle(TriageTheme.text).textSelection(.enabled)
                }
                Text("\(person?.name ?? Self.actor(event.actor)) · \(event.createdAt.formatted(date: .omitted, time: .standard))")
                    .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
            }
            .padding(.top, 4)
            .padding(.bottom, isLast ? 0 : 20)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(alignment: .topLeading) {
            if !isLast { TriageTheme.border.frame(width: 1.5).padding(.top, 32).padding(.leading, 13.25).padding(.bottom, 4) }
        }
        .accessibilityElement(children: .combine)
    }

    /// Whether an actor is a person rather than an automatic system or alert source.
    static func isHumanActor(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return !trimmed.hasPrefix("system:") && !trimmed.hasPrefix("source:")
    }

    /// The resolved person behind an actor, or `nil` when the actor is a system or source.
    static func person(for actor: String, profiles: [UserProfile]) -> (profile: UserProfile?, name: String)? {
        guard isHumanActor(actor) else { return nil }
        let raw = actor.trimmingCharacters(in: .whitespacesAndNewlines)
        let profile = resolveProfile(forActor: raw, in: profiles, fallbackMe: nil)
        let name = profile?.shownName ?? Self.actor(raw)
        return (profile, name)
    }

    static func style(_ event: IncidentEvent) -> (title: String, detail: String?, symbol: String, tint: Color) {
        switch event.eventType {
        case "incident_created": (L("Incident opened"), event.message, "bell.badge.fill", TriageTheme.accentText)
        case "incident_acked": (L("Acknowledged [event]"), nil, "checkmark", TriageTheme.caution)
        case "incident_resolved": (L("Resolved [event]"), note(event), "checkmark.circle.fill", TriageTheme.positive)
        case "incident_false_alarm": (L("Marked as false alarm"), note(event), "bell.slash.fill", TriageTheme.slate)
        case "operator_note": (L("Note"), event.message, "text.bubble.fill", TriageTheme.slate)
        case "escalation_step_executed": (stepTitle(event), nil, "arrow.up.forward", TriageTheme.orange)
        case "false_alarm_cancels_dispatched": (L("Responders told to stand down"), nil, "arrow.uturn.backward", TriageTheme.slate)
        default: (event.message.isEmpty ? event.eventType : event.message, nil, "circle.fill", TriageTheme.slate)
        }
    }

    /// The server records "Marked as false alarm by owner: Courier"; the part after the actor is the note.
    private static func note(_ event: IncidentEvent) -> String? {
        guard let range = event.message.range(of: "by \(event.actor): ") else { return nil }
        let note = event.message[range.upperBound...]
        return note.isEmpty ? nil : String(note)
    }

    private struct StepPayload: Decodable {
        let stepIndex: Int
        let channel: ChannelKind
        let failed: Bool?
        enum CodingKeys: String, CodingKey { case stepIndex = "step_index", channel, failed }
    }

    private static func stepTitle(_ event: IncidentEvent) -> String {
        guard let step = try? JSONDecoder().decode(StepPayload.self, from: Data(event.payloadJSON.utf8)) else { return event.message }
        let number = StepNumber(index: step.stepIndex).rawValue
        return step.failed == true ? L("Step \(number): \(step.channel.label) failed") : L("Step \(number): \(step.channel.label)")
    }

    /// `source:frigate` becomes `Frigate`; people keep their names.
    static func actor(_ raw: String) -> String {
        guard let colon = raw.firstIndex(of: ":") else { return raw }
        let name = raw[raw.index(after: colon)...]
        return name.prefix(1).uppercased() + name.dropFirst()
    }
}

// MARK: - Alertmanager context

struct AlertContextSection: View {
    let incident: Incident
    let silence: (SilenceDuration) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                SectionTitle(L("Alert details"))
                Menu {
                    ForEach(SilenceDuration.allCases) { duration in Button(duration.label) { silence(duration) } }
                } label: {
                    Label(L("Silence"), systemImage: "moon.zzz").font(.subheadline.weight(.semibold))
                }
            }
            if !incident.attributes.isEmpty {
                Card {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(incident.attributes.sorted { $0.key < $1.key }, id: \.key) { key, value in
                            VStack(alignment: .leading, spacing: 1) {
                                Text(key).font(.caption).foregroundStyle(TriageTheme.textSecondary)
                                Text(value).font(.subheadline).foregroundStyle(TriageTheme.text).textSelection(.enabled)
                            }
                        }
                    }
                }
            }
        }
    }
}
