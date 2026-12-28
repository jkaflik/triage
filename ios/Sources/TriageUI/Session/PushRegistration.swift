import Foundation
import Observation
import TriageKit
#if canImport(UserNotifications)
import UserNotifications
#endif
#if os(iOS)
import UIKit
#endif

public struct PushPermissions: Hashable, Sendable {
    public enum Setting: Hashable, Sendable { case notSupported, disabled, enabled }

    public var isDetermined: Bool
    public var isAllowed: Bool
    public var timeSensitive: Setting
    public var criticalAlerts: Setting

    public init(isDetermined: Bool, isAllowed: Bool, timeSensitive: Setting, criticalAlerts: Setting) {
        self.isDetermined = isDetermined
        self.isAllowed = isAllowed
        self.timeSensitive = timeSensitive
        self.criticalAlerts = criticalAlerts
    }

    public static let unknown = PushPermissions(isDetermined: false, isAllowed: false, timeSensitive: .notSupported, criticalAlerts: .notSupported)
}

/// Access to system notification settings, replaceable in tests.
public struct PushSystem: Sendable {
    /// This build carries Apple's Critical Alerts entitlement. Without it iOS ignores the request, so the
    /// app must neither ask for it nor promise it.
    public var supportsCriticalAlerts: Bool
    public var permissions: @Sendable () async -> PushPermissions
    /// Shows the system prompt if needed.
    public var requestAuthorization: @Sendable () async -> Void
    /// Asks the system for an APNs token, delivered later through the app delegate.
    public var requestDeviceToken: @MainActor @Sendable () -> Void
    /// Removes delivered notifications and stops new ones from reaching this phone until it registers again.
    public var stopNotifications: @MainActor @Sendable () -> Void

    public init(
        supportsCriticalAlerts: Bool = false,
        permissions: @escaping @Sendable () async -> PushPermissions,
        requestAuthorization: @escaping @Sendable () async -> Void,
        requestDeviceToken: @escaping @MainActor @Sendable () -> Void,
        stopNotifications: @escaping @MainActor @Sendable () -> Void = {}
    ) {
        self.supportsCriticalAlerts = supportsCriticalAlerts
        self.permissions = permissions
        self.requestAuthorization = requestAuthorization
        self.requestDeviceToken = requestDeviceToken
        self.stopNotifications = stopNotifications
    }

    #if os(iOS)
    public static func live(supportsCriticalAlerts: Bool = false) -> PushSystem {
        PushSystem(
            supportsCriticalAlerts: supportsCriticalAlerts,
            permissions: {
                let settings = await UNUserNotificationCenter.current().notificationSettings()
                func map(_ setting: UNNotificationSetting) -> PushPermissions.Setting {
                    switch setting {
                    case .enabled: .enabled
                    case .disabled: .disabled
                    default: .notSupported
                    }
                }
                return PushPermissions(
                    isDetermined: settings.authorizationStatus != .notDetermined,
                    isAllowed: [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus),
                    timeSensitive: map(settings.timeSensitiveSetting),
                    criticalAlerts: supportsCriticalAlerts ? map(settings.criticalAlertSetting) : .notSupported
                )
            },
            requestAuthorization: {
                var options: UNAuthorizationOptions = [.alert, .sound, .badge]
                if supportsCriticalAlerts { options.insert(.criticalAlert) }
                _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: options)
            },
            requestDeviceToken: { UIApplication.shared.registerForRemoteNotifications() },
            stopNotifications: {
                UIApplication.shared.unregisterForRemoteNotifications()
                UNUserNotificationCenter.current().removeAllDeliveredNotifications()
                UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
            }
        )
    }
    #else
    public static func live(supportsCriticalAlerts: Bool = false) -> PushSystem {
        PushSystem(permissions: { .unknown }, requestAuthorization: {}, requestDeviceToken: {})
    }
    #endif
}

/// What is known about the contacts this phone may ring for.
public enum ContactCheck: Hashable, Sendable {
    case notChecked
    /// The server has said which contacts exist, possibly none.
    case loaded
    case unavailable(Reason)

    public enum Reason: Hashable, Sendable {
        case requestFailed
        /// The account may not list contacts, and the server named none of its own.
        case noneForAccount
    }
}

/// Keeps this phone registered with the server so it can be paged.
@MainActor @Observable
public final class PushRegistration {
    public enum State: Hashable, Sendable {
        case idle
        case registering
        case registered(Date)
        case failed(String)
    }

    private enum Phase { case open, closing, closed }

