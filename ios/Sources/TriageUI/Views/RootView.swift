import SwiftUI
import TriageKit

/// Entry point of the interface: onboarding until this phone can be paged, incidents after that.
public struct RootView: View {
    @Bindable private var session: TriageSession
    @Environment(\.scenePhase) private var scenePhase

    public init(session: TriageSession) { self.session = session }

    public var body: some View {
        Group {
            if let connected = session.connected, session.isSetUp {
                NavigationStack(path: $session.path) {
                    IncidentListView(session: session, store: connected.store, push: connected.push, health: connected.health)
                        .navigationDestination(for: String.self) { id in
                            IncidentDetailView(incidentID: id, store: connected.store)
                        }
                }
            } else {
                OnboardingView(session: session)
            }
        }
        .tint(TriageTheme.accentText)
        .task(id: TaskID(
            isActive: scenePhase == .active, api: session.connected.map { ObjectIdentifier($0.store) },
            restarts: session.connected?.store.restarts ?? 0
        )) {
            // Streams only run in the foreground; pushes cover the rest.
            guard scenePhase == .active else { return }
            session.restore()
            await session.runWhileActive()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { session.scheduleBackgroundHealthCheck() }
        }
        .onOpenURL { session.open($0) }
    }

    private struct TaskID: Hashable {
        let isActive: Bool
        let api: ObjectIdentifier?
        let restarts: Int
    }
}
