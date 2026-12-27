import SwiftUI
import TriageKit

/// Three short steps: find the server, sign in, make sure this phone can ring.
public struct OnboardingView: View {
    private let session: TriageSession
    @ViewState private var address = ""
    @ViewState private var server: ServerConfiguration?
    @ViewState private var auth: OidcPublicConfig?
    @ViewState private var isBusy = false
    @ViewState private var error: String?
    @FocusState private var isFieldFocused: Bool

    public init(session: TriageSession) { self.session = session }

    private enum Step: Int { case server, signIn, notifications }

    private var step: Step {
        if session.connected != nil { return .notifications }
        return auth == nil ? .server : .signIn
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                header
                switch step {
                case .server: serverStep
                case .signIn: signInStep
                case .notifications:
                    if let push = session.connected?.push { NotificationSetupStep(session: session, push: push) }
                }
            }
            .padding(24)
            .frame(maxWidth: 520, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .background(TriageTheme.background)
        .animation(.snappy, value: step)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                TriageMark(size: 52)
                Spacer()
                Text(L("Step \(step.rawValue + 1) of 3"))
                    .font(.subheadline)
                    .foregroundStyle(TriageTheme.textSecondary)
            }
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(.largeTitle.bold()).foregroundStyle(TriageTheme.text)
                    .accessibilityAddTraits(.isHeader)
                Text(subtitle).font(.body).foregroundStyle(TriageTheme.textSecondary)
            }
        }
        .padding(.top, 12)
    }

    private var title: String {
        switch step {
        case .server: L("Connect to Triage")
        case .signIn: L("Sign in")
        case .notifications: L("Make it ring")
        }
    }

    private var subtitle: String {
        switch step {
        case .server: L("Enter the address of your own Triage server. This app contacts only that server and the services set up on it.")
        case .signIn: server?.baseURL.absoluteString ?? ""
        case .notifications: L("Triage pages you when something needs a response. Check that it can reach you.")
        }
    }

    // MARK: Server

    private var serverStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            LabeledInput(label: L("Server address")) {
                TextField("https://triage.example.com", text: $address)
                    .machineTextInput(isURL: true)
                    .focused($isFieldFocused)
                    .submitLabel(.continue)
                    .onSubmit(connect)
            }
            if let error { Notice(message: error) }
            Button(action: connect) { BusyLabel(title: L("Continue"), symbol: "arrow.right", isBusy: isBusy) }
                .buttonStyle(.triagePrimary)
                .disabled(isBusy || address.isEmpty)
        }
        .onAppear { if let known = session.server { address = known.baseURL.absoluteString } }
    }

    private func connect() {
        run {
            let candidate = try ServerConfiguration(userInput: address)
            let config = try await session.probe(candidate)
            server = candidate
            auth = config
        }
    }

    // MARK: Sign in

    @ViewBuilder
    private var signInStep: some View {
        if let server, let auth {
            VStack(alignment: .leading, spacing: 16) {
                // A token belongs to one server. The new identity drops it when the server changes.
                SignInForm(session: session, server: server, auth: auth, isBusy: $isBusy).id(server)
                Button(L("Change Server")) {
                    self.auth = nil
                    self.server = nil
                    error = nil
                }
                .disabled(isBusy)
                .font(.subheadline.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        error = nil
        isFieldFocused = false
        Task {
            defer { isBusy = false }
            do { try await work() } catch is CancellationError {} catch { self.error = error.localizedDescription }
        }
    }
}

struct LabeledInput<Field: View>: View {
    let label: String
    @ViewBuilder let field: Field

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(label).font(.subheadline.weight(.medium)).foregroundStyle(TriageTheme.text)
            field
                .textFieldStyle(.plain)
                .font(.body)
                .padding(.horizontal, 14)
                .frame(minHeight: 52)
                .background(TriageTheme.surface, in: .rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: TriageTheme.controlRadius, style: .continuous)
                        .strokeBorder(TriageTheme.border, lineWidth: 1)
                )
                .accessibilityLabel(label)
        }
    }
}

private struct NotificationSetupStep: View {
    let session: TriageSession
    let push: PushRegistration
    @ViewState private var isBusy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Card(padding: 0) { PushStatusRows(push: push) }
            ContactPicker(session: session, push: push)
            if case .failed(let message) = push.state { Notice(message: message) }

            if !push.permissions.isDetermined {
                Button {
                    isBusy = true
                    Task {
                        await session.requestNotifications()
                        isBusy = false
                    }
                } label: { BusyLabel(title: L("Allow Notifications"), symbol: "bell.fill", isBusy: isBusy) }
                    .buttonStyle(.triagePrimary)
                    .disabled(isBusy)
                Button(L("Skip for Now")) { session.completeSetup() }
                    .font(.subheadline.weight(.medium))
                    .frame(maxWidth: .infinity, minHeight: 44)
            } else {
                Button { session.completeSetup() } label: {
                    BusyLabel(title: L("Go to Incidents"), symbol: "arrow.right", isBusy: false)
                }
                .buttonStyle(.triagePrimary)
                if !push.isReady {
                    Text(L("This phone can’t be paged yet. You can finish this later in Settings."))
                        .font(.footnote).foregroundStyle(TriageTheme.textSecondary)
                }
            }
        }
    }
}

/// Which responder this phone rings for. Offers only what the server has confirmed.
struct ContactPicker: View {
    let session: TriageSession
    let push: PushRegistration
    @ViewState private var isChecking = false