    public private(set) var permissions: PushPermissions = .unknown
    public private(set) var state: State = .idle
    /// Contacts to choose from, as of the last successful check.
    public private(set) var contacts: [Contact] = []
    public private(set) var contactCheck: ContactCheck = .notChecked
    /// The responder this phone rings for. Without it the server has nobody to page here.
    public private(set) var contactID: String?
    /// Registrations of earlier accounts that may still ring this phone.
    public private(set) var leftovers: [LeftoverRegistration]

    public let deviceID: String
    public let environment: APNsEnvironment
    private let deviceName: String
    private let api: TriageAPIClient
    private let system: PushSystem
    private let device: DeviceState
    /// The one registration in progress. Changes made meanwhile are sent right after it.
    @ObservationIgnored private var registering: Task<Void, Never>?
    @ObservationIgnored private var hasChanges = false
    /// Refreshes may overlap. They are numbered when they start, and none may undo a later one.
    @ObservationIgnored private var refreshes = 0
    @ObservationIgnored private var appliedRefresh = 0
    /// Anything but `open` means that nothing may register this phone again through this object.
    @ObservationIgnored private var phase = Phase.open
    @ObservationIgnored private var leaving: Task<Void, any Error>?

    init(
        api: TriageAPIClient, system: PushSystem, device: DeviceState,
        environment: APNsEnvironment, deviceName: String? = nil
    ) {
        self.api = api
        self.system = system
        self.device = device
        self.environment = environment
        deviceID = device.deviceID
        contactID = device.contactID
        leftovers = device.leftovers
        #if os(iOS)
        self.deviceName = deviceName ?? UIDevice.current.name
        #else
        self.deviceName = deviceName ?? "Mac"
        #endif
    }

    /// Ends this object's life when its session is replaced. It stops talking to the server and no late answer
    /// changes anything, but what the phone remembers stays for the next session of the same account.
    func invalidate() {
        phase = .closed
        registering?.cancel()
    }

    private var contact: Contact? { contacts.first { $0.id == contactID } }

    /// True once a page for the chosen contact can actually ring this phone: the server has confirmed the
    /// contact, that push is on for it, and the registration.
    public var isReady: Bool {
        guard case .registered = state, contactCheck == .loaded else { return false }
        return permissions.isAllowed && contact?.pushEnabled == true
    }

    public var canTestCriticalAlerts: Bool {
        isReady && system.supportsCriticalAlerts && permissions.criticalAlerts == .enabled
    }

    /// The last check or registration failed for a reason that may go away by itself.
    var isWorthRetrying: Bool {
        if case .failed = state { return true }
        return contactCheck == .unavailable(.requestFailed)
    }

    /// Why pages may never arrive, as far as contacts are concerned. `nil` if all is well, not checked yet, or
    /// only a choice is missing.
    public var contactProblem: String? {
        switch contactCheck {
        case .notChecked: return nil
        case .unavailable(.requestFailed):
            return L("Couldn’t check who this phone rings for, so it may not be paged.")
        case .unavailable(.noneForAccount):
            return L("No contact on this server belongs to your account, so this phone can’t be paged. Ask the server’s operator to add one.")
        case .loaded:
            if contacts.isEmpty { return L("This server has no responders yet, so nobody can be paged.") }
            guard contactID != nil else { return nil }
            guard let contact else {
                return L("The chosen contact isn’t a responder on this server anymore. Choose another one.")
            }
            return contact.pushEnabled ? nil : L("Push is turned off for \(contact.name) on the server, so this phone won’t ring.")
        }
    }

    /// Checks permissions and contacts, and asks for a token. ``TriageSession/refreshPaging()`` calls this with
    /// a fresh answer from the server, or `nil` if there was none.
    ///
    /// - Parameter number: From ``beginRefresh()``, taken before asking the server.
    func refresh(principal: Principal?, number: Int? = nil) async {
        let number = number ?? beginRefresh()
        let permissions = await system.permissions()
        let (check, loaded) = await loadContacts(principal)
        // A cancelled request says nothing about the server.
        guard phase == .open, !Task.isCancelled, number > appliedRefresh else { return }
        appliedRefresh = number
        self.permissions = permissions
        // Never let a transient fetch failure supersede an authoritative denial.
        if check != .unavailable(.requestFailed) || isContactUsable {
            contactCheck = check
        }
        if let loaded { contacts = loaded }
        if check == .loaded, contactID == nil, let principal, let own = ownContact(principal) { choose(own.id) }
        if permissions.isAllowed { system.requestDeviceToken() }
        await register()
        await removeLeftovers()
    }

    func beginRefresh() -> Int {
        refreshes += 1
        return refreshes
    }

