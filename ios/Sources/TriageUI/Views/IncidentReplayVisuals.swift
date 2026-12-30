import SwiftUI
import TriageKit

// The pictures of a replay. One mark is one alert, and only a critical one is crimson: with everything else in slate,
// the alert that needed a page of its own is the first thing seen.

extension IncidentSeverity {
    /// Quieter than ``tint``, because marks come in dozens.
    var replayMark: Color {
        switch self {
        case .critical: TriageTheme.accentText
        case .high: TriageTheme.orange
        default: TriageTheme.slate
        }
    }
}

/// "41 alerts. 1 page." The answer, before any explanation.
struct ReplayHeadline: View {
    let alerts: Int
    let pages: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("\(ReplayCount.alerts(alerts)).").foregroundStyle(TriageTheme.textSecondary)
            Text("\(ReplayCount.pages(pages)).").foregroundStyle(TriageTheme.text)
        }
        .font(.largeTitle.bold())
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Every alert as a strand that runs into the incident it became part of, and the page that incident led to.
///
/// Decorative for VoiceOver: the headline above and the reasons below say the same in words.
struct ReplayConvergence: View {
    let replay: IncidentReplay
    @ViewState private var isRevealed = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    private struct Target {
        let group: ReplayGroup
        let center: CGFloat
        let width: CGFloat
        let pages: Int
        let isCritical: Bool
    }

