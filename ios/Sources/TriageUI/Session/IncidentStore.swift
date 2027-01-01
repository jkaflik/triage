import Foundation
import Observation
import TriageKit

public enum IncidentFilter: CaseIterable, Identifiable, Sendable {
    case active, all
    public var id: Self { self }

    func includes(_ incident: Incident) -> Bool {
        guard !incident.isTest else { return false }
        return switch self {
        case .active: incident.isActive
        case .all: true
        }
    }
}

/// Whose incidents a list shows.
public enum IncidentScope: CaseIterable, Identifiable, Sendable {
    case mine, everyone
    public var id: Self { self }

    var label: String {
        switch self {
        case .mine: L("My incidents")
        case .everyone: L("Team incidents")
        }
    }

    var symbol: String {
        switch self {
        case .mine: "person.fill"
        case .everyone: "person.2.fill"
        }
    }
}

public enum ConnectionState: Hashable, Sendable {
    case connecting
    case live
    case offline
}

/// The server refuses this account. Trying again changes nothing until someone acts.
public enum AccessProblem: Hashable, Sendable {
    case unauthenticated
    case forbidden
}

public enum IncidentAction: Hashable, Sendable {
    case acknowledge
    case falseAlarm
    case resolve
    case escalate
    case addNote
    case silence(SilenceDuration)
    /// Takes the alert out of its group.
    case split
}

/// Everything shown on the incident screen beyond the incident itself.
public struct IncidentContext: Hashable, Sendable {
    public var run: EscalationRun?
    public var deliveries: [DeliveryAttempt]
    public var timeline: [IncidentEvent]
    /// Alerts that belong to this incident.
    public var related: [Incident] = []
    /// Title of the main incident, when this one belongs to a group.
    public var rootTitle: String?
}

/// Mirrors a Live Activity to an incident. Implemented on iOS only.
@MainActor
public protocol IncidentActivitySink: AnyObject {
    /// - Parameter account: Whose incident this is, for marking a new activity.
    func sync(_ incident: Incident, run: EscalationRun?, account: LocalAccount?) async
    /// Ends the activities of incidents known to be closed or acknowledged.
    func end(_ ids: Set<String>) async
    /// Ends every other activity. Only for a complete list of open incidents.
    func endAll(except openIDs: Set<String>) async
}

/// Puts overlapping answers to the same question in order. Requests are numbered when they start.
private struct AnswerOrder {
    private var started = 0
    /// The newest request that brought data.
    private var applied = 0
    /// The newest request that finished either way. It alone decides whether an error is shown.
    private var settled = 0

    mutating func begin() -> Int {
        started += 1
        return started
    }

    /// Whether the data is news, and whether the request also settles that the server can be reached.
    mutating func succeed(_ request: Int) -> (isNews: Bool, isLatest: Bool) {
        guard request > applied else { return (false, false) }
        applied = request
        return (true, settle(request))
    }

    /// Whether the failure is news.
    mutating func fail(_ request: Int) -> Bool { settle(request) }

    /// Whether nothing newer has replaced the data of `request`.
    func isCurrent(_ request: Int) -> Bool { request == applied }

    private mutating func settle(_ request: Int) -> Bool {
        guard request > settled else { return false }
        settled = request
        return true
    }
}

/// Single source of truth for incidents, kept current by `GET /events` and refetched on every (re)connect.
@MainActor @Observable
public final class IncidentStore {
    public private(set) var incidents: [String: Incident] = [:]
    public private(set) var contexts: [String: IncidentContext] = [:]
    public var connection: ConnectionState {
        switch isReachable {
        case nil: .connecting
        case true? where !isStreamDown: .live
        default: .offline
        }
    }
    public private(set) var hasLoaded = false
    /// False when the server has more real open incidents than it returned, so some are missing here.
    public private(set) var isOpenListComplete = true
    /// False while closed incidents and drills are older than the open incidents, because only those arrived.
    public private(set) var isHistoryCurrent = true
    /// Set when the server answered 401 or 403. Live updates and periodic reloads have stopped then.
    public private(set) var accessProblem: AccessProblem?
    /// Incremented when access has been restored and ``run()`` is worth starting again.
    public private(set) var restarts = 0
    public private(set) var loadError: String?
    public private(set) var contextErrors: [String: String] = [:]
    public private(set) var pending: [String: IncidentAction] = [:]
    /// Incremented after each successful command; drives haptics.
    public private(set) var completedActions = 0
    /// Incremented whenever an `ai.*` event arrives from `GET /events`.
    public private(set) var aiEventCount = 0
    public var actionError: String?
    /// Names and avatars for people on this server. Older servers without profiles answer 404, which leaves
    /// this empty without disturbing anything else.
    public private(set) var profiles: [UserProfile] = []

