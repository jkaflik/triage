import AuthenticationServices
import SwiftUI
import TriageKit

/// Single sign-on where the server offers it, with the API token folded away beneath it. A server without
/// single sign-on gets the token field right away.
struct SignInForm: View {
    let session: TriageSession
    let server: ServerConfiguration
    let auth: OidcPublicConfig?
    @Binding var isBusy: Bool
    var onSignedIn: () -> Void = {}

    @ViewState private var token = ""
    @ViewState private var showsToken = false
    /// Only whether the alert is up. The question itself stays open until a button answers it, because SwiftUI
    /// takes the alert down before the answer has been acted on.
    @ViewState private var asksToSwitch = false
    @ViewState private var error: String?
    @FocusState private var isTokenFocused: Bool
    @Environment(\.webAuthenticationSession) private var webAuthentication

    private var offersSingleSignOn: Bool { auth?.isUsable == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let error { Notice(message: error) }
            if offersSingleSignOn {
                Button(action: signInWithBrowser) {
                    BusyLabel(title: L("Continue with SSO"), symbol: "person.badge.key.fill", isBusy: isBusy && !showsToken)
                }
                .buttonStyle(.triagePrimary)
                .disabled(isBusy)
                DisclosureGroup(L("Use an API token instead"), isExpanded: $showsToken) {
                    tokenFields.padding(.top, 12)
                }
                .font(.subheadline.weight(.medium))
                .padding(.vertical, 8)
            } else {
                tokenFields
            }
        }
        .animation(.snappy, value: showsToken)
        .onChange(of: session.pendingSwitch?.id, initial: true) { asksToSwitch = session.pendingSwitch != nil }
        .alert(
            L("Switch accounts anyway?"),
            isPresented: $asksToSwitch,
            presenting: session.pendingSwitch
        ) { pending in
            Button(L("Switch Anyway"), role: .destructive) {
                run { try await session.confirm(pending) }
            }
            Button(L("Cancel"), role: .cancel) { session.cancelSwitch() }
        } message: { pending in
            Text(L("\(pending.previous.server) couldn’t be told to stop paging this phone for \(pending.previous.account). If you switch, this phone may keep ringing for that account."))
        }
    }

    private var tokenFields: some View {
        VStack(alignment: .leading, spacing: 16) {
            LabeledInput(label: L("API token")) {
                SecureField(L("Paste your token"), text: $token)
                    .machineTextInput()
                    .focused($isTokenFocused)
                    .submitLabel(.go)
                    .onSubmit(signInWithToken)
            }
            if offersSingleSignOn {
                tokenButton.buttonStyle(.triageSecondary)
            } else {
                tokenButton.buttonStyle(.triagePrimary)
            }
        }
    }

    private var tokenButton: some View {
        Button(action: signInWithToken) {
            BusyLabel(
                title: L("Sign In with Token"), symbol: "key.fill", isBusy: isBusy && (showsToken || !offersSingleSignOn),
                tint: offersSingleSignOn ? TriageTheme.text : .white
            )
        }
        .disabled(isBusy || token.isEmpty)
    }

    private func signInWithToken() {
        run {
            do {
                try await session.signIn(server: server, apiToken: token)
            } catch TriageAPIError.unauthenticated {
                error = L("The server didn’t accept this token.")
                return false
            }
            return true
        }
    }

    private func signInWithBrowser() {
        guard let auth else { return }
        run {
            do {
                try await session.signIn(server: server, oidc: auth) { url, scheme in
                    try await webAuthentication.authenticate(using: url, callbackURLScheme: scheme)
                }
            } catch TriageAPIError.unauthenticated {
                error = L("You signed in, but this Triage server didn’t accept the session. Ask its operator to check the OIDC settings.")
                return false
            }
            return true
        }
    }

    /// - Parameter work: Returns whether the user is signed in now.
    private func run(_ work: @escaping @MainActor () async throws -> Bool) {
        guard !isBusy else { return }
        isBusy = true
        error = nil
        isTokenFocused = false
        Task {
            defer { isBusy = false }
            do {
                guard try await work() else { return }
                token = ""
                onSignedIn()
            } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
                // Closing the sheet is a choice, not an error.
            } catch AccountSwitchError.needsConfirmation {
                // The alert asks.
            } catch is CancellationError {
            } catch { self.error = error.localizedDescription }
        }
    }
}
