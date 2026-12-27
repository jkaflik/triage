import SwiftUI
import TriageKit

/// Says why the list may be out of date: this phone is cut off, or the server is down. Never both at once.
struct HealthBanner: View {
    let health: APIHealthMonitor
    /// Incidents from before are still on screen.
    let showsOldIncidents: Bool
    let checkNow: () -> Void

    /// Whether there is anything to say. Then it replaces the plain error of the last reload.
    static func isNeeded(for state: HealthState) -> Bool {
        switch state {
        case .deviceOffline, .apiUnreachable: true
        case .unknown, .healthy: false
        }
    }

    var body: some View {
        switch health.state {
        case .unknown, .healthy: EmptyView()
        case .deviceOffline: offline
        case .apiUnreachable(_, let reason, let watchdog): unreachable(reason, watchdog)
        }
    }

    private var offline: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "wifi.slash").foregroundStyle(TriageTheme.slate)
            VStack(alignment: .leading, spacing: 3) {
                Text(L("No internet connection on this iPhone")).foregroundStyle(TriageTheme.text)
                if showsOldIncidents { oldIncidents }
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(TriageTheme.slate.opacity(0.1), in: .rect(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private func unreachable(_ reason: UnreachableReason, _ watchdog: WatchdogCheckResult) -> some View {
        Card(isUrgent: true) {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    line("exclamationmark.icloud.fill", TriageTheme.accentText) {
                        Text(L("Cannot reach Triage API")).font(.headline).foregroundStyle(TriageTheme.text)
                    }
                    line(nil, .clear) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(reason.message)
                            if let last = health.lastSuccessfulContactAt {
                                RelativeTime(date: last, prefix: L("Last contact"))
                            } else {
                                Text(L("No contact since the app was opened."))
                            }
                            if showsOldIncidents { oldIncidents }
                        }
                        .foregroundStyle(TriageTheme.textSecondary)
                    }
                    if let verdict = watchdog.message {
                        line(watchdog.symbol, watchdog.isAlarming ? TriageTheme.accentText : TriageTheme.textSecondary) {
                            Text(verdict).foregroundStyle(TriageTheme.text)
                        }
                    }
                }
                .font(.subheadline)
                .accessibilityElement(children: .combine)
                Button(action: checkNow) {
                    BusyLabel(title: L("Check now"), symbol: "arrow.clockwise", isBusy: health.isChecking, tint: TriageTheme.accentText)
                }
                .buttonStyle(.triageRespond)
                .disabled(health.isChecking)
            }
        }
    }

    private var oldIncidents: some View {
        Text(L("The incidents below are the last known state.")).foregroundStyle(TriageTheme.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func line(_ symbol: String?, _ tint: Color, @ViewBuilder _ content: () -> some View) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol ?? "circle").foregroundStyle(tint).opacity(symbol == nil ? 0 : 1)
                .frame(width: 24).accessibilityHidden(true)
            content().fixedSize(horizontal: false, vertical: true) // a list row would rather cut text off
        }
    }
}

