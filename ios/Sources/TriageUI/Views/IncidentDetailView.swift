import SwiftUI
import TriageKit

public struct IncidentDetailView: View {
    private let incidentID: String
    @Bindable private var store: IncidentStore
    @ViewState private var aiModel: IncidentAiModel
    @ViewState private var confirmingFalseAlarm: Incident?
    @ViewState private var confirmsEscalation = false
    @ViewState private var showsNote = false
    @ViewState private var showsCopilot = false
    @ViewState private var openCamera: CameraInfo?

    public init(incidentID: String, store: IncidentStore) {
        self.incidentID = incidentID
        self.store = store
        _aiModel = ViewState(initialValue: IncidentAiModel(incidentID: incidentID, api: store.api))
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
        .inlineNavigationTitle(store.incidents[incidentID]?.group.rootID != nil ? L("Related incident") : L("Incident"))
        .triageNavigationBarVisibility(.visible)
        .task(id: incidentID) {
            if aiModel.incidentID != incidentID {
                aiModel = IncidentAiModel(incidentID: incidentID, api: store.api)
            }
            async let profiles: Void = store.loadProfiles()
            async let ai: Void = aiModel.load()
            await store.loadContext(incidentID)
            await profiles
            await ai
        }
        .task(id: incidentID) {
            for await event in store.aiEvents(for: incidentID) {
                if aiModel.apply(event) {
                    await aiModel.load()
                }
            }
        }
    }

