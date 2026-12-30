import Foundation
import TriageKit

/// Turns a replay into what a responder wants to know: what happened, in which order, and why it paged.
/// Knows nothing about views, so that the reasoning can be tested.
enum ReplayStory {
    // MARK: Chronology

    struct Entry: Identifiable, Hashable {
        enum Kind: Hashable {
            /// One alert that matters by itself: the first, a critical one, or one that led to a page.
            case alert(ReplayAlert)
            /// Alerts that arrived in a row and changed nothing.
            case joined([ReplayAlert])
            case page(ReplayPage)
            /// The same change to one or more alerts in a row.
            case change(ReplayChange.Kind, [ReplayAlert], IncidentSeverity)
        }

        let id: Int
        let from: Int64
        let until: Int64
        let kind: Kind
    }

    static func entries(for group: ReplayGroup, in replay: IncidentReplay) -> [Entry] {
        let alerts = replay.alerts(in: group), pages = replay.pages(for: group)
        let byID = Dictionary(alerts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let decisive = Set(pages.compactMap(\.alertID))
        // At the same moment whatever makes a page necessary comes before it, and whatever is done about it comes after.
        var steps: [(at: Int64, order: Int, kind: Entry.Kind)] = []
        for alert in alerts {
            let standsOut = alert.id == group.id || alert.arrivalSeverity == .critical || decisive.contains(alert.id)
            steps.append((alert.startedAtMs, 0, standsOut ? .alert(alert) : .joined([alert])))
        }
        for page in pages { steps.append((page.atMs, 2, .page(page))) }
        for change in replay.changes(in: group) {
            let order: Int
            switch change.kind {
            case .severity, .resumed: order = 1
            case .acknowledged, .cleared: order = 3
            case .other: continue
            }
            steps.append((change.atMs, order, .change(change.kind, byID[change.alertID].map { [$0] } ?? [], change.severity)))
        }
        steps.sort { ($0.at, $0.order) < ($1.at, $1.order) }

        var entries: [Entry] = []
        for step in steps {
            if let last = entries.last, let merged = merge(last.kind, step.kind) {
                entries[entries.count - 1] = Entry(id: last.id, from: last.from, until: step.at, kind: merged)
            } else {
                entries.append(Entry(id: entries.count, from: step.at, until: step.at, kind: step.kind))
            }
        }
        return entries
    }

    private static func merge(_ last: Entry.Kind, _ next: Entry.Kind) -> Entry.Kind? {
        switch (last, next) {
        case let (.joined(old), .joined(new)): .joined(old + new)
        case let (.change(a, old, severity), .change(b, new, other)) where a == b && severity == other: .change(a, old + new, severity)
        default: nil
        }
    }

    // MARK: Evidence

    /// Alerts of one kind that are in a group, or near it, for the same reason.
    struct Branch: Identifiable, Hashable {
        var id: String { "\(title)\n\(reason)" }
        let title: String
        let reason: String
        var alerts: [ReplayAlert]
        var severity: IncidentSeverity { alerts.map(\.severity).max { $0.rank < $1.rank } ?? .unknown }
    }

    /// Most severe first, then the most frequent.
    static func branches(_ alerts: [ReplayAlert]) -> [Branch] {
        var branches: [Branch] = []
        var index: [String: Int] = [:]
        for alert in alerts {
            let branch = Branch(title: alert.title, reason: alert.reason, alerts: [alert])
            if let i = index[branch.id] { branches[i].alerts.append(alert) } else {
                index[branch.id] = branches.count
                branches.append(branch)
            }
        }
        return branches.enumerated().sorted {
            ($1.element.severity.rank, $1.element.alerts.count, $0.offset) < ($0.element.severity.rank, $0.element.alerts.count, $1.offset)
        }.map(\.element)
    }

    /// The one that most alerts share.
    static func commonReason(_ alerts: [ReplayAlert]) -> String? {
        let counts = Dictionary(grouping: alerts, by: \.reason).mapValues(\.count)
        return counts.max { ($0.value, $1.key) < ($1.value, $0.key) }?.key
    }

    /// Each name once, in the order in which it first appeared.
    static func names(_ all: [String]) -> [String] {
        var seen: Set<String> = []
        return all.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// An outage with a known cause that was under way when this group opened, and that it was not linked to.
    ///
    /// Judged only by what had happened until then. A server that doesn't send changes can't tell, so nothing is claimed.
    static func outage(during group: ReplayGroup, in replay: IncidentReplay) -> ReplayGroup? {
        guard group.root.isEmpty, replay.timeline != nil else { return nil }
        return replay.groups.filter { $0.id != group.id && !$0.root.isEmpty }
            .map { (group: $0, active: activeAlerts(in: $0, at: group.openedAtMs, replay)) }
            .filter { $0.active > 0 }
            .max { $0.active < $1.active }?.group
    }

    private static func activeAlerts(in group: ReplayGroup, at moment: Int64, _ replay: IncidentReplay) -> Int {
        var active = Set(replay.alerts(in: group).filter { $0.startedAtMs <= moment }.map(\.id))
        for change in replay.changes(in: group) where change.atMs <= moment {
            switch change.kind {
            case .cleared: active.remove(change.alertID)
            case .resumed: active.insert(change.alertID)
            case .acknowledged, .severity, .other: break
            }
        }
        return active.count
    }

    // MARK: Overview

    /// The alerts to draw, in the order they arrived: all of them, or an even sample once more would only smear.
    /// Critical ones are never left out, even if they became so later.
    static func strands(_ replay: IncidentReplay, limit: Int = 140) -> [ReplayAlert] {
        let all = replay.alerts.sorted { $0.startedAtMs < $1.startedAtMs }
        guard all.count > limit else { return all }
        let critical = everCritical(replay)
        let step = Double(all.count) / Double(limit)
        var next = 0.0
        return all.enumerated().filter { i, alert in
            guard Double(i) >= next else { return critical.contains(alert.id) }
            next += step
            return true
        }.map(\.element)
    }

    /// The IDs of alerts that were critical at any time, however they ended.
    static func everCritical(_ replay: IncidentReplay) -> Set<String> {
        Set(replay.alerts.filter { $0.severity == .critical || $0.arrivalSeverity == .critical }.map(\.id))
            .union((replay.timeline ?? []).filter { $0.severity == .critical }.map(\.alertID))
    }

    enum Row: Identifiable, Hashable {
        case group(ReplayGroup)
        /// Incidents of a single alert that differ only in what they are about.
        case alike([ReplayGroup])

        var id: String {
            switch self {
            case .group(let group): group.id
            case .alike(let groups): "alike-\(groups[0].id)"
            }
        }
        var first: ReplayGroup {
            switch self {
            case .group(let group): group
            case .alike(let groups): groups[0]
            }
        }
    }

    /// Most severe first, then the largest. Repetition is folded once it would hide what is different.
    static func rows(_ replay: IncidentReplay) -> [Row] {
        struct Key: Hashable { let title, reason: String; let severity: IncidentSeverity; let status: IncidentStatus; let paged: Bool }
        let paged = Set(replay.pages.map(\.groupID))
        // What was critical at any time, or paged more than once, has a story of its own, however it ended.
        let critical = everCritical(replay)
        let notable = Set(replay.pages.filter { $0.repeat || $0.severity == .critical }.map(\.groupID))
            .union(replay.alerts.filter { critical.contains($0.id) }.map(\.groupID))
        var folded: [Key: [ReplayGroup]] = [:]
        func key(_ group: ReplayGroup) -> Key? {
            guard group.alertCount == 1, group.severity != .critical, !notable.contains(group.id) else { return nil }
            return Key(title: group.title, reason: group.reason, severity: group.severity, status: group.status, paged: paged.contains(group.id))
        }
        for group in replay.groups { if let key = key(group) { folded[key, default: []].append(group) } }
        var done: Set<Key> = []
        var rows: [Row] = []
        for group in replay.groups {
            if let key = key(group), let alike = folded[key], alike.count > 2 {
                if done.insert(key).inserted { rows.append(.alike(alike)) }
            } else {
                rows.append(.group(group))
            }
        }
        return rows.enumerated().sorted { a, b in
            (b.element.first.severity.rank, b.element.first.alertCount, a.offset) < (a.element.first.severity.rank, a.element.first.alertCount, b.offset)
        }.map(\.element)
    }

    /// Why the number of pages is what it is, most important first.
    enum Reason: Hashable {
        case shared(alerts: Int, of: Int, root: String)
        case independentCritical(title: String)
        case independentCriticals(Int)
        /// Outages with a cause of their own. Nothing about these is unproven.
        case otherCauses([String])
        case separate(Int)
        case again(reason: String, alert: String?)
    }

    static func reasons(_ replay: IncidentReplay) -> [Reason] {
        var reasons: [Reason] = []
        let shared = replay.groups.filter { !$0.root.isEmpty && $0.alertCount > 1 }.max { $0.alertCount < $1.alertCount }
        if let shared { reasons.append(.shared(alerts: shared.alertCount, of: replay.alertCount, root: shared.root)) }
        let others = replay.groups.filter { $0.id != shared?.id }
        let paged = Set(replay.pages.filter { $0.severity == .critical }.map(\.groupID))
        // Only next to an outage does a separate page need explaining.
        let critical = shared == nil ? [] : others.filter { $0.root.isEmpty && paged.contains($0.id) }
        if critical.count == 1 { reasons.append(.independentCritical(title: critical[0].title)) }
        if critical.count > 1 { reasons.append(.independentCriticals(critical.count)) }
        let causes = names(others.map(\.root))
        if !causes.isEmpty, replay.groups.count > 1 { reasons.append(.otherCauses(causes)) }
        let rest = others.count { $0.root.isEmpty } - critical.count
        if rest > 0, replay.groups.count > 1 { reasons.append(.separate(rest)) }
        if let again = replay.pages.filter(\.repeat).max(by: { $0.atMs < $1.atMs }) {
            reasons.append(.again(reason: again.reason, alert: again.alertID.flatMap { id in replay.alerts.first { $0.id == id }?.title }))
        }
        return reasons
    }
}

extension ReplayAlert {
    /// How severe it was on arrival.
    var arrivalSeverity: IncidentSeverity { initialSeverity ?? severity }

    /// `workload-2` for `demo/pod/workload-2`.
    var shortResource: String {
        let name = resource.split(separator: "/").last.map(String.init) ?? resource
        return name.isEmpty ? node : name
    }
}
