import Foundation
import Testing
@testable import TriageKit

@Suite struct LocalizationTests {
    private static let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    /// Every folder with translations, and the sources that use them.
    private static let targets = [
        (strings: "Sources/TriageKit/Resources", table: "Localizable", sources: "Sources/TriageKit"),
        (strings: "Sources/TriageUI/Resources", table: "Localizable", sources: "Sources/TriageUI"),
        (strings: "App/Shared/Resources", table: "Localizable", sources: nil),
        (strings: "App/Resources", table: "InfoPlist", sources: nil),
    ] as [(strings: String, table: String, sources: String?)]

    private static func strings(_ target: (strings: String, table: String, sources: String?), _ language: String) throws -> [String: String] {
        let url = root.appending(path: "\(target.strings)/\(language).lproj/\(target.table).strings")
        return try #require(try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: String])
    }

    /// `%1$@ … %lld` becomes `["@", "lld"]`, in argument order.
    private static func placeholders(_ text: String) -> [String] {
        text.matches(of: /%(?:(\d)\$)?(@|lld)/).enumerated()
            .map { (Int($1.output.1 ?? "") ?? $0 + 1, String($1.output.2)) }
            .sorted { $0.0 < $1.0 }.map(\.1)
    }

    @Test func everyLanguageHasTheSameKeysAndPlaceholders() throws {
        #expect(Localization.supported == ["en", "pl"])
        for target in Self.targets {
            let english = try Self.strings(target, "en"), polish = try Self.strings(target, "pl")
            #expect(!english.isEmpty)
            #expect(Set(english.keys).symmetricDifference(polish.keys).isEmpty, "\(target.strings)")
            for (key, value) in english {
                let expected = target.table == "Localizable" ? Self.placeholders(key) : []
                #expect(Self.placeholders(value) == expected, "en: \(key)")
                #expect(Self.placeholders(polish[key] ?? "") == expected, "pl: \(key)")
                #expect(!value.contains("["), "A context note must not be shown: \(key)")
            }
        }
    }

    /// A missing translation falls back to its key without any warning, so compare with the source code.
    @Test func everyTextInTheCodeIsTranslatedAndEveryTranslationIsUsed() throws {
        for target in Self.targets {
            guard let sources = target.sources else { continue }
            var used: Set<String> = []
            let files = FileManager.default.enumerator(at: Self.root.appending(path: sources), includingPropertiesForKeys: nil)
            for case let file as URL in files ?? .init() where file.pathExtension == "swift" {
                used.formUnion(Self.keys(in: try String(contentsOf: file, encoding: .utf8)))
            }
            let known = Set(try Self.strings(target, "en").keys.map { $0.replacing(/%(@|lld)/, with: "%") })
            #expect(used.subtracting(known).isEmpty, "not translated in \(sources)")
            #expect(known.subtracting(used).isEmpty, "unused in \(sources)")
        }
    }

    /// The literals passed to `L(…)`, with every interpolation reduced to `%`.
    private static func keys(in source: String) -> [String] {
        source.ranges(of: "L(\"").map { start in
            var key = "", depth = 0, rest = source[start.upperBound...]
            while let character = rest.popFirst() {
                if depth > 0 {
                    if character == "(" { depth += 1 } else if character == ")" { depth -= 1 }
                } else if character == "\\", rest.first == "(" {
                    rest.removeFirst()
                    depth = 1
                    key += "%"
                } else if character == "\"" { break } else { key.append(character) }
            }
            return key
        }
    }

    @Test(.language("pl")) func speaksPolish() {
        #expect(TriageNotificationContract.Action.allCases.map(\.title) == ["Potwierdź", "Fałszywy alarm", "Wycisz na 2 godz."])
        #expect(NotificationActionDispatcher.Failure.unconfirmed.title(for: .ack) == "Działanie „Potwierdź” bez potwierdzenia")
        #expect(TriageAPIError.server(status: 500, code: "", message: "").localizedDescription == "Serwer zwrócił błąd (500).")
        #expect(SilenceDuration.twoHours.label == "2 godziny")
        #expect(TriageNotificationContract.Action.ack.rawValue == "ACTION_ACK") // the wire format speaks no language
    }

    @Test(.language("en")) func speaksEnglish() {
        #expect(TriageNotificationContract.Action.allCases.map(\.title) == ["Acknowledge", "False alarm", "Silence 2h"])
        #expect(NotificationActionDispatcher.Failure.unconfirmed.title(for: .ack) == "“Acknowledge” isn’t confirmed")
        #expect(TriageAPIError.server(status: 500, code: "", message: "").localizedDescription == "The server replied with an error (500).")
    }

    @Test func failuresAreWordedInEveryLanguage() {
        for language in Localization.supported {
            Localization.$override.withValue(language) {
                let messages = NotificationActionDispatcher.Failure.allCases.map(\.message)
                #expect(Set(messages).count == messages.count)
            }
        }
    }
}
