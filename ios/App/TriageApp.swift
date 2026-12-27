import SwiftUI
import TriageUI

@main
struct TriageApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup {
            RootView(session: delegate.session)
        }
    }
}