    /// Incidents the server has said do not involve this person. One it has said nothing about is never in here,
    /// so that nothing new stays hidden for lack of an answer.
    public private(set) var othersIDs: Set<String> = []
    /// What the server last listed as this person's own.
    private var ownIncidents: [Incident] = []
    /// When the lists of one's own and of all open incidents were asked for, counted in ``changeCount``.
    private var ownAskedAt = 0
    private var openListAskedAt = 0
    /// Who this phone rings for.
    @ObservationIgnored var contactID: () -> String? = { nil }

    @ObservationIgnored public var onUnauthenticated: () -> Void = {}
    /// The server has answered, or an event stream has proven itself.
    @ObservationIgnored var onContact: () -> Void = {}
    /// A reload failed or the event stream broke off.
    @ObservationIgnored var onFailure: () -> Void = {}
    @ObservationIgnored public weak var activitySink: (any IncidentActivitySink)?
    /// Who is signed in, once that is known.
    @ObservationIgnored var account: LocalAccount?

    public let api: TriageAPIClient
    public let media: CameraMediaClient
    private let events: SSEClient
    private let refreshInterval: Duration
    /// Whether the last request got through. `nil` until the first one finishes.
    private var isReachable: Bool?
    private var isStreamDown = false
    /// Counts merged changes, so a response can tell which incidents changed after it was requested.
    @ObservationIgnored private var changeCount = 0
    @ObservationIgnored private var lastChange: [String: Int] = [:]
    @ObservationIgnored private var reloads = AnswerOrder()
    @ObservationIgnored private var involvementLoads = AnswerOrder()
    @ObservationIgnored private var involvement: (answer: Involvement, contactID: String?, askedAt: Int)?
    /// When each incident first showed up here or was last acted on from here, counted in ``changeCount``.
    @ObservationIgnored private var learnedAt: [String: Int] = [:]
    @ObservationIgnored private var involvementQuestion: Task<Void, Never>?
    @ObservationIgnored private var contextLoads: [String: AnswerOrder] = [:]
    @ObservationIgnored private var isInvalidated = false
    @ObservationIgnored private var resync: Task<Void, Never>?
    @ObservationIgnored private var needsResync = false
    @ObservationIgnored private var aiEventContinuations: [UUID: (incidentID: String?, continuation: AsyncStream<TriageLiveEvent>.Continuation)] = [:]

    /// iOS shows only a handful of Live Activities, so more would be wasted requests.
    private static let maximumActivities = 8

    public init(api: TriageAPIClient, events: SSEClient? = nil, refreshInterval: Duration = .seconds(30)) {
        self.api = api
        self.refreshInterval = refreshInterval
        self.events = events ?? SSEClient(api: api)
        media = CameraMediaClient(api: api)
    }

    /// Ends this store's life when its session is replaced or signed out. Late answers change nothing.
    func invalidate() {
        isInvalidated = true
        onUnauthenticated = {}
        onContact = {}
        onFailure = {}
        activitySink = nil
        for listener in aiEventContinuations.values {
            listener.continuation.finish()
        }
        aiEventContinuations.removeAll()
    }

