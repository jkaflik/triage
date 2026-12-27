import Foundation
import TriageKit

/// Text for people. The key is the English wording, and every key needs a line in each `Localizable.strings`.
func L(_ key: String.LocalizationValue) -> String { Localization.string(key, in: .module) }
