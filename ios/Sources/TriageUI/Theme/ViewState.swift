import SwiftUI

/// SwiftUI's `State` property wrapper under a name of its own.
///
/// Since the 27 SDKs `@State` resolves to a macro whose plugin ships only with full Xcode. The alias
/// always resolves to the wrapper type, so `swift build` and `swift test` also work with the Command Line
/// Tools alone.
typealias ViewState<Value> = SwiftUI.State<Value>
