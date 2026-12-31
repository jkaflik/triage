import SwiftUI
import TriageKit

public struct IncidentListView: View {
    private let session: TriageSession
    @Bindable private var store: IncidentStore
    private let push: PushRegistration
    private let health: APIHealthMonitor
    @ViewState private var filter: IncidentFilter = .active
    @ViewState private var showsSettings = false
    @ViewState private var showsSignIn = false
    @ViewState private var showsReplay = false
    /// One sheet has to be gone before the next can appear.
    @ViewState private var signsInAfterReplay = false
    @ScaledMetric(relativeTo: .body) private var iconScale = 1.0
    @ViewState private var confirmingFalseAlarm: Incident?

    public init(session: TriageSession, store: IncidentStore, push: PushRegistration, health: APIHealthMonitor) {
        self.session = session
        self.store = store
        self.push = push
        self.health = health
    }

    public var body: some View {
        let incidents = store.incidents(matching: filter)
        List {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    headerBar
                    Picker(L("Filter"), selection: $filter) {
                        ForEach(IncidentFilter.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    notices
                }
                .plainRow(top: 6, bottom: 10)
            }

            if incidents.isEmpty {
                emptyState.plainRow(top: 40, bottom: 0)
            } else {
                section(L("Needs response [section]"), incidents.filter { $0.status == .new || $0.status == .unknown })
                section(L("Acknowledged [section]"), incidents.filter { $0.status == .acked })
                section(L("Closed"), incidents.filter { $0.status.isTerminal })
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(TriageTheme.background)
        .environment(\.defaultMinListRowHeight, 0)
        .navigationTitle(L("Incidents"))
        .triageNavigationBarVisibility(.hidden)
        .refreshable { await store.refresh() }
        .animation(.snappy, value: incidents)
        .animation(.snappy, value: HealthBanner.isNeeded(for: health.state))
        .sensoryFeedback(.success, trigger: store.completedActions)
        .sensoryFeedback(.warning, trigger: store.openCount(.active)) { $1 > $0 }
        .sheet(isPresented: $showsSettings) { SettingsView(session: session, push: push) }
        .sheet(isPresented: $showsReplay, onDismiss: { if signsInAfterReplay { (signsInAfterReplay, showsSignIn) = (false, true) } }) {
            IncidentReplayView(api: store.api, signIn: { (signsInAfterReplay, showsReplay) = (true, false) }) { session.open(incidentID: $0) }
        }
        // A real incident, whether tapped here or in a notification, must never open behind the simulation.
        .onChange(of: session.path) { if !session.path.isEmpty { showsReplay = false } }
        .sheet(isPresented: $showsSignIn) { ReauthenticationView(session: session) }
        .falseAlarmConfirmation($confirmingFalseAlarm) { incident in
            Task { await store.perform(.falseAlarm, on: incident.id) }
        }
    }

    private var headerBar: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 12) {
                Text(L("Incidents"))
                    .font(.largeTitle.weight(.bold))
                    .foregroundStyle(TriageTheme.text)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                Spacer(minLength: 8)
                HStack(spacing: 4) {
                    headerButton(L("Triage replay"), symbol: "square.stack.3d.up") { showsReplay = true }
                    headerButton(L("Settings"), symbol: "gearshape") { showsSettings = true }
                }
            }
            ConnectionStatus(
                state: store.connection, isStopped: store.accessProblem != nil,
                openCount: store.openCount(filter), hasLoaded: store.hasLoaded
            )
        }
    }

    private func headerButton(_ label: String, symbol: String, action: @escaping () -> Void) -> some View {
        // Grows with the text, up to where the title would lose its place.
        let scale = min(max(iconScale, 1), 1.4)
        return Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17 * scale, weight: .medium))
                .foregroundStyle(TriageTheme.accentText)
                .frame(width: 38 * scale, height: 38 * scale)
                .background(TriageTheme.surfaceRaised, in: Circle())
                .overlay(Circle().strokeBorder(TriageTheme.border, lineWidth: 1))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var notices: some View {
        HealthBanner(health: health, showsOldIncidents: store.hasLoaded) {
            Task {
                await health.checkNow()
                if case .healthy = health.state { await store.refresh() }
            }
        }
        if session.needsSignIn {
            Button { showsSignIn = true } label: {
                Notice(message: L("You’re signed out. Tap to sign in again."), symbol: "person.crop.circle.badge.exclamationmark", tint: TriageTheme.accentText)
            }
            .buttonStyle(.plain)
        }
        if !store.isOpenListComplete {
            Notice(message: L("There are more open incidents than this app can load (\(TriageAPIClient.maximumPageSize) at a time). Some are missing from this list."))
        }
        if let error = store.actionError { Notice(message: error) }
        if let error = store.loadError, !session.needsSignIn, !HealthBanner.isNeeded(for: health.state) {
            Notice(message: store.hasLoaded ? L("\(error) Showing the last known state.") : error, symbol: "wifi.exclamationmark")
        }
        if !store.isHistoryCurrent, store.loadError == nil {
            Notice(
                message: L("Recent history and drills couldn’t be updated. The open incidents are current."),
                symbol: "clock.arrow.circlepath", tint: TriageTheme.slate
            )
        }
        if push.permissions.isDetermined, !push.permissions.isAllowed {
            Button { showsSettings = true } label: {
                Notice(message: L("Notifications are off, so this phone won’t ring."), symbol: "bell.slash.fill")
            }
            .buttonStyle(.plain)
        } else if let problem = push.contactProblem, store.loadError == nil {
            Button { showsSettings = true } label: { Notice(message: problem, symbol: "bell.slash.fill") }
                .buttonStyle(.plain)
        } else if push.permissions.isAllowed, push.contactCheck == .loaded, push.contactID == nil {
            Button { showsSettings = true } label: {
                Notice(message: L("Choose who this phone rings for. Until then it won’t be paged."), symbol: "person.crop.circle.badge.questionmark")
            }
            .buttonStyle(.plain)
        } else if case .failed(let message) = push.state {
            Button { showsSettings = true } label: {
                Notice(message: L("This phone isn’t registered for paging. \(message)"), symbol: "iphone.slash")
            }
            .buttonStyle(.plain)
        }
        ForEach(push.leftovers) { leftover in
            Button { showsSettings = true } label: { Notice(message: leftover.explanation, symbol: "bell.badge.fill") }
                .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if !store.hasLoaded, store.loadError == nil, store.accessProblem == nil {
            ProgressView().frame(maxWidth: .infinity)
        } else if !store.isKnown(filter) {
            // Never reassure anyone with a list that could not be checked.
            VStack(spacing: 10) {
                Image(systemName: "questionmark.circle").font(.system(size: 40, weight: .light)).foregroundStyle(TriageTheme.caution)
                Text(L("Status unknown")).font(.title3.weight(.semibold)).foregroundStyle(TriageTheme.text)
                Text(L("The list couldn’t be checked, so something may still need a response."))
                    .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
        } else {
            VStack(spacing: 10) {
                Image(systemName: filter == .test ? "flask" : "checkmark.circle")
                    .font(.system(size: 40, weight: .light))
                    .foregroundStyle(filter == .test ? TriageTheme.slate : TriageTheme.positive)
                Text(filter == .test ? L("No test incidents") : filter == .active ? L("All quiet") : L("No incidents yet"))
                    .font(.title3.weight(.semibold)).foregroundStyle(TriageTheme.text)
                Text(filter == .test ? L("Drills started from the simulator appear here.") : L("Nothing needs a response right now."))
                    .font(.subheadline).foregroundStyle(TriageTheme.textSecondary)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private func section(_ title: String, _ incidents: [Incident]) -> some View {
        if !incidents.isEmpty {
            Section {
                SectionTitle(title, detail: "\(incidents.count)").plainRow(top: 12, bottom: 6)
                ForEach(incidents) { incident in
                    IncidentRow(incident: incident, pending: store.pending[incident.id]) {
                        Task { await store.perform(.acknowledge, on: incident.id) }
                    }
                    .background { NavigationLink(value: incident.id) { EmptyView() }.opacity(0) }
                    .plainRow(top: 5, bottom: 5)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if incident.isActive {
                            Button { confirmingFalseAlarm = incident } label: { Label(L("False alarm"), systemImage: "bell.slash.fill") }
                                .tint(TriageTheme.slate)
                        }
                    }
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        if incident.status == .new {
                            Button { Task { await store.perform(.acknowledge, on: incident.id) } } label: { Label(L("Acknowledge"), systemImage: "checkmark") }
                                .tint(TriageTheme.accent)
                        } else if incident.status == .acked {
                            Button { Task { await store.perform(.resolve, on: incident.id) } } label: { Label(L("Resolve"), systemImage: "checkmark.circle") }
                                .tint(TriageTheme.positive)
                        }
                    }
                }
            }
        }
    }
}

private struct ConnectionStatus: View {
    let state: ConnectionState
    /// Nothing is trying to reconnect until the user acts.
    let isStopped: Bool
    let openCount: Int
    let hasLoaded: Bool

    var body: some View {
        HStack(spacing: 7) {
            PulsingDot(
                color: state == .live ? TriageTheme.positive : state == .offline ? TriageTheme.caution : TriageTheme.textSecondary,
                isActive: state == .live
            )
            Text(text).foregroundStyle(TriageTheme.textSecondary)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }

    private var text: String {
        let connection = switch state {
        case .live: L("Live updates")
        case .connecting: L("Connecting…")
        case .offline: isStopped ? L("Not connected") : L("Reconnecting…")
        }
        guard hasLoaded else { return connection }
        return openCount == 0 ? connection : L("\(connection) · \(openCount) open")
    }
}

struct IncidentRow: View {
    let incident: Incident
    let pending: IncidentAction?
    let acknowledge: () -> Void

    private var canAcknowledge: Bool { incident.status == .new }

    var body: some View {
        Card(isUrgent: canAcknowledge && !incident.hasRecovered) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    if incident.isActive {
                        SeverityBadge(severity: incident.severity)
                        ActivityPill(state: incident.activityState)
                    } else {
                        StatusBadge(status: incident.status)
                    }
                    if incident.isTest { TestBadge() }
                    Spacer(minLength: 4)
                    RelativeTime(date: incident.createdAt, isCompact: true)
                        .font(.caption).foregroundStyle(TriageTheme.textSecondary).lineLimit(1)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(incident.title).font(.headline).foregroundStyle(TriageTheme.text)
                    if !incident.summary.isEmpty {
                        Text(incident.summary).font(.subheadline).foregroundStyle(TriageTheme.textSecondary).lineLimit(2)
                    }
                }
                HStack(spacing: 6) {
                    Image(systemName: incident.sourceSymbol).accessibilityHidden(true)
                    Text(context)
                }
                    .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                if incident.group.total > 0 {
                    note(L("Related alerts: \(incident.group.total)"), symbol: "square.stack.3d.up")
                }
                if incident.status == .new, incident.hasRecovered {
                    note(L("Recovered, paging stopped"), symbol: "bell.slash")
                }
                if canAcknowledge {
                    Button(action: acknowledge) {
                        BusyLabel(title: L("Acknowledge"), symbol: "checkmark", isBusy: pending == .acknowledge, tint: TriageTheme.accentText)
                    }
                    .buttonStyle(.triageRespond)
                    .disabled(pending != nil)
                    .padding(.top, 4)
                }
            }
        }
        .contentShape(.rect)
    }

    private func note(_ text: String, symbol: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol).accessibilityHidden(true)
            Text(text).fontWeight(.semibold)
        }
        .font(.footnote).foregroundStyle(TriageTheme.text)
    }

    private var context: String {
        var parts = [incident.sourceLabel]
        if let camera = incident.cameras.first { parts.append(camera.name) }
        if let by = incident.ackedBy, incident.status == .acked { parts.append(L("Acknowledged by \(by)")) }
        return parts.joined(separator: " · ")
    }
}

extension View {
    fileprivate func plainRow(top: CGFloat, bottom: CGFloat) -> some View {
        listRowInsets(EdgeInsets(top: top, leading: TriageTheme.gutter, bottom: bottom, trailing: TriageTheme.gutter))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }

    /// A false alarm closes the incident and texts everyone already paged, so it always asks first.
    func falseAlarmConfirmation(_ incident: Binding<Incident?>, confirm: @escaping (Incident) -> Void) -> some View {
        alert(
            L("Mark as a false alarm?"),
            isPresented: Binding(get: { incident.wrappedValue != nil }, set: { if !$0 { incident.wrappedValue = nil } }),
            presenting: incident.wrappedValue
        ) { value in
            Button(L("Mark as False Alarm"), role: .destructive) { confirm(value) }
            Button(L("Cancel"), role: .cancel) {}
        } message: { _ in
            Text(L("This closes the incident and tells everyone who was contacted to stand down."))
        }
    }
}
