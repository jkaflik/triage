import SwiftUI
import TriageKit

/// The app's mark: a queue sorted by urgency.
struct TriageMark: View {
    let size: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: size * 0.09) {
            ForEach([0.52, 0.36, 0.2], id: \.self) { width in
                Capsule().fill(.white.opacity(width == 0.52 ? 1 : width == 0.36 ? 0.8 : 0.6))
                    .frame(width: size * width, height: size * 0.105)
            }
        }
        .frame(width: size, height: size)
        .background(TriageTheme.accent, in: .rect(cornerRadius: size * 0.26, style: .continuous))
        .accessibilityHidden(true)
    }
}

/// Compact label with an icon, so meaning never depends on color alone.
struct Badge: View {
    let text: String
    var symbol: String?
    var tint: Color = TriageTheme.slate

    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).imageScale(.small) }
            Text(text)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(tint.opacity(0.11), in: .capsule)
        .fixedSize()
        .accessibilityElement(children: .combine)
    }
}

struct StatusBadge: View {
    let status: IncidentStatus
    var body: some View { Badge(text: status.label, symbol: status.symbol, tint: status.tint) }
}

struct SeverityBadge: View {
    let severity: IncidentSeverity
    var body: some View { Badge(text: severity.label, symbol: severity.symbol, tint: severity.tint) }
}

struct TestBadge: View {
    var body: some View { Badge(text: L("Test"), symbol: "flask.fill") }
}

/// `LIVE` breathes while the source still reports the condition. `QUIET` is still.
struct ActivityPill: View {
    let state: ActivityState
    /// Replaces the usual wording where "live" is not about an incident.
    var label: String?

    var body: some View {
        let isLive = state == .live
        HStack(spacing: 5) {
            PulsingDot(color: isLive ? TriageTheme.accentText : TriageTheme.textSecondary, isActive: isLive)
            Text(label ?? state.label).font(.caption2.weight(.bold)).tracking(0.6)
        }
        .foregroundStyle(isLive ? TriageTheme.accentText : TriageTheme.textSecondary)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label ?? (isLive ? L("Live, still happening") : L("Quiet, no recent activity")))
    }
}

struct PulsingDot: View {
    let color: Color
    let isActive: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 7, height: 7)
            .background {
                if isActive, !reduceMotion {
                    Circle()
                        .fill(color)
                        .phaseAnimator([false, true]) { dot, expanded in
                            dot.scaleEffect(expanded ? 2.4 : 1).opacity(expanded ? 0 : 0.45)
                        } animation: { expanded in
                            expanded ? .easeOut(duration: 1.6) : .linear(duration: 0.01)
                        }
                }
            }
    }
}

struct Card<Content: View>: View {
    var isUrgent = false
    var padding: CGFloat = 16
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: TriageTheme.cardRadius, style: .continuous)
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(isUrgent ? TriageTheme.accentWash : TriageTheme.surface, in: shape)
            .overlay(shape.strokeBorder(isUrgent ? TriageTheme.accentBorder : TriageTheme.border, lineWidth: 1))
    }
}

/// Relative time that keeps counting while it is on screen.
struct RelativeTime: View {
    let date: Date
    /// Text in front of the time, without the space between them.
    var prefix = ""
    var isCompact = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 10)) { timeline in
            // Clocks on phone and server differ slightly; never claim something happens in the future.
            let interval = min(0, date.timeIntervalSince(timeline.date))
            Text((prefix.isEmpty ? "" : prefix + " ") + (interval > -10 ? L("just now") : Self.format(isCompact).localizedString(fromTimeInterval: interval)))
        }
    }

    private static func format(_ isCompact: Bool) -> RelativeDateTimeFormatter {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = isCompact ? .abbreviated : .full
        return formatter
    }
}

struct SectionTitle: View {
    let title: String
    var detail: String?

    init(_ title: String, detail: String? = nil) {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.headline).foregroundStyle(TriageTheme.text)
            Spacer()
            if let detail { Text(detail).font(.subheadline).foregroundStyle(TriageTheme.textSecondary) }
        }
        .accessibilityAddTraits(.isHeader)
    }
}

/// The main action on a screen. Crimson means "respond now"; anything calmer uses `.triageNeutral`.
struct PrimaryButtonStyle: ButtonStyle {
    var fill = TriageTheme.accent
    var label = Color.white
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(label)
            .background(fill, in: .rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.82 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .animation(.snappy(duration: 0.18), value: configuration.isPressed)
            .contentShape(.rect)
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    var minHeight: CGFloat = 48
    var label = TriageTheme.text
    var fill = TriageTheme.surfaceRaised
    var border = Color.clear
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: TriageTheme.controlRadius, style: .continuous)
        configuration.label
            .font(.subheadline.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: minHeight)
            .foregroundStyle(label)
            .background(configuration.isPressed ? TriageTheme.border : fill, in: shape)
            .overlay(shape.strokeBorder(border, lineWidth: 1))
            .opacity(isEnabled ? 1 : 0.45)
            .contentShape(.rect)
    }
}

extension ButtonStyle where Self == PrimaryButtonStyle {
    static var triagePrimary: PrimaryButtonStyle { PrimaryButtonStyle() }
    static var triageNeutral: PrimaryButtonStyle { PrimaryButtonStyle(fill: TriageTheme.text, label: TriageTheme.background) }
}

extension ButtonStyle where Self == SecondaryButtonStyle {
    static var triageSecondary: SecondaryButtonStyle { SecondaryButtonStyle() }
    /// Acknowledge inside a list, where several may be visible at once.
    static var triageRespond: SecondaryButtonStyle {
        SecondaryButtonStyle(
            minHeight: 44, label: TriageTheme.accentText, fill: TriageTheme.surface, border: TriageTheme.accentBorder
        )
    }
}

/// Label that swaps its icon for a spinner while work is in flight, without changing size.
struct BusyLabel: View {
    let title: String
    let symbol: String
    let isBusy: Bool
    var tint: Color = .white

    var body: some View {
        HStack(spacing: 8) {
            ZStack {
                Image(systemName: symbol).opacity(isBusy ? 0 : 1)
                if isBusy { ProgressView().controlSize(.small).tint(tint) }
            }
            Text(title).lineLimit(1).minimumScaleFactor(0.8)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isBusy ? L("\(title), in progress") : title)
    }
}

/// Inline message for something that went wrong, placed where the user is looking.
struct Notice: View {
    let message: String
    var symbol = "exclamationmark.triangle.fill"
    var tint = TriageTheme.caution

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol).foregroundStyle(tint)
            Text(message).foregroundStyle(TriageTheme.text)
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(tint.opacity(0.1), in: .rect(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

extension View {
    func inlineNavigationTitle(_ title: String) -> some View {
        #if os(iOS)
        navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        #else
        navigationTitle(title)
        #endif
    }

    func triageNavigationBarVisibility(_ visibility: Visibility) -> some View {
        #if os(iOS)
        toolbar(visibility, for: .navigationBar)
        #else
        self
        #endif
    }

    /// Settings for fields holding addresses and tokens.
    func machineTextInput(isURL: Bool = false) -> some View {
        #if os(iOS)
        autocorrectionDisabled().textInputAutocapitalization(.never).keyboardType(isURL ? .URL : .asciiCapable)
        #else
        autocorrectionDisabled()
        #endif
    }
}