    private func loadContacts(_ principal: Principal?) async -> (ContactCheck, [Contact]?) {
        guard let principal else { return (.unavailable(.requestFailed), nil) }
        // Neighbors and the like are paged by SMS. They matter here only if one of them is signed in.
        if let own = principal.eligibleContacts {
            if principal.role == .admin { return (.loaded, own.filter { !$0.isExternal }) }
            // "None" is an answer. The contacts of other people are no substitute.
            return own.isEmpty ? (.unavailable(.noneForAccount), []) : (.loaded, own)
        }
        // An older server, which leaves the choice to those who may read all contacts.
        guard principal.has(.configRead) else { return (.unavailable(.noneForAccount), []) }
        guard let all = try? await api.fetchContacts() else { return (.unavailable(.requestFailed), nil) }
        return (.loaded, all.filter { !$0.isExternal })
    }

    /// The contact that is certainly this person: the one named like the account, or a responder's only one.
    private func ownContact(_ principal: Principal) -> Contact? {
        let reachable = contacts.filter(\.pushEnabled)
        if let match = reachable.first(where: { $0.id == principal.actor }) { return match }
        return principal.role == .responder && principal.eligibleContacts != nil && contacts.count == 1 ? reachable.first : nil
    }

    func requestPermission() async { await system.requestAuthorization() }

    /// Accepts only contacts the server has confirmed and would push to.
    @discardableResult
    public func selectContact(_ id: String) async -> Bool {
        guard phase == .open, contactCheck == .loaded, contacts.contains(where: { $0.id == id && $0.pushEnabled }) else {
            return false
        }
        choose(id)
        await register()
        return true
    }

    private func choose(_ id: String) {
        if id != contactID { state = .idle } // the server has confirmed the previous contact, not this one
        contactID = id
        device.contactID = id
    }

    func didFail(_ error: any Error) {
        guard phase == .open else { return }
        state = .failed(L("Apple’s push service didn’t issue a token. \(error.localizedDescription)"))
    }

    /// Sends the current contact and tokens. Requests never overlap, so the server ends up with the latest.
    ///
    /// Before the contacts have been checked this renews the registration of the contact chosen earlier, so a
    /// new token gets through even if the check fails. It never registers a contact known to be unusable.
    public func register() async {
        guard phase == .open, contactID != nil, device.apnsToken != nil else { return }
        guard isContactUsable else {
            state = .idle
            return
        }
        hasChanges = true
        if let registering { return await registering.value }
        let task = Task {
            while hasChanges, phase == .open, isContactUsable {
                hasChanges = false
                await sendRegistration()
            }
            registering = nil
        }
        registering = task
        await task.value
    }

    /// False only if the server has said so.
    private var isContactUsable: Bool {
        switch contactCheck {
        case .loaded: contact?.pushEnabled == true
        case .unavailable(.noneForAccount): false
        case .notChecked, .unavailable(.requestFailed): true
        }
    }

    private func sendRegistration() async {
        guard let contactID, let apnsToken = device.apnsToken else { return }
        if case .registered = state {} else { state = .registering }
        let known = device.pushToStartToken
        let update = known == device.confirmedPushToStartToken ? nil : known
        let result: State
        do {
            let record = try await api.registerDevice(DeviceRegistration(
                id: deviceID, contactID: contactID, name: deviceName, apnsToken: apnsToken, environment: environment,
                criticalAlertsEnabled: system.supportsCriticalAlerts && permissions.criticalAlerts == .enabled,
                liveActivitiesEnabled: device.liveActivitiesEnabled, pushToStartToken: update
            ))
            let isOurs = record.id == deviceID && record.contactID == contactID
            result = isOurs ? .registered(Date())
                : .failed(L("The server’s confirmation doesn’t match this phone, so it may not be paged."))
            if phase == .open, isOurs {
                device.confirmRegistration(of: apnsToken)
                if update != nil {
                    device.confirmedPushToStartToken = update
                } else if known != nil, record.pushToStartToken.isEmpty {
                    // The server has lost the token, for example with a deleted device. Send it once more.
                    device.confirmedPushToStartToken = nil
                    hasChanges = true
                }
            }
        } catch is CancellationError {
            result = .idle
        } catch {
            result = .failed(error.localizedDescription)
        }
        // An answer about a contact that is no longer the chosen one says nothing. The next round will.
        if phase != .closed, contactID == self.contactID { state = isContactUsable ? result : .idle }
    }