    /// Streams live `ai.*` events without losing rapid streaming deltas.
    public func aiEvents(for incidentID: String? = nil) -> AsyncStream<TriageLiveEvent> {
        let token = UUID()
        return AsyncStream { continuation in
            guard !isInvalidated else {
                continuation.finish()
                return
            }
            aiEventContinuations[token] = (incidentID, continuation)
            continuation.onTermination = { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.aiEventContinuations.removeValue(forKey: token)
                }
            }
        }
    }

    private func emitAiEvent(_ event: TriageLiveEvent) {
        aiEventCount += 1
        let targetID = event.incidentID
        for listener in aiEventContinuations.values {
            if let filterID = listener.incidentID, filterID != targetID { continue }
            listener.continuation.yield(event)
        }
    }

    // MARK: Reading

    /// Open incidents by urgency, real ones before drills, then everything else by recency. Alerts covered by
    /// another incident appear only there.
    public func incidents(matching filter: IncidentFilter, scope: IncidentScope = .everyone) -> [Incident] {
        listed(filter, scope).sorted(by: Self.isMoreUrgent)
    }

    private func listed(_ filter: IncidentFilter, _ scope: IncidentScope) -> [Incident] {
        var result = incidents
        if scope == .mine {
            result = result.filter { !othersIDs.contains($0.key) }
            // The general lists are cut off at some point, and one's own incidents may lie beyond it or have
            // changed there. An open one that a later complete list lacks is over, though.
            for own in ownIncidents {
                if let known = incidents[own.id] {
                    if own.updatedAtMs > known.updatedAtMs { result[own.id] = own }
                } else if !(own.isActive && isOpenListComplete && openListAskedAt > ownAskedAt) {
                    result[own.id] = own
                }
            }
        }
        return result.values.filter { filter.includes($0) && !$0.group.isSilent }
    }

    /// Open incidents that the list of one's own leaves out.
    public var othersOpenCount: Int {
        incidents.values.count { IncidentFilter.active.includes($0) && !$0.group.isSilent && othersIDs.contains($0.id) }
    }

    private static func isMoreUrgent(_ a: Incident, _ b: Incident) -> Bool {
        if a.isActive != b.isActive { return a.isActive }
        if a.isActive, a.isTest != b.isTest { return b.isTest }
        if a.isActive, a.severity.rank != b.severity.rank { return a.severity.rank > b.severity.rank }
        return (a.createdAtMs, a.id) > (b.createdAtMs, b.id)
    }

    public func openCount(_ filter: IncidentFilter, scope: IncidentScope = .everyone) -> Int {
        listed(filter, scope).count { $0.status == .new }
    }

    /// Whether an empty list means that there is nothing, and not merely that nobody knows.
    public func isKnown(_ filter: IncidentFilter) -> Bool {
        let isOpenKnown = hasLoaded && loadError == nil && accessProblem == nil && isOpenListComplete
        return switch filter {
        case .active: isOpenKnown
        case .all: isOpenKnown && isHistoryCurrent
        }
    }

    // MARK: Profiles

    /// Loads profiles for avatars and display names. Failure, including a server that doesn't know profiles
    /// yet, is deliberately quiet: what is already known stays.
    public func loadProfiles() async {
        guard let listed = try? await api.with(retry: .none, timeout: 8).listProfiles() else { return }
        guard !isInvalidated, !Task.isCancelled else { return }
        mergeProfiles(listed)
    }

    func mergeProfiles(_ listed: [UserProfile]) {
        var next: [UserProfile] = []
        for incoming in listed {
            if let known = profiles.first(where: { Self.sameIdentity($0, incoming) }), known.updatedAtMs > incoming.updatedAtMs {
                next.append(known)
            } else {
                next.append(incoming)
            }
        }
        // Keep a profile that isn't in the list yet, such as our own update that raced this request.
        for known in profiles where !listed.contains(where: { Self.sameIdentity($0, known) }) {
            next.append(known)
        }
        profiles = next
    }

    func upsertProfile(_ profile: UserProfile) {
        if let index = profiles.firstIndex(where: { Self.sameIdentity($0, profile) }) {
            if profile.updatedAtMs >= profiles[index].updatedAtMs { profiles[index] = profile }
        } else {
            profiles.append(profile)
        }
    }

    private static func sameIdentity(_ a: UserProfile, _ b: UserProfile) -> Bool {
        if !a.ownerKey.isEmpty, !b.ownerKey.isEmpty { return a.ownerKey == b.ownerKey }
        if !a.actor.isEmpty, !b.actor.isEmpty { return a.actor.caseInsensitiveCompare(b.actor) == .orderedSame }
        return false
    }

    // MARK: Syncing

    /// Follows the event stream until cancelled or refused. Run it only while the app is in the foreground.
    ///
    /// A slow refresh runs alongside, in case the stream is held up somewhere on the way.
    public func run() async {
        accessProblem = nil
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.follow() }
            group.addTask { await self.refreshPeriodically() }
            // Either one returns only when cancelled or refused, and then the other is pointless too.
            await group.next()
            group.cancelAll()
        }
    }

    private func follow() async {
        for await update in events.updates() {
            switch update {
            case .connecting:
                guard isStreamDown else { continue }
                isStreamDown = false
                isReachable = nil
                Task { await reload() }
            case .connected:
                isStreamDown = false
                onContact()
                // Nothing replays what happened between the last answer and this subscription.
                Task { await reload() }
            case .heartbeat:
                isStreamDown = false
                onContact()
            case .overflowed:
                if accessProblem == nil { resynchronize() }
            case .disconnected:
                isStreamDown = true
                onFailure()
            case .unauthenticated: stop(.unauthenticated)
            case .forbidden: stop(.forbidden)
            case .event(let event):
                isStreamDown = false
                onContact()
                await apply(event)
            }
        }
    }

    /// Fetches everything after updates were lost. A loss during the reload causes one more, however many
    /// reports there are.
    private func resynchronize() {
        needsResync = true
        guard resync == nil else { return }
        resync = Task {
            while needsResync, !isInvalidated {
                needsResync = false
                await reload()
            }
            resync = nil
        }
    }

    private func refreshPeriodically() async {
        while !Task.isCancelled, accessProblem == nil {
            await reload()
            if accessProblem != nil { return }
            try? await Task.sleep(for: refreshInterval)
        }
    }

    private func stop(_ problem: AccessProblem) {
        guard !isInvalidated else { return }
        accessProblem = problem
        isStreamDown = true
        switch problem {
        case .unauthenticated: onUnauthenticated()
        case .forbidden: loadError = L("Your account isn’t allowed to view incidents on this server.")
        }
    }

    /// Reload requested by the user. Resumes live updates if the server has let the account back in.
    ///
    /// Any other result leaves ``accessProblem`` as it is: nothing is running that would recover by itself, so
    /// the next refresh has to know that it is the one to resume.
    public func refresh() async {
        let wasRefused = accessProblem != nil
        guard await reload(), wasRefused else { return }
        accessProblem = nil
        restarts += 1
    }

    /// Resumes live sync after authentication has been confirmed again (for example via `/api/auth/me`).
    /// Leaves `.forbidden` in place because passing `/api/auth/me` does not prove incident access.
    func resumeFromUnauthenticated() {
        guard !isInvalidated, accessProblem == .unauthenticated else { return }
        accessProblem = nil
        loadError = nil
        restarts += 1
    }

    /// Real open incidents are shown as soon as they arrive. History follows, and whatever happens to
    /// it changes nothing about the former.
    ///
    /// Returns whether the server answered this very request with the current open incidents.
    @discardableResult
    public func reload() async -> Bool {
        let request = reloads.begin()
        changeCount += 1 // so that incidents first seen in this answer are newer than earlier questions
        let requestedAt = changeCount
        Task { await refreshInvolvement() } // on its own, so that it never holds up real incidents
        async let recent = try? api.with(retry: .background, timeout: 8).fetchIncidents()
        do {
            let open = try await api.fetchOpenIncidents()
            guard !isInvalidated else { return false }
            onContact()
            let (isNews, isLatest) = reloads.succeed(request)
            guard isNews else { return false }
            let gone = merge(open, requestedAt: requestedAt)
            isOpenListComplete = open.isComplete
            openListAskedAt = requestedAt
            hasLoaded = true
            if isLatest {
                isReachable = true
                loadError = nil
            }
            await syncActivities(gone: gone, isComplete: false)
            for id in contexts.keys.filter({ incidents[$0]?.isActive == true }) { await loadContext(id) }

            // Without news about them, incidents that are gone were closed at some point. Nobody knows how.
            let history = await recent
            guard isStillCurrent(request) else { return isLatest }
            if let history { merge(history: history, requestedAt: requestedAt) }
            for id in gone where incidents[id]?.isActive == true && !hasChanged(id, since: requestedAt) {
                if history?.contains(where: { $0.id == id }) != true { incidents[id] = nil }
            }

            isHistoryCurrent = history != nil
            await syncActivities(gone: gone, isComplete: open.isComplete)
            return isLatest
        } catch is CancellationError {
        } catch {
            guard !isInvalidated, reloads.fail(request) else { return false }
            isReachable = false
            loadError = error.localizedDescription
            onFailure()
            switch error {
            case TriageAPIError.unauthenticated: stop(.unauthenticated)
            case TriageAPIError.server(403, _, _): stop(.forbidden)
            default: break
            }
        }
        return false
    }

    /// Sorts out the incidents that someone else handles, using the newest answer. One that was learned of or
    /// acted on after the question stays visible, because the answer could not have taken that into account.
    private func classify() {
        guard let (answer, _, askedAt) = involvement else {
            othersIDs = []
            ownIncidents = []
            return
        }
        ownIncidents = answer.incidents
        ownAskedAt = askedAt
        learnedAt = learnedAt.filter { incidents[$0.key] != nil }
        othersIDs = Set(incidents.values.lazy.filter { incident in
            !answer.incidentIDs.contains(incident.id) && (answer.isComplete || !incident.isActive)
                && self.learnedAt[incident.id, default: 0] <= askedAt
        }.map(\.id))
    }

    /// Notes an incident that no answer so far can have covered, and asks about it.
    private func discover(_ id: String) {
        changeCount += 1
        learnedAt[id] = changeCount
        askAboutInvolvementSoon()
    }

    /// One question for however many incidents arrive at once.
    private func askAboutInvolvementSoon() {
        guard involvementQuestion == nil else { return }
        involvementQuestion = Task {
            try? await Task.sleep(for: .milliseconds(200))
            involvementQuestion = nil
            await refreshInvolvement()
        }
    }

    /// Asks which incidents involve this person. Failure is quiet, since it only leaves more of them visible.
    func refreshInvolvement() async {
        let contact = contactID(), request = involvementLoads.begin(), askedAt = changeCount
        if let known = involvement, known.contactID != contact {
            involvement = nil // it was about someone else
            classify()
        }
        guard let answer = try? await api.with(retry: .none, timeout: 8).fetchInvolvement(contactID: contact) else { return }
        guard !isInvalidated, contact == contactID(), involvementLoads.succeed(request).isNews else { return }
        involvement = (answer, contact, askedAt)
        classify()
    }

    private func isStillCurrent(_ request: Int) -> Bool {
        !isInvalidated && !Task.isCancelled && reloads.isCurrent(request)
    }

    /// An event that arrived while a request was in flight is newer than its response.
    private func hasChanged(_ id: String, since requestedAt: Int) -> Bool { lastChange[id, default: 0] > requestedAt }

    /// The server's lists leave out alerts covered by another incident, so their absence says nothing. Those that
    /// someone has opened stay, and ``loadContext(_:)`` keeps them current.
    private func isOpenedMember(_ incident: Incident) -> Bool { incident.group.isSilent && contexts[incident.id] != nil }

    /// Returns the incidents that were open until now but are missing from a complete list.
    private func merge(_ open: OpenIncidents, requestedAt: Int) -> Set<String> {
        lastChange = lastChange.filter { $0.value > requestedAt }
        // One acknowledged between the two requests is in there twice.
        let listed = Dictionary(open.incidents.map { ($0.id, $0) }) { $0.updatedAtMs > $1.updatedAtMs ? $0 : $1 }
        for (id, incident) in listed {
            if hasChanged(id, since: requestedAt), let known = incidents[id], known.updatedAtMs >= incident.updatedAtMs { continue }
            if incidents[id] == nil {
                // What is there from the start is old news, unless it is so recent that it may have come after
                // the question whose it is.
                if hasLoaded || incident.createdAt.timeIntervalSinceNow > -60 { discover(id) } else { learnedAt[id] = requestedAt }
            }
            incidents[id] = incident
        }
        classify()
        guard open.isComplete else { return [] }
        return Set(incidents.values.lazy
            .filter { $0.isActive && !$0.isTest && listed[$0.id] == nil && !self.hasChanged($0.id, since: requestedAt) && !self.isOpenedMember($0) }
            .map(\.id))
    }

    private func merge(history: [Incident], requestedAt: Int) {
        for incident in history where incidents[incident.id].map({ $0.updatedAtMs < incident.updatedAtMs }) ?? true {
            if incidents[incident.id] == nil {
                if incident.isActive { discover(incident.id) } else { learnedAt[incident.id] = requestedAt }
            }
            incidents[incident.id] = incident
        }
        classify()
        // Closed incidents are kept only as far back as the history goes.
        // One's own that are open on screen stay, or their screen would lose them.
        let listed = Set(history.map(\.id)).union(ownIncidents.lazy.map(\.id).filter { self.contexts[$0] != nil })
        incidents = incidents.filter { $1.isActive || listed.contains($0) || hasChanged($0, since: requestedAt) || isOpenedMember($1) }
    }

    public func loadContext(_ id: String) async {
        let request = contextLoads[id, default: AnswerOrder()].begin()
        do {
            async let detail = api.fetchIncident(id: id)
            async let timeline = api.fetchTimeline(incidentID: id)
            let (loaded, events) = try await (detail, timeline)
            guard !isInvalidated else { return }
            onContact()
            guard let (isNews, isLatest) = contextLoads[id]?.succeed(request), isNews else { return }
            merge(loaded.incident)
            contexts[id] = IncidentContext(
                run: loaded.escalationRun,
                deliveries: loaded.deliveryAttempts.sorted { $0.createdAtMs < $1.createdAtMs },
                timeline: events.sorted { ($0.createdAtMs, $0.id) < ($1.createdAtMs, $1.id) },
                related: contexts[id]?.related ?? [],
                rootTitle: contexts[id]?.rootTitle
            )
            if isLatest { contextErrors[id] = nil }
            // The response may be older than an event we already applied, so mirror the merged state.
            await mirror(incidents[id] ?? loaded.incident, run: loaded.escalationRun)
            await loadGroup(of: loaded.incident, request: request)
        } catch is CancellationError {
        } catch {
            guard !isInvalidated, contextLoads[id]?.fail(request) == true else { return }
            report(error) { contextErrors[id] = $0 }
        }
    }

    /// Only adds to a screen that already works without it, so failures stay quiet and change nothing.
    private func loadGroup(of incident: Incident, request: Int) async {
        let id = incident.id
        if incident.group.isCause {
            guard let related = try? await api.with(retry: .none, timeout: 8).fetchGroup(rootID: id) else { return }
            guard !isInvalidated, contextLoads[id]?.isCurrent(request) == true else { return }
            contexts[id]?.related = related
        } else if let rootID = incident.group.rootID {
            var title = incidents[rootID]?.title
            if title == nil { title = try? await api.with(retry: .none, timeout: 8).fetchIncident(id: rootID).incident.title }
            guard let title, !isInvalidated, contextLoads[id]?.isCurrent(request) == true else { return }
            contexts[id]?.rootTitle = title
        }
    }

    /// Shows an incident on the Lock Screen only while someone has to respond to it.
    private func mirror(_ incident: Incident, run: EscalationRun?) async {
        if incident.status == .new, !incident.needsResponse {
            await activitySink?.end([incident.id])
        } else {
            await activitySink?.sync(incident, run: run, account: account)
        }
    }

    func apply(_ event: TriageLiveEvent) async {
        guard !isInvalidated else { return }
        if let incident = event.incident {
            merge(incident)
            if !incident.needsResponse { await mirror(incident, run: nil) }
        }
        if case .incidentCreated(let incident) = event, !incident.isTest { askAboutInvolvementSoon() }
        switch event {
        case .unknown: await reload()
        case .incidentCreated(let incident) where activitySink != nil: await loadContext(incident.id)
        case .aiBriefUpdated, .aiSessionStatus, .aiMessageDelta, .aiApprovalRequested, .aiApprovalResolved:
            emitAiEvent(event)
        default:
            if let id = event.incidentID, contexts[id] != nil { await loadContext(id) }
        }
    }

    /// Never lets an older snapshot overwrite newer state.
    private func merge(_ incident: Incident) {
        if let current = incidents[incident.id], current.updatedAtMs > incident.updatedAtMs { return }
        changeCount += 1
        lastChange[incident.id] = changeCount
        if incidents[incident.id] == nil { learnedAt[incident.id] = changeCount }
        incidents[incident.id] = incident
    }

    /// - Parameters:
    ///   - gone: Incidents that are no longer open according to a complete list.
    ///   - isComplete: Whether every open incident is known.
    private func syncActivities(gone: Set<String>, isComplete: Bool) async {
        guard let activitySink else { return }
        let waiting = incidents.values.filter { $0.needsResponse && !$0.isTest && !gone.contains($0.id) }
        if isComplete {
            await activitySink.endAll(except: Set(waiting.map(\.id)))
        } else {
            // Absence proves nothing in a list that was cut off, so end only what is known to be handled.
            await activitySink.end(gone.union(incidents.values.filter { !$0.needsResponse }.map(\.id)))
        }
        for incident in waiting.sorted(by: Self.isMoreUrgent).prefix(Self.maximumActivities) where contexts[incident.id] == nil {
            await loadContext(incident.id)
        }
    }

    // MARK: Commands

    /// Runs a command and reflects the server's answer. Nothing is shown as done before the server agrees.
    @discardableResult
    public func perform(_ action: IncidentAction, on id: String, note: String = "") async -> Bool {
        guard pending[id] == nil else { return false }
        pending[id] = action
        defer { pending[id] = nil }
        do {
            switch action {
            case .acknowledge: merge(try await api.ack(incidentID: id, note: note))
            case .falseAlarm: merge(try await api.markFalseAlarm(incidentID: id, note: note).incident)
            case .resolve: merge(try await api.resolve(incidentID: id, note: note))
            case .escalate: merge(try await api.escalateNow(incidentID: id, note: note).incident)
            case .split: merge(try await api.ungroup(incidentID: id))
            case .addNote: try await api.addNote(incidentID: id, note: note)
            case .silence(let duration): try await api.createSilence(incidentID: id, duration: duration, note: note)
            }
            guard !isInvalidated else { return false }
            onContact()
            completedActions += 1
            actionError = nil
            changeCount += 1
            learnedAt[id] = changeCount // acting on it is taking part
            othersIDs.remove(id)
            if contexts[id] != nil { await loadContext(id) }
            else if let incident = incidents[id], incident.status != .new { await activitySink?.sync(incident, run: nil, account: account) }
            return true
        } catch is CancellationError {
            return false
        } catch let error as TriageAPIError where error.isUnsupportedOperation {
            actionError = L("This server doesn’t support silencing alerts yet.")
        } catch let error as TriageAPIError where error.isAlreadyClosed {
            actionError = L("Someone already closed this incident.")
            await loadContext(id)
        } catch {
            report(error) { actionError = $0 }
        }
        return false
    }

    private func report(_ error: any Error, _ show: (String) -> Void) {
        guard !isInvalidated else { return }
        if error as? TriageAPIError == .unauthenticated { onUnauthenticated() }
        show(error.localizedDescription)
    }
}