    var body: some View {
        let targets = targets, strands = ReplayStory.strands(replay), critical = ReplayStory.everCritical(replay)
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(L("Alerts, in the order they arrived"))
                if strands.count < replay.alerts.count {
                    Text(L("The picture shows \(strands.count) of \(replay.alerts.count) alerts, with every critical one."))
                }
            }
            .font(.caption).foregroundStyle(TriageTheme.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            Canvas { context, size in draw(strands, critical: critical, to: targets, in: &context, size: size) }
                .frame(height: targets.count > 8 ? 116 : 156)
                .mask(alignment: .top) { Rectangle().scaleEffect(y: isRevealed ? 1 : 0, anchor: .top) }
            if targets.count <= 3, !typeSize.isAccessibilitySize { labels(targets) }
        }
        .accessibilityHidden(true)
        .onAppear {
            if reduceMotion { isRevealed = true } else { withAnimation(.easeInOut(duration: 0.8)) { isRevealed = true } }
        }
    }

    /// Left to right by when they opened. Larger incidents get more room, but never all of it.
    private var targets: [Target] {
        let groups = replay.groups.sorted { $0.openedAtMs < $1.openedAtMs }
        let weights = groups.map { 2 + Double($0.alertCount).squareRoot() / 2 }, total = weights.reduce(0, +)
        let pages = Dictionary(grouping: replay.pages, by: \.groupID)
        var start = 0.0
        return zip(groups, weights).map { group, weight in
            defer { start += weight / total }
            return Target(
                group: group, center: start + weight / total / 2, width: weight / total, pages: pages[group.id]?.count ?? 0,
                isCritical: pages[group.id]?.contains { $0.severity == .critical } ?? (group.severity == .critical)
            )
        }
    }

    private func draw(
        _ strands: [ReplayAlert], critical: Set<String>, to targets: [Target], in context: inout GraphicsContext, size: CGSize
    ) {
        let byGroup = Dictionary(targets.map { ($0.group.id, $0) }, uniquingKeysWith: { first, _ in first })
        let spacing = size.width / CGFloat(max(strands.count, 1))
        let dot = min(7, max(2, spacing * 0.62)), top = dot / 2
        let bell = min(38, max(5, (targets.map(\.width).min() ?? 1) * size.width * 0.8)), bottom = size.height - bell / 2 - 1

        // The dot is the alert as it arrived. Its path is crimson if it was ever critical, and drawn last, so that
        // nothing covers it.
        func rank(_ alert: ReplayAlert) -> Int {
            critical.contains(alert.id) ? IncidentSeverity.critical.rank : alert.arrivalSeverity.rank
        }
        for (i, alert) in strands.enumerated().sorted(by: { rank($0.element) < rank($1.element) }) {
            guard let target = byGroup[alert.groupID] else { continue }
            let from = CGPoint(x: spacing * (CGFloat(i) + 0.5), y: top), to = CGPoint(x: target.center * size.width, y: bottom)
            let arrival = alert.arrivalSeverity.replayMark, isCritical = critical.contains(alert.id)
            let color = isCritical ? IncidentSeverity.critical.replayMark : arrival
            var strand = Path()
            strand.move(to: from)
            strand.addCurve(
                to: to, control1: CGPoint(x: from.x, y: from.y + (to.y - from.y) * 0.62),
                control2: CGPoint(x: to.x, y: from.y + (to.y - from.y) * 0.42)
            )
            context.stroke(strand, with: .color(color.opacity(isCritical ? 0.9 : 0.34)), lineWidth: isCritical ? 1.75 : 1)
            context.fill(Path(ellipseIn: CGRect(x: from.x - dot / 2, y: from.y - dot / 2, width: dot, height: dot)), with: .color(arrival))
        }
        for target in targets {
            let box = CGRect(x: target.center * size.width - bell / 2, y: bottom - bell / 2, width: bell, height: bell)
            let color = target.isCritical ? TriageTheme.accent : TriageTheme.text
            guard target.pages > 0 else {
                context.fill(Path(ellipseIn: box), with: .color(TriageTheme.surface))
                context.stroke(Path(ellipseIn: box.insetBy(dx: 0.75, dy: 0.75)), with: .color(TriageTheme.slate), lineWidth: 1.5)
                continue
            }
            context.fill(Path(ellipseIn: box.insetBy(dx: -3, dy: -3)), with: .color(TriageTheme.surface))
            context.fill(Path(ellipseIn: box), with: .color(color))
            guard bell >= 20 else { continue }
            var icon = context.resolve(Image(systemName: "bell.fill"))
            icon.shading = .color(target.isCritical ? .white : TriageTheme.background)
            let scale = bell * 0.42 / max(icon.size.width, icon.size.height)
            let width = icon.size.width * scale, height = icon.size.height * scale
            context.draw(icon, in: CGRect(x: box.midX - width / 2, y: box.midY - height / 2, width: width, height: height))
        }
    }

    private func labels(_ targets: [Target]) -> some View {
        GeometryRow(shares: targets.map(\.width)) {
            ForEach(targets, id: \.group.id) { target in
                VStack(spacing: 2) {
                    Text((target.group.root.isEmpty ? target.group.title : target.group.root).breakable)
                        .font(.footnote.weight(.semibold)).foregroundStyle(target.isCritical ? TriageTheme.accentText : TriageTheme.text)
                        .lineLimit(3)
                    Text("\(ReplayCount.alerts(target.group.alertCount).unbreakable) · \(ReplayCount.pages(target.pages).unbreakable)")
                        .font(.caption).foregroundStyle(TriageTheme.textSecondary)
                }
                .multilineTextAlignment(.center)
                .padding(.horizontal, 4)
            }
        }
    }
}

/// Columns with given shares of the width, as tall as the tallest.
private struct GeometryRow: Layout {
    let shares: [CGFloat]

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        let height = zip(subviews, shares).map { $0.sizeThatFits(.init(width: width * $1, height: nil)).height }.max() ?? 0
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (subview, share) in zip(subviews, shares) {
            let width = bounds.width * share
            subview.place(at: CGPoint(x: x + width / 2, y: bounds.minY), anchor: .top, proposal: .init(width: width, height: nil))
            x += width
        }
    }
}

/// One dot per alert, wrapping like text.
struct ReplayDots: View {
    let alerts: [ReplayAlert]
    @ScaledMetric(relativeTo: .footnote) private var scaledDot = 7.0

    var body: some View {
        let dot = min(scaledDot, 12)
        FlowLayout(spacing: dot * 0.6) {
            ForEach(alerts.prefix(200)) { alert in
                Circle().fill(alert.arrivalSeverity.replayMark.opacity(alert.arrivalSeverity == .critical ? 1 : 0.7)).frame(width: dot, height: dot)
            }
        }
        .accessibilityHidden(true)
    }
}