    var body: some View {
        if push.contactCheck == .notChecked {
            ProgressView().frame(maxWidth: .infinity, minHeight: 52)
        } else if !push.contacts.isEmpty {
            Card(padding: 0) {
                HStack(spacing: 8) {
                    Text(L("This phone rings for")).foregroundStyle(TriageTheme.text).accessibilityHidden(true)
                    Spacer(minLength: 0)
                    Picker(selection: Binding(
                        get: { push.contactID ?? "" },
                        set: { id in if !id.isEmpty { Task { await push.selectContact(id) } } }
                    )) {
                        // Shows the stored choice as missing if the server no longer knows it.
                        if !push.contacts.contains(where: { $0.id == push.contactID }) { Text(L("Choose…")).tag(push.contactID ?? "") }
                        ForEach(push.contacts) { contact in
                            Text(contact.pushEnabled ? contact.name : L("\(contact.name) (push is off)"))
                                .tag(contact.id)
                                .selectionDisabled(!contact.pushEnabled)
                        }
                    } label: {
                        Text(L("This phone rings for"))
                    }
                    .pickerStyle(.menu)
                    .labelsHidden()
                    .disabled(push.contactCheck != .loaded)
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 52)
            }
        }
        if let problem = push.contactProblem { Notice(message: problem, symbol: "bell.slash.fill") }
        if case .unavailable = push.contactCheck {
            Button {
                isChecking = true
                Task {
                    await session.refreshPaging()
                    isChecking = false
                }
            } label: { BusyLabel(title: L("Check Again"), symbol: "arrow.clockwise", isBusy: isChecking, tint: TriageTheme.text) }
                .buttonStyle(.triageSecondary)
                .disabled(isChecking)
        }
    }
}

/// Registrations of earlier accounts that may still ring this phone.
struct LeftoverNotices: View {
    let push: PushRegistration

    var body: some View {
        ForEach(push.leftovers) { leftover in
            VStack(alignment: .leading, spacing: 6) {
                Notice(message: leftover.explanation, symbol: "bell.badge.fill")
                Button(L("It’s Been Removed")) { push.dismiss(leftover) }
                    .font(.subheadline.weight(.medium))
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
    }
}

extension LeftoverRegistration {
    var explanation: String {
        L("This phone may still ring for \(owner.account) on \(owner.server). Sign in there again, or ask its operator to remove this phone.")
    }
}

/// Delivery readiness, one line per thing that can silently stop a page.
struct PushStatusRows: View {
    let push: PushRegistration

    private struct Row: Identifiable {
        let id: String
        let symbol: String
        let detail: String
        let isGood: Bool?
    }

    private var contact: Row {
        let (detail, isGood): (String, Bool?) = switch push.contactCheck {
        case .notChecked: (L("Working…"), nil)
        case .unavailable: (L("Not confirmed"), false)
        case .loaded:
            if push.contactProblem != nil { (L("Can’t be paged"), false) }
            else if let contact = push.contacts.first(where: { $0.id == push.contactID }) { (contact.name, true) }
            else { (L("Not chosen"), nil) }
        }
        return Row(id: L("Contact"), symbol: "person.fill", detail: detail, isGood: isGood)
    }

    private var rows: [Row] {
        let permissions = push.permissions
        let notifications = Row(
            id: L("Notifications"), symbol: "bell.fill",
            detail: permissions.isAllowed ? L("Allowed") : permissions.isDetermined ? L("Off in iOS Settings") : L("Not set up"),
            isGood: permissions.isAllowed ? true : permissions.isDetermined ? false : nil
        )
        let timeSensitive = Row(
            id: L("Time Sensitive"), symbol: "clock.badge.exclamationmark.fill",
            detail: Self.describe(permissions.timeSensitive), isGood: Self.isGood(permissions.timeSensitive)
        )
        let critical = Row(
            id: L("Critical Alerts"), symbol: "bell.and.waves.left.and.right.fill",
            detail: permissions.criticalAlerts == .notSupported ? L("Not in this build") : Self.describe(permissions.criticalAlerts),
            isGood: Self.isGood(permissions.criticalAlerts)
        )
        let (detail, isGood): (String, Bool?) = switch push.state {
        case .registered: (L("Yes"), true)
        case .registering: (L("Working…"), nil)
        case .failed: (L("Failed"), false)
        case .idle: (L("Not yet"), nil)
        }
        let registration = Row(id: L("Registered with server"), symbol: "iphone.radiowaves.left.and.right", detail: detail, isGood: isGood)
        return [notifications, timeSensitive, critical, contact, registration]
    }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(rows) { row in
                HStack(spacing: 12) {
                    Image(systemName: row.symbol).foregroundStyle(TriageTheme.textSecondary).frame(width: 26)
                    Text(row.id).foregroundStyle(TriageTheme.text)
                    Spacer(minLength: 8)
                    Text(row.detail).foregroundStyle(TriageTheme.textSecondary).multilineTextAlignment(.trailing)
                    Image(systemName: row.isGood == true ? "checkmark.circle.fill" : row.isGood == false ? "xmark.circle.fill" : "circle.dotted")
                        .foregroundStyle(row.isGood == true ? TriageTheme.positive : row.isGood == false ? TriageTheme.accentText : TriageTheme.textSecondary)
                        .accessibilityHidden(true)
                }
                .font(.subheadline)
                .padding(.horizontal, 16)
                .frame(minHeight: 50)
                .accessibilityElement(children: .combine)
                if row.id != rows.last?.id { Divider().overlay(TriageTheme.border).padding(.leading, 54) }
            }
        }
    }

    private static func describe(_ setting: PushPermissions.Setting) -> String {
        switch setting {
        case .enabled: L("Allowed")
        case .disabled: L("Off in iOS Settings")
        case .notSupported: L("Not set up")
        }
    }

    private static func isGood(_ setting: PushPermissions.Setting) -> Bool? {
        switch setting {
        case .enabled: true
        case .disabled: false
        case .notSupported: nil
        }
    }
}
