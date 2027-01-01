import SwiftUI
import TriageKit

public struct SettingsView: View {
    private let session: TriageSession
    private let push: PushRegistration
    @ViewState private var devices: [DeviceRecord] = []
    @ViewState private var devicesError: String?
    @ViewState private var testResult: String?
    @ViewState private var isTesting = false
    @ViewState private var confirmsSignOut = false
    @ViewState private var showsEditProfile = false
    @ViewState private var showsReauthentication = false
    @ViewState private var signOutError: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    public init(session: TriageSession, push: PushRegistration) {
        self.session = session
        self.push = push
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 28) {
                    profileSection
                    paging
                    connection
                    if let health = session.connected?.health { HealthSection(session: session, health: health) }
                    otherDevices
                    signOut
                }
                .padding(TriageTheme.gutter)
            }
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Settings"))
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } } }
            .sheet(isPresented: $showsEditProfile) { EditProfileView(session: session) }
            .sheet(isPresented: $showsReauthentication) { ReauthenticationView(session: session) }
            .task {
                await session.refreshPaging()
                await loadDevices()
            }
            // On its own, because the requests above take long when the server is down.
            .task(id: session.connected?.health.watchdogConfig) { await session.connected?.health.refreshWatchdogStatus() }
        }
        .tint(TriageTheme.accentText)
    }

    private var profileSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Profile"))
            Card {
                HStack(spacing: 14) {
                    UserAvatarView(profile: session.myProfile, fallbackName: profileName, size: 56)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(profileName)
                            .font(.headline)
                            .foregroundStyle(TriageTheme.text)
                            .lineLimit(2)
                            .accessibilityAddTraits(.isHeader)
                        if let actor = session.principal?.actor, !actor.isEmpty, actor != profileName {
                            Text(actor)
                                .font(.footnote)
                                .foregroundStyle(TriageTheme.textSecondary)
                                .lineLimit(1)
                        }
                        if let role = session.principal?.role {
                            Badge(text: role.label, symbol: role.symbol)
                        }
                    }
                    Spacer(minLength: 0)
                }
            }
            Button(L("Edit Profile")) { showsEditProfile = true }
                .buttonStyle(.triageSecondary)
                .disabled(session.connected == nil)
        }
    }

    private var profileName: String {
        if let profile = session.myProfile {
            let shown = profile.shownName
            if !shown.isEmpty { return shown }
        }
        let actor = session.principal?.actor.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return actor.isEmpty ? "—" : actor
    }

    private var paging: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Paging this phone"))
            Card(padding: 0) { PushStatusRows(push: push) }
            ContactPicker(session: session, push: push)
            Card {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle(
                        L("Camera snapshots in notifications"),
                        isOn: Binding(
                            get: { session.pushSnapshotsEnabled },
                            set: { session.setPushSnapshotsEnabled($0) }
                        )
                    )
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(TriageTheme.text)
                    Text(L("Off by default. When enabled, this phone fetches Frigate snapshots directly from your Triage server over your local network or VPN. Images never travel through Apple’s servers."))
                        .font(.footnote)
                        .foregroundStyle(TriageTheme.textSecondary)
                }
            }
            LeftoverNotices(push: push)
            if case .failed(let message) = push.state { Notice(message: message) }
            if !push.permissions.isDetermined {
                Button(L("Allow Notifications")) { Task { await session.requestNotifications() } }
                    .buttonStyle(.triagePrimary)
            } else if !push.permissions.isAllowed || push.permissions.criticalAlerts == .disabled {
                #if os(iOS)
                Button(L("Open iOS Settings")) {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                }
                .buttonStyle(.triageSecondary)
                #endif
            }
            HStack(spacing: 10) {
                Button(L("Test Push")) { test(critical: false) }
                    .disabled(!push.isReady)
                if push.permissions.criticalAlerts != .notSupported {
                    Button(L("Test Critical")) { test(critical: true) }
                        .disabled(!push.canTestCriticalAlerts)
                }
            }
            .buttonStyle(.triageSecondary)
            .disabled(isTesting)
            if let testResult { Notice(message: testResult, symbol: "paperplane.fill", tint: TriageTheme.slate) }
        }
    }

    private var connection: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Connection"))
            Card {
                VStack(alignment: .leading, spacing: 12) {
                    fact(L("Server"), session.server?.baseURL.absoluteString ?? "—")
                    HStack(alignment: .bottom, spacing: 10) {
                        UserAvatarView(profile: session.myProfile, fallbackName: profileName, size: 22)
                        fact(L("Signed in as"), session.principal?.actor ?? "—")
                        Spacer()
                        if let role = session.principal?.role { Badge(text: role.label, symbol: role.symbol) }
                    }
                    if let me = session.principal, !me.has(.incidentsWrite) {
                        Notice(message: L("This account can view incidents but not respond to them."))
                    }
                    if let days = session.sessionExpiryWarningDays {
                        VStack(alignment: .leading, spacing: 10) {
                            Notice(
                                message: sessionExpiryMessage(days: days),
                                symbol: "clock.badge.exclamationmark"
                            )
                            Button(L("Sign In Again")) { showsReauthentication = true }
                                .buttonStyle(.triageSecondary)
                                .disabled(session.connected == nil)
                        }
                    }
                }
            }
        }
    }

    private func sessionExpiryMessage(days: Int) -> String {
        switch days {
        case ...0: L("Your session expires today. Sign in again to stay connected.")
        case 1: L("Your session expires tomorrow. Sign in again to stay connected.")
        default: L("Your session expires in \(days) days. Sign in again to stay connected.")
        }
    }

    @ViewBuilder
    private var otherDevices: some View {
        if !devices.isEmpty || devicesError != nil {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(L("Registered devices"))
                if let devicesError { Notice(message: devicesError) }
                if !devices.isEmpty {
                    Card(padding: 0) {
                        VStack(spacing: 0) {
                            ForEach(devices) { device in
                                deviceRow(device)
                                if device.id != devices.last?.id { Divider().overlay(TriageTheme.border).padding(.leading, 16) }
                            }
                        }
                    }
                }
            }
        }
    }

    private func deviceRow(_ device: DeviceRecord) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(device.id == push.deviceID ? L("\(device.name) (this phone)") : device.name)
                    .font(.subheadline.weight(.semibold)).foregroundStyle(TriageTheme.text)
                RelativeTime(date: device.lastSeenAt, prefix: L("Rings for \(device.contactID) · seen"))
                    .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
            }
            Spacer()
            if device.id != push.deviceID {
                Button(role: .destructive) { remove(device) } label: {
                    Image(systemName: "trash").frame(width: 44, height: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(TriageTheme.textSecondary)
                .accessibilityLabel(L("Remove \(device.name)"))
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(minHeight: 60)
    }

    private var signOut: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let signOutError {
                Notice(message: L("Couldn’t remove this phone from the server, so it may still be paged. \(signOutError)"))
                signOutButton(L("Sign Out Anyway")) { performSignOut(force: true) }
            } else {
                signOutButton(L("Sign Out")) { confirmsSignOut = true }
            }
        }
        .alert(L("Sign out of Triage?"), isPresented: $confirmsSignOut) {
            Button(L("Sign Out"), role: .destructive) { performSignOut(force: false) }
            Button(L("Cancel"), role: .cancel) {}
        } message: {
            Text(L("This phone will stop ringing for incidents."))
        }
    }

    private func signOutButton(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(role: .destructive, action: action) {
            BusyLabel(title: title, symbol: "rectangle.portrait.and.arrow.right", isBusy: session.isSigningOut, tint: TriageTheme.text)
        }
        .buttonStyle(.triageSecondary)
        .disabled(session.isSigningOut)
    }

    private func fact(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.footnote).foregroundStyle(TriageTheme.textSecondary)
            Text(value).font(.subheadline).foregroundStyle(TriageTheme.text).textSelection(.enabled)
        }
    }

    private func test(critical: Bool) {
        isTesting = true
        testResult = nil
        Task {
            testResult = await push.sendTest(critical: critical)
            isTesting = false
        }
    }

    private func loadDevices() async {
        do {
            devices = try await session.api?.fetchDevices() ?? []
            devicesError = nil
        } catch is CancellationError {
        } catch TriageAPIError.server(403, _, _) {
            devices = [] // The account may not manage devices, or an older server wants more for listing them.
        } catch {
            devicesError = error.localizedDescription
        }
    }

    private func remove(_ device: DeviceRecord) {
        Task {
            do {
                try await session.api?.unregisterDevice(id: device.id)
                await loadDevices()
            } catch { devicesError = error.localizedDescription }
        }
    }

    private func performSignOut(force: Bool) {
        guard !session.isSigningOut else { return }
        Task {
            do {
                try await session.signOut(force: force)
                dismiss()
            } catch { signOutError = error.localizedDescription }
        }
    }
}

/// Signs in again to the same server after the session was rejected, keeping the incident list visible.
struct ReauthenticationView: View {
    let session: TriageSession
    @ViewState private var isBusy = false
    @ViewState private var auth: OidcPublicConfig?
    @ViewState private var isChecking = true
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                if isChecking {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                } else if let server = session.server {
                    SignInForm(session: session, server: server, auth: auth, isBusy: $isBusy) { dismiss() }
                        .padding(TriageTheme.gutter)
                }
            }
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Sign In Again"))
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } } }
            .task {
                if let server = session.server { auth = try? await session.probe(server) }
                isChecking = false
            }
        }
        .interactiveDismissDisabled(isBusy)
        .tint(TriageTheme.accentText)
    }
}

extension PrincipalRole {
    var label: String {
        switch self {
        case .admin: L("Admin")
        case .responder: L("Responder")
        }
    }

    var symbol: String {
        switch self {
        case .admin: "key.fill"
        case .responder: "person.fill"
        }
    }
}