    /// Returns a sentence describing what actually happened.
    public func sendTest(critical: Bool) async -> String {
        guard isReady else { return L("This phone isn’t ready to be paged, so nothing was sent.") }
        guard !critical || canTestCriticalAlerts else {
            return L("Critical Alerts aren’t available on this phone, so nothing was sent.")
        }
        do {
            let result = try await api.testPush(deviceID: deviceID, critical: critical)
            if result.dryRun || result.status == .skippedDryRun {
                return L("Nothing was sent: the server has no push relay configured, so it can’t page this phone.")
            }
            switch result.status {
            case .sent, .delivered: return L("Sent. It should arrive within a few seconds.")
            case .failed: return L("The push failed. \(DisplayText.sanitize(result.error, limit: 200))")
            default: return L("The server didn’t confirm that the push was sent.")
            }
        } catch TriageAPIError.server(502, _, _) {
            return L("The push failed: the server couldn’t hand it to Apple. This phone can’t be paged right now.")
        } catch {
            return error.localizedDescription
        }
    }

    // MARK: Leaving

    /// Stops this phone from being paged and forgets everything about the account.
    ///
    /// A registration in progress finishes first, so it cannot arrive after the removal. If the server cannot
    /// be told, this throws and changes nothing, unless `force` is set; then the registration is remembered in
    /// ``leftovers``. Concurrent calls share one attempt, and a forced one follows up if that fails.
    ///
    /// - Parameter successor: The account about to take over on the same server. It may be allowed to remove
    ///   this phone when the current sign-in no longer is.
    func signOut(force: Bool, successor: TriageAPIClient? = nil) async throws {
        if let leaving {
            do { return try await leaving.value } catch { if !force { throw error } }
            return try await signOut(force: force, successor: successor)
        }
        guard phase == .open else { return }
        phase = .closing
        let task = Task {
            defer { leaving = nil }
            do { try await leave(force: force, successor: successor) } catch {
                if phase == .closing { phase = .open }
                throw error
            }
        }
        leaving = task
        try await task.value
    }

    private func leave(force: Bool, successor: TriageAPIClient?) async throws {
        if force { registering?.cancel() }
        await registering?.value
        if device.mayBeRegistered {
            let own = force ? api.with(retry: .none, timeout: 5) : api.with(retry: .background, timeout: 8)
            let clients = [own, successor].compactMap(\.self)
            do { try await Self.remove(deviceID, using: clients) } catch {
                guard phase == .closing else { throw CancellationError() }
                guard force else { throw error }
                device.leaveRegistrationBehind()
            }
        }
        // Replaced by another session meanwhile: what the phone remembers is no longer ours to clear.
        guard phase == .closing else { throw CancellationError() }
        phase = .closed
        contactID = nil
        contacts = []
        contactCheck = .notChecked
        state = .idle
        device.reset()
        system.stopNotifications()
    }

    /// Asks each client in turn until one can confirm that the device is gone. Throws the first refusal if none
    /// can.
    static func remove(_ deviceID: String, using clients: [TriageAPIClient]) async throws {
        var refusal: (any Error)?
        for client in clients {
            do {
                if try await delete(deviceID, using: client) { return }
                // Nothing to delete: never registered, or removed by someone else. The list has to agree.
                if try await !client.fetchDevices().contains(where: { $0.id == deviceID }) { return }
                throw TriageAPIError.invalidResponse("device \(deviceID) is still registered")
            } catch { refusal = refusal ?? error }
        }
        throw refusal ?? TriageAPIError.unauthenticated
    }

    /// Returns whether the server confirms the removal of this exact device ID.
    private static func delete(_ deviceID: String, using client: TriageAPIClient) async throws -> Bool {
        do {
            let result = try await client.unregisterDevice(id: deviceID)
            return result.deleted && result.id == deviceID
        } catch TriageAPIError.server(404, "not_found", _) {
            return true
        }
    }

    /// Cleans up after earlier accounts on this server, where it is possible at all.
    private func removeLeftovers() async {
        guard case .registered = state else { return }
        for leftover in leftovers where leftover.owner.server == api.server.baseURL.absoluteString {
            let isRemoved: Bool
            do { isRemoved = try await Self.delete(leftover.deviceID, using: api) } catch TriageAPIError.server(403, _, _) {
                isRemoved = false
            } catch { continue }
            guard phase == .open else { return }
            // The server keeps an Apple token on its latest device only. So if the registration above carried the
            // same token, it has silenced the old one. Anything less is no reason to stop warning.
            let isReplaced = leftover.token != nil && leftover.token == device.registeredToken
            if isRemoved || isReplaced { dismiss(leftover) }
        }
    }

    /// Stops warning about a registration, once it is gone or the user has taken care of it.
    public func dismiss(_ leftover: LeftoverRegistration) {
        guard phase == .open else { return }
        device.forget(leftover)
        leftovers = device.leftovers
    }
}
