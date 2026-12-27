import SwiftUI
import TriageKit

/// Design tokens.
///
/// Crimson is reserved for one thing: "a person must act". Everything else sits on warm neutrals, so an
/// open incident stands out without the interface shouting.
public enum TriageTheme {
    // MARK: Color

    /// Filled controls that carry white text.
    public static let accent = Color(light: 0x9F1D2C, dark: 0xA92A39)
    /// Crimson for text and icons, lightened in dark mode to stay readable.
    public static let accentText = Color(light: 0x9F1D2C, dark: 0xF0858F)
    /// Quiet wash behind something that needs a response.
    public static let accentWash = Color(light: 0xFBF1F0, dark: 0x2A1A1B)
    public static let accentBorder = Color(light: 0xEBCFCF, dark: 0x4F2A2D)

    public static let background = Color(light: 0xFAF8F5, dark: 0x131110)
    public static let surface = Color(light: 0xFFFFFF, dark: 0x1D1A18)
    public static let surfaceRaised = Color(light: 0xF3EFEA, dark: 0x2A2624)
    public static let border = Color(light: 0xE8E2DB, dark: 0x342F2C)
    public static let text = Color(light: 0x211C19, dark: 0xF4EFEA)
    public static let textSecondary = Color(light: 0x655C55, dark: 0xB1A79F)

    public static let positive = Color(light: 0x2F6B4A, dark: 0x86C3A0)
    public static let caution = Color(light: 0x8A5A0B, dark: 0xE0B266)
    public static let orange = Color(light: 0xA8470F, dark: 0xEE9C6A)
    public static let slate = Color(light: 0x4F5B66, dark: 0xA9B6C2)

    // MARK: Metrics

    public static let cardRadius: CGFloat = 16
    public static let controlRadius: CGFloat = 13
    public static let gutter: CGFloat = 16
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        #if canImport(UIKit)
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
        #else
        self.init(nsColor: NSColor(name: nil) {
            $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? NSColor(hex: dark) : NSColor(hex: light)
        })
        #endif
    }
}

#if canImport(UIKit)
import UIKit
private typealias PlatformColor = UIColor
#else
import AppKit
private typealias PlatformColor = NSColor
#endif

extension PlatformColor {
    fileprivate convenience init(hex: UInt32) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: 1
        )
    }
}

// MARK: - Meaning to appearance

extension IncidentSeverity {
    var label: String {
        switch self {
        case .critical: L("Critical")
        case .high: L("High")
        case .warning: L("Warning")
        case .info: L("Info")
        case .unknown: L("Unrated")
        }
    }

    var symbol: String {
        switch self {
        case .critical: "exclamationmark.octagon.fill"
        case .high: "exclamationmark.triangle.fill"
        case .warning: "exclamationmark.circle.fill"
        case .info: "info.circle.fill"
        case .unknown: "questionmark.circle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .critical: TriageTheme.accentText
        case .high: TriageTheme.orange
        case .warning: TriageTheme.caution
        case .info, .unknown: TriageTheme.slate
        }
    }
}

extension IncidentStatus {
    var label: String {
        switch self {
        case .new: L("Needs response")
        case .acked: L("Acknowledged")
        case .resolved: L("Resolved")
        case .falseAlarm: L("False alarm")
        case .autoSuppressed: L("Suppressed")
        case .unknown: L("Unknown status")
        }
    }

    var symbol: String {
        switch self {
        case .new: "bell.badge.fill"
        case .acked: "person.fill.checkmark"
        case .resolved: "checkmark.circle.fill"
        case .falseAlarm: "bell.slash.fill"
        case .autoSuppressed: "moon.zzz.fill"
        case .unknown: "questionmark.circle"
        }
    }

    var tint: Color {
        switch self {
        case .new: TriageTheme.accentText
        case .acked: TriageTheme.caution
        case .resolved: TriageTheme.positive
        case .falseAlarm, .autoSuppressed, .unknown: TriageTheme.slate
        }
    }
}

extension ActivityState {
    var label: String {
        switch self {
        case .live: L("LIVE")
        case .quiet: L("QUIET")
        case .unknown: "—"
        }
    }
}

extension ChannelKind {
    var label: String {
        switch self {
        case .iosPush: L("Push")
        case .iosCritical: L("Critical alert")
        case .hardwareSms: "SMS"
        case .unknown: L("Message")
        }
    }

    var symbol: String {
        switch self {
        case .iosPush: "bell.fill"
        case .iosCritical: "bell.and.waves.left.and.right.fill"
        case .hardwareSms: "message.fill"
        case .unknown: "paperplane.fill"
        }
    }
}

extension DeliveryStatus {
    var label: String {
        switch self {
        case .pending: L("Pending")
        case .sent: L("Sent")
        case .failed: L("Failed")
        case .skippedDryRun: L("Dry run")
        case .cancelled: L("Cancelled")
        case .unknown: L("Unknown")
        }
    }

    var tint: Color {
        switch self {
        case .sent: TriageTheme.positive
        case .failed: TriageTheme.accentText
        case .pending: TriageTheme.caution
        case .skippedDryRun, .cancelled, .unknown: TriageTheme.slate
        }
    }
}

extension Incident {
    var sourceLabel: String { sourceType.prefix(1).uppercased() + sourceType.dropFirst() }

    var sourceSymbol: String {
        switch sourceType {
        case "frigate": "video.fill"
        case "alertmanager": "server.rack"
        default: "dot.radiowaves.left.and.right"
        }
    }
}
