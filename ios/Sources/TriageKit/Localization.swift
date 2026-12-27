import Foundation

/// The language this package speaks: the one iOS picked for the app.
public enum Localization {
    /// The languages with a `Localizable.strings` in every target.
    public static let supported = ["en", "pl"]

    /// Forces one of ``supported``, for tests and previews. `nil` follows the system.
    @TaskLocal public static var override: String?

    /// For numbers and durations inside translated text, so that a sentence never mixes two languages.
    public static var locale: Locale {
        Locale(identifier: override ?? Bundle.module.preferredLocalizations.first ?? "en")
    }

    /// - Parameter bundle: The resource bundle of the calling module.
    public static func string(_ key: String.LocalizationValue, in bundle: Bundle) -> String {
        guard let language = override, let path = bundle.path(forResource: language, ofType: "lproj"),
              let translations = Bundle(path: path)
        else { return String(localized: key, bundle: bundle) }
        return String(localized: key, bundle: translations, locale: Locale(identifier: language))
    }
}

/// Text for people. The key is the English wording, and every key needs a line in each `Localizable.strings`.
func L(_ key: String.LocalizationValue) -> String { Localization.string(key, in: .module) }