    private func content(_ incident: Incident, context: IncidentContext?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                header(incident)
                if let error = store.actionError { Notice(message: error) }
                if let error = store.contextErrors[incidentID] { Notice(message: error, symbol: "wifi.exclamationmark") }
                if aiModel.isVisible {
                    VStack(spacing: 12) {
                        IncidentAiApprovalsBanner(model: aiModel)
                        IncidentAiBriefCard(model: aiModel) { showsCopilot = true }
                    }
                }
                if let rootID = incident.group.rootID {
                    GroupMembershipCard(
                        incident: incident, rootID: rootID,
                        rootTitle: context?.rootTitle ?? store.incidents[rootID]?.title,
                        isBusy: store.pending[incidentID] == .split
                    ) {
                        Task { await store.perform(.split, on: incidentID) }
                    }
                }
                // While a group covers the alert, it has no escalation of its own.
                if let context, incident.status != .new || !incident.group.isSilent {
                    EscalationCard(
                        incident: incident, run: context.run, profiles: store.profiles,
                        isBusy: store.pending[incidentID] == .escalate
                    ) {
                        confirmsEscalation = true
                    }
                }
                RelatedAlertsSection(incident: incident, related: context?.related ?? [])
                EvidenceSection(incident: incident, media: store.media) { openCamera = $0 }
                if incident.hasPromqlTrigger { PromqlCardView(incident: incident, api: store.api) }
                if incident.hasClickHouseContext { ClickHouseCardView(incident: incident, api: store.api) }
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
        .refreshable {
            async let context: Void = store.loadContext(incidentID)
            async let ai: Void = aiModel.load()
            await context
            await ai
        }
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
        .sheet(isPresented: $showsCopilot) { IncidentAiCopilotSheet(incident: incident, model: aiModel) }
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
                Image(systemName: DisplayText.sourceSymbol(for: incident.sourceType))
                RelativeTime(date: incident.createdAt, prefix: L("\(DisplayText.sourceLabel(for: incident.sourceType)) · opened"))
            }
            .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
        }
    }

    @ViewBuilder
    private func badges(_ incident: Incident) -> some View {
        if incident.status == .new, incident.group.isSilent {
            Badge(text: L("In a group"), symbol: "square.stack.3d.up.fill")
        } else {
            StatusBadge(status: incident.status)
        }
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
            if incident.isActive, incident.group.isSilent {
                // Acknowledging belongs to the main incident, linked above.
                HStack(spacing: 8) {
                    secondary(L("False alarm"), "bell.slash", .falseAlarm)
                    secondary(L("Resolve"), "checkmark.circle", .resolve)
                    secondary(L("Add Note"), "square.and.pencil", .addNote)
                }
            } else if incident.status == .new || incident.status == .unknown {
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
        if incident.status == .new, !incident.hasRecovered, let run, run.status.isRunning, let due = run.nextEscalationAt {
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
        case .new where incident.hasRecovered:
            L("The source reports that this is over, so paging has stopped. The incident stays open until someone acknowledges or resolves it.")
        case .new, .unknown:
            run == nil
                ? L("No escalation path is attached. Nobody else will be paged.")
                : L("Every escalation step has run, and nobody has acknowledged.")
        }
    }

    private var summarySymbol: String {
        switch incident.status {
        case .new where incident.hasRecovered: "bell.slash"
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
    enum CollapseKind: Equatable {
        case updates
        case suppressLate
    }

    enum Row: Identifiable {
        case event(IncidentEvent)
        case group(id: String, kind: CollapseKind, actor: String, cameras: [String], events: [IncidentEvent])

        var id: String {
            switch self {
            case .event(let e): e.id
            case .group(let id, _, _, _, _): id
            }
        }
    }

    let events: [IncidentEvent]
    var profiles: [UserProfile] = []
    @ViewState private var expandedGroups: Set<String> = []

    var body: some View {
        let rows = Self.groupedRows(from: events)
        VStack(alignment: .leading, spacing: 14) {
            SectionTitle(L("Timeline"))
            if rows.isEmpty {
                Text(L("Nothing recorded yet.")).font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { item in
                    let isLast = item.id == rows.last?.id
                    switch item {
                    case .event(let event):
                        row(event, isLast: isLast)
                    case .group(let id, let kind, let actor, let cameras, let items):
                        groupRow(id: id, kind: kind, actor: actor, cameras: cameras, events: items, isLast: isLast)
                    }
                }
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

    private func groupRow(
        id: String, kind: CollapseKind, actor: String, cameras: [String], events: [IncidentEvent], isLast: Bool
    ) -> some View {
        let isExpanded = expandedGroups.contains(id)
        let symbol = kind == .suppressLate ? "bell.slash" : "dot.radiowaves.left.and.right"
        let actorName = Self.actor(actor)
        let label = kind == .suppressLate
            ? L("\(events.count) repeated late suppressions")
            : L("\(events.count) routine updates")
        let cameraSuffix = cameras.isEmpty ? "" : " · \(cameras.joined(separator: ", "))"

        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(TriageTheme.slate)
                .frame(width: 28, height: 28)
                .background(TriageTheme.slate.opacity(0.1), in: .circle)

            VStack(alignment: .leading, spacing: 8) {
                Button {
                    withAnimation(.snappy) {
                        if isExpanded { expandedGroups.remove(id) } else { expandedGroups.insert(id) }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(TriageTheme.textSecondary)
                        Text("\(label)\(cameraSuffix)")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(TriageTheme.textSecondary)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Text(actorName)
                            .font(.caption)
                            .foregroundStyle(TriageTheme.textSecondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)

                if isExpanded {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(events) { ev in
                            let evStyle = Self.style(ev)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(evStyle.detail ?? evStyle.title)
                                    .font(.caption)
                                    .foregroundStyle(TriageTheme.text)
                                Text(ev.createdAt.formatted(date: .omitted, time: .standard))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(TriageTheme.textSecondary)
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(TriageTheme.surfaceRaised.opacity(0.6), in: .rect(cornerRadius: 10, style: .continuous))
                }
            }
            .padding(.top, 1)
            .padding(.bottom, isLast ? 0 : 20)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(alignment: .topLeading) {
            if !isLast { TriageTheme.border.frame(width: 1.5).padding(.top, 32).padding(.leading, 13.25).padding(.bottom, 4) }
        }
    }

    static func groupedRows(from events: [IncidentEvent]) -> [Row] {
        var rows: [Row] = []
        var run: [IncidentEvent] = []
        var runKind: CollapseKind?
        var runActor = ""

        func flush() {
            guard !run.isEmpty else { return }
            if run.count == 1, let only = run.first {
                rows.append(.event(only))
            } else if let kind = runKind, let first = run.first, let last = run.last {
                var cameras: [String] = []
                for ev in run {
                    if let cam = camera(from: ev), !cameras.contains(cam) {
                        cameras.append(cam)
                    }
                }
                rows.append(.group(id: "group:\(first.id):\(last.id)", kind: kind, actor: runActor, cameras: cameras, events: run))
            }
            run.removeAll(keepingCapacity: true)
            runKind = nil
            runActor = ""
        }

        for event in events {
            guard let kind = collapseKind(for: event) else {
                flush()
                rows.append(.event(event))
                continue
            }
            if runKind == kind && runActor == event.actor {
                run.append(event)
            } else {
                flush()
                run = [event]
                runKind = kind
                runActor = event.actor
            }
        }
        flush()
        return rows
    }

    private static func collapseKind(for event: IncidentEvent) -> CollapseKind? {
        switch event.eventType {
        case "signal_update", "signal_trigger": .updates
        case "signal_suppress_late": .suppressLate
        default: nil
        }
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
        let payload = signalPayload(from: event)
        let cam = camera(from: event, payload: payload)
        switch event.eventType {
        case "incident_created":
            return (L("Incident opened"), event.message, "bell.badge.fill", TriageTheme.accentText)
        case "signal_camera_detected":
            let title = cam.map { L("Also detected on \($0)") } ?? L("Reported again")
            return (title, nil, "video.fill", TriageTheme.slate)
        case "signal_activity_resumed":
            return (L("Activity resumed"), event.message.isEmpty ? nil : event.message, "dot.radiowaves.left.and.right", TriageTheme.slate)
        case "signal_severity_escalated":
            let sevLabel = severityLabel(from: event, payload: payload)
            return (sevLabel.map { L("Severity raised to \($0)") } ?? event.message, nil, "arrow.up.circle.fill", TriageTheme.accentText)
        case "signal_recognition_updated":
            let label = payload?.attributes?["sub_label"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            let shown = (label?.isEmpty == false ? label : nil) ?? event.message.replacingOccurrences(of: "Recognized ", with: "")
            return (L("Recognized \(shown)"), nil, "person.crop.circle.badge.checkmark", TriageTheme.slate)
        case "signal_zones_updated":
            let zones = event.message.trimmingCharacters(in: .whitespacesAndNewlines)
            return (L("Entered \(zones)"), nil, "mappin.and.ellipse", TriageTheme.slate)
        case "signal_trigger", "signal_update":
            let detail = event.message.trimmingCharacters(in: .whitespacesAndNewlines)
            return (L("Reported again"), detail.isEmpty ? nil : detail, "dot.radiowaves.left.and.right", TriageTheme.slate)
        case "signal_clear_partial":
            let title = cam.map { L("\($0) went quiet") } ?? L("One detection ended")
            return (title, nil, "moon.fill", TriageTheme.slate)
        case "signal_clear_quiet":
            return (L("Source went quiet"), nil, "moon.fill", TriageTheme.slate)
        case "signal_clear_resolved":
            return (L("Cleared and resolved"), nil, "checkmark.circle.fill", TriageTheme.positive)
        case "signal_suppress_late":
            return (L("Suppression arrived too late"), nil, "bell.slash", TriageTheme.slate)
        case "auto_suppressed":
            return (L("Suppressed automatically"), nil, "bell.slash.fill", TriageTheme.slate)
        case "incident_grouped":
            return (L("Joined “\(event.message)”, which pages for both"), nil, "square.stack.3d.up", TriageTheme.slate)
        case "incident_linked":
            return (L("Linked to “\(event.message)”, but still pages separately"), nil, "square.stack.3d.up", TriageTheme.slate)
        case "incident_ungrouped":
            let title = event.actor == "system:grouping"
                ? L("The group no longer covers this incident, so it pages on its own")
                : L("Separated from its group")
            return (title, nil, "arrow.triangle.branch", TriageTheme.slate)
        case "group_cause_cleared":
            return (L("The cause cleared. Related incidents still active: \(trailingCount(event))."), nil, "moon.fill", TriageTheme.slate)
        case "group_symptoms_persist":
            return (
                L("Reopened: the cause cleared, but related incidents are still active (\(trailingCount(event)))"), nil,
                "bell.badge.fill", TriageTheme.accentText
            )
        case "group_recovered":
            return (L("The cause and all related incidents have cleared"), nil, "checkmark.circle.fill", TriageTheme.positive)
        case "incident_acked":
            return (L("Acknowledged [event]"), nil, "checkmark", TriageTheme.caution)
        case "incident_resolved":
            return (L("Resolved [event]"), note(event), "checkmark.circle.fill", TriageTheme.positive)
        case "incident_false_alarm":
            return (L("Marked as false alarm"), note(event), "bell.slash.fill", TriageTheme.slate)
        case "operator_note":
            return (L("Note"), event.message, "text.bubble.fill", TriageTheme.slate)
        case "escalation_step_executed":
            return (stepTitle(event), nil, "arrow.up.forward", TriageTheme.orange)
        case "sms_delivery_confirmed":
            let delivery = deliveryPayload(from: event)
            let title = delivery?.destination.map { L("SMS to \($0) delivered") } ?? L("SMS delivered")
            return (title, nil, "checkmark.circle.fill", TriageTheme.positive)
        case "sms_delivery_failed":
            let delivery = deliveryPayload(from: event)
            let title = delivery?.destination.map { L("SMS to \($0) failed") } ?? L("SMS delivery failed")
            return (title, delivery.flatMap(\.errorDetail), "xmark.circle.fill", TriageTheme.accentText)
        case "false_alarm_cancels_dispatched":
            return (L("Responders told to stand down"), nil, "arrow.uturn.backward", TriageTheme.slate)
        case "alertmanager_silence_created":
            return (silenceTitle(event), nil, "bell.slash", TriageTheme.slate)
        default:
            return (event.message.isEmpty ? event.eventType : event.message, nil, "circle.fill", TriageTheme.slate)
        }
    }

    /// The server ends these messages with the number of alerts.
    private static func trailingCount(_ event: IncidentEvent) -> Int {
        event.message.split(separator: " ").last.flatMap { Int($0) } ?? 0
    }

    private static func silenceTitle(_ event: IncidentEvent) -> String {
        if let range = event.message.range(of: #"for (\d+)s"#, options: .regularExpression) {
            let digits = event.message[range].filter(\.isNumber)
            if let seconds = Int(digits), seconds > 0 {
                let formatted = formatSilenceDuration(seconds)
                return L("Silenced in Alertmanager for \(formatted)")
            }
        }
        return L("Silenced in Alertmanager")
    }

    private static func formatSilenceDuration(_ seconds: Int) -> String {
        let formatter = DateComponentsFormatter()
        formatter.unitsStyle = .abbreviated
        formatter.maximumUnitCount = 2
        formatter.allowedUnits = [.day, .hour, .minute, .second]
        return formatter.string(from: TimeInterval(seconds)) ?? "\(seconds)s"
    }

    private struct SignalPayload: Decodable {
        let severity: String?
        let attributes: [String: String]?
    }

    private static func signalPayload(from event: IncidentEvent) -> SignalPayload? {
        guard !event.payloadJSON.isEmpty, let data = event.payloadJSON.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(SignalPayload.self, from: data)
    }

    private static func camera(from event: IncidentEvent, payload: SignalPayload? = nil) -> String? {
        let resolved = payload ?? signalPayload(from: event)
        if let cam = resolved?.attributes?["camera"]?.trimmingCharacters(in: .whitespacesAndNewlines), !cam.isEmpty {
            return cam
        }
        let suffix = " went quiet"
        let trimmed = event.message.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasSuffix(suffix) {
            let candidate = String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !candidate.isEmpty && !candidate.contains(" ") { return candidate }
        }
        return nil
    }

    private static func severityLabel(from event: IncidentEvent, payload: SignalPayload?) -> String? {
        let raw = payload?.severity?.lowercased()
            ?? event.message.split(separator: " ").last.map { String($0).lowercased() }
        switch raw {
        case "info": return L("Info")
        case "warning": return L("Warning")
        case "high": return L("High")
        case "critical": return L("Critical")
        default: return nil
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

    private struct DeliveryPayload: Decodable {
        let maskedDestination: String?
        let error: String?
        let errorMessage: String?
        let detail: String?

        enum CodingKeys: String, CodingKey {
            case maskedDestination = "masked_destination"
            case error
            case errorMessage = "error_message"
            case detail
        }

        /// The payload's pre-masked destination, never the raw phone number or event message.
        var destination: String? {
            guard let value = maskedDestination?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
            return value
        }

        var errorDetail: String? {
            for candidate in [error, errorMessage, detail] {
                if let candidate {
                    let cleaned = DisplayText.sanitize(candidate, limit: 200)
                    if !cleaned.isEmpty { return cleaned }
                }
            }
            return nil
        }
    }

    private static func deliveryPayload(from event: IncidentEvent) -> DeliveryPayload? {
        guard !event.payloadJSON.isEmpty, let data = event.payloadJSON.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(DeliveryPayload.self, from: data)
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
            if !incident.sourceAttributes.isEmpty {
                Card {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(incident.sourceAttributes.sorted { $0.key < $1.key }, id: \.key) { key, value in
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
