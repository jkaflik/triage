import Foundation

/// Cleans text that comes from alert sources before it is shown where anyone can read it.
public enum DisplayText {
    /// One line without links, control characters, or invisible formatting, cut to `limit` characters.
    public static func sanitize(_ text: String, limit: Int, fallback: String = "") -> String {
        // Cut first: nothing past this point could survive, and matching stays cheap on hostile input.
        var scalars = String.UnicodeScalarView()
        for scalar in text.unicodeScalars.prefix(limit * 8) {
            switch scalar.properties.generalCategory {
            case .control, .lineSeparator, .paragraphSeparator: scalars.append(" ")
            // Bidirectional overrides and zero-width characters can disguise text. The joiner builds emoji.
            case .format where scalar != "\u{200D}", .privateUse, .unassigned: continue
            default: scalars.append(scalar)
            }
        }
        let line = String(scalars)
            .replacingOccurrences(of: #"\b(?:[a-z][a-z0-9+.-]{0,30}://|www\.|data:|mailto:)\S*"#, with: " ", options: [.regularExpression, .caseInsensitive])
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if line.isEmpty { return fallback }
        return line.count <= limit ? line : line.prefix(limit - 1).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// Human-readable source name for headers and lists.
    public static func sourceLabel(for sourceType: String) -> String {
        switch sourceType {
        case "frigate": "Frigate"
        case "alertmanager": "Alertmanager"
        case "clickhouse": "ClickHouse"
        default: sourceType.prefix(1).uppercased() + sourceType.dropFirst()
        }
    }

    /// SF Symbol name for an incident's alert source.
    public static func sourceSymbol(for sourceType: String) -> String {
        switch sourceType {
        case "frigate": "video.fill"
        case "alertmanager": "server.rack"
        case "clickhouse": "cylinder.split.1x2"
        default: "dot.radiowaves.left.and.right"
        }
    }
}