/// Settings: is the server up, is the Watchdog listening, and should this phone check by itself?
struct HealthSection: View {
    let session: TriageSession
    let health: APIHealthMonitor

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("API Health & Watchdog"))
            Card(padding: 0) {
                VStack(spacing: 0) {
                    row(L("Triage API"), symbol: "server.rack", status: api) {
                        if let last = health.lastSuccessfulContactAt { RelativeTime(date: last, prefix: L("Last contact")) }
                    }
                    Divider().overlay(TriageTheme.border).padding(.leading, 54)
                    row(L("External Watchdog"), symbol: "eye.fill", status: watchdog) { watchdogDetail }
                }
            }
            Button(action: refresh) {
                BusyLabel(title: L("Check now"), symbol: "arrow.clockwise", isBusy: isBusy, tint: TriageTheme.text)
            }
            .buttonStyle(.triageSecondary)
            .disabled(isBusy)
            background
        }
    }

    private var isBusy: Bool { health.isChecking || health.isRefreshingWatchdog }

    private func refresh() { Task { await health.checkEverything() } }

    private var background: some View {
        VStack(alignment: .leading, spacing: 8) {
            Card(padding: 0) {
                Toggle(isOn: Binding(get: { session.backgroundHealth.isEnabled }, set: session.setBackgroundHealthEnabled)) {
                    Text(L("Background API health check")).font(.subheadline).foregroundStyle(TriageTheme.text)
                }
                .tint(TriageTheme.positive)
                .padding(.horizontal, 16)
                .frame(minHeight: 52)
            }
            if session.backgroundHealth.isEnabled, session.backgroundHealth.isRefusedBySystem {
                Notice(message: L("iOS isn’t allowing background checks. Turn on Background App Refresh for Triage in iOS Settings."))
            }
            Text(L("iOS decides when a background check runs. It can be hours apart, and none run after you force-quit the app. For outages at night, rely on an external Watchdog that alerts you itself."))
                .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
        }
    }

    private typealias Status = (text: String, isGood: Bool?)

    private var api: Status {
        switch health.state {
        case .unknown: (L("Not checked yet"), nil)
        case .healthy: (L("Reachable"), true)
        case .deviceOffline: (L("This phone is offline"), nil)
        case .apiUnreachable: (L("Unreachable"), false)
        }
    }

    private var watchdog: Status {
        if health.watchdogConfig == nil { return (L("Not configured"), nil) }
        if health.isWatchdogSilent { return (L("Status unavailable"), nil) }
        return switch health.watchdogStatus?.status {
        case nil: (health.isRefreshingWatchdog ? L("Working…") : L("Not checked yet"), nil)
        case .healthy: (L("Healthy"), true)
        case .alerting: (L("Alerting"), false)
        case .waiting: (L("Waiting"), nil)
        case .unknown: (L("Unknown"), nil)
        }
    }

    @ViewBuilder
    private var watchdogDetail: some View {
        if let config = health.watchdogConfig {
            let instance = config.instanceID
            if let age = health.watchdogStatus?.secondsSinceHeartbeat, let checkedAt = health.watchdogCheckedAt {
                RelativeTime(
                    date: checkedAt.addingTimeInterval(-Double(age)),
                    prefix: instance.isEmpty ? L("Last heartbeat") : L("\(instance) · last heartbeat")
                )
            } else if health.watchdogStatus?.status == .waiting {
                Text(instance.isEmpty ? L("No heartbeat yet") : L("\(instance) · no heartbeat yet"))
            } else if !instance.isEmpty {
                Text(instance)
            }
        } else {
            Text(L("The server hasn’t published one."))
        }
    }

    private func row(_ title: String, symbol: String, status: Status, @ViewBuilder detail: () -> some View) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).foregroundStyle(TriageTheme.textSecondary).frame(width: 26).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(TriageTheme.text)
                detail().font(.footnote).foregroundStyle(TriageTheme.textSecondary)
            }
            Spacer(minLength: 8)
            Text(status.text).foregroundStyle(TriageTheme.textSecondary).multilineTextAlignment(.trailing)
            Image(systemName: status.isGood == true ? "checkmark.circle.fill" : status.isGood == false ? "xmark.circle.fill" : "circle.dotted")
                .foregroundStyle(status.isGood == true ? TriageTheme.positive : status.isGood == false ? TriageTheme.accentText : TriageTheme.textSecondary)
                .accessibilityHidden(true)
        }
        .font(.subheadline)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
    }
}

extension UnreachableReason {
    var message: String {
        switch self {
        case .timeout: L("The server didn’t answer in time.")
        case .cannotConnect: L("No connection to the server could be made.")
        case .serverError(let status): L("The server answered with an error (\(status)).")
        case .tlsError: L("A secure connection to the server couldn’t be made.")
        case .other: L("The server couldn’t be checked.")
        }
    }
}

extension WatchdogCheckResult {
    /// `nil` if there is no Watchdog to quote.
    var message: String? {
        switch self {
        case .notConfigured: nil
        case .checking: L("Asking the external Watchdog…")
        case .confirmedPrimaryDown(let age?) where age < 60:
            L("Confirmed by external Watchdog (last heartbeat less than a minute ago)")
        case .confirmedPrimaryDown(let age?): L("Confirmed by external Watchdog (no heartbeat for \(Self.duration(age)))")
        case .confirmedPrimaryDown(nil): L("Confirmed by external Watchdog")
        case .watchdogReportsHealthy: L("External Watchdog still sees Triage online — this phone may have a routing or VPN issue")
        case .watchdogUnreachable: L("External Watchdog is also unreachable — check this phone’s connection or VPN")
        case .inconclusive: L("External Watchdog couldn’t say whether Triage is running")
        }
    }

    var symbol: String {
        switch self {
        case .confirmedPrimaryDown: "checkmark.shield.fill"
        case .watchdogReportsHealthy: "arrow.triangle.branch"
        case .watchdogUnreachable: "network.slash"
        case .checking: "ellipsis.circle"
        case .notConfigured, .inconclusive: "questionmark.circle"
        }
    }

    var isAlarming: Bool { if case .confirmedPrimaryDown = self { true } else { false } }

    /// "5 min", "2 hr, 5 min". For a minute or more; seconds would be out of date before anyone has read them.
    static func duration(_ seconds: Int) -> String {
        Duration.seconds(seconds).formatted(
            .units(allowed: [.days, .hours, .minutes], width: .abbreviated, maximumUnitCount: 2, fractionalPart: .hide(rounded: .down))
                .locale(Localization.locale)
        )
    }
}