private struct FlowLayout: Layout {
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(proposal.width ?? .infinity, subviews) { _, _ in }
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        _ = arrange(bounds.width, subviews) { subview, point in
            subview.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: .unspecified)
        }
    }

    private func arrange(_ width: CGFloat, _ subviews: Subviews, place: (LayoutSubview, CGPoint) -> Void) -> CGSize {
        var point = CGPoint.zero, row = 0.0, used = 0.0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if point.x > 0, point.x + size.width > width { point = CGPoint(x: 0, y: point.y + row + spacing); row = 0 }
            place(subview, point)
            point.x += size.width + spacing
            row = max(row, size.height)
            used = max(used, point.x - spacing)
        }
        return CGSize(width: used, height: point.y + row)
    }
}

/// A round marker with an icon: solid for a page, quiet for everything else.
struct ReplayNode: View {
    let symbol: String
    var tint = TriageTheme.slate
    var isSolid = false
    /// Before scaling with the text size.
    var size = 28.0
    @ScaledMetric(relativeTo: .subheadline) private var scale = 1.0

    static func width(_ size: Double, scale: Double) -> Double { size * min(scale, 1.5) }

    var body: some View {
        let width = Self.width(size, scale: scale)
        Image(systemName: symbol)
            .font(.system(size: width * 0.44, weight: .semibold))
            .foregroundStyle(isSolid ? (tint == TriageTheme.text ? TriageTheme.background : .white) : tint)
            .frame(width: width, height: width)
            .background(isSolid ? tint : tint.opacity(0.13), in: .circle)
            .background(TriageTheme.surface, in: .circle) // hides the line that runs behind it
            .accessibilityHidden(true)
    }
}

/// Text with a detail at its end, or below it when both don't fit.
struct ReplayTitleLine: View {
    let title: String
    let detail: String
    var weight = Font.Weight.semibold

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                heading.lineLimit(1)
                Spacer(minLength: 0)
                note.lineLimit(1)
            }
            VStack(alignment: .leading, spacing: 2) { heading; note }
        }
    }

    private var heading: some View {
        Text(title.breakable).font(.subheadline.weight(weight)).foregroundStyle(TriageTheme.text)
            .fixedSize(horizontal: false, vertical: true).accessibilityLabel(title)
    }
    private var note: some View { Text(detail).font(.footnote).monospacedDigit().foregroundStyle(TriageTheme.textSecondary) }
}

extension String {
    /// Lets `KubeletInstanceUnreachable` wrap between its words, instead of being hyphenated anywhere. For display only.
    var breakable: String { replacing(/([a-z0-9])([A-Z])/) { "\($0.output.1)\u{200B}\($0.output.2)" }.replacing("/", with: "/\u{200B}") }
    /// Keeps a number and its noun on one line.
    fileprivate var unbreakable: String { replacing(" ", with: "\u{A0}") }
}

/// Numbers with their noun. Polish has a form for 2 to 4 and another from 5.
enum ReplayCount {
    private enum Form { case one, few, many }

    private static func form(_ n: Int) -> Form {
        if n == 1 { return .one }
        guard Localization.locale.language.languageCode == .polish else { return .many }
        return (2...4).contains(n % 10) && !(12...14).contains(n % 100) ? .few : .many
    }

    static func alerts(_ n: Int) -> String {
        switch form(n) {
        case .one: L("1 alert")
        case .few: L("\(n) alerts [few]")
        case .many: L("\(n) alerts")
        }
    }

    static func pages(_ n: Int) -> String {
        switch form(n) {
        case .one: L("1 page")
        case .few: L("\(n) pages [few]")
        case .many: L("\(n) pages")
        }
    }

    static func incidents(_ n: Int) -> String {
        switch form(n) {
        case .one: L("1 incident")
        case .few: L("\(n) incidents [few]")
        case .many: L("\(n) incidents")
        }
    }
}
