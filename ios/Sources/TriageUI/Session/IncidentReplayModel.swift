import Foundation
import Observation
import TriageKit

/// Loads replays for the screen that shows them.
///
/// Deliberately knows neither `IncidentStore` nor Live Activities, so a simulated incident can never reach the
/// real list, the Lock Screen, or a badge.
@MainActor @Observable
final class IncidentReplayModel {
    struct Selection: Hashable {
        var scenario: ReplayScenario = .history
        /// Counts for history only.
        var period: ReplayPeriod = .day
    }

    var selection = Selection() {
        // Numbers of one scenario must never stand under the name of another.
        didSet { if selection != oldValue { (replay, error, remedy) = (nil, nil, .retry) } }
    }
    /// What can still help after ``error``.
    enum Remedy: Hashable { case retry, signIn, none }

    private(set) var replay: IncidentReplay?
    private(set) var error: String?
    private(set) var remedy = Remedy.retry
    private(set) var isLoading = false

    private let api: TriageAPIClient
    /// Only the latest request may change anything.
    @ObservationIgnored private var attempt = 0

    init(api: TriageAPIClient) {
        // Seven days of alerts take longer than the requests a responder waits for.
        self.api = api.with(retry: .background, timeout: 30)
    }

    func load() async {
        attempt += 1
        let current = attempt, wanted = selection
        isLoading = true
        defer { if current == attempt { isLoading = false } }
        do {
            let result = try await api.replayIntelligence(wanted.scenario, period: wanted.period)
            guard current == attempt, wanted == selection else { return }
            (replay, error) = (result, nil)
        } catch {
            guard current == attempt, wanted == selection, !(error is CancellationError) else { return }
            let failure = error as? TriageAPIError
            remedy = switch failure {
            case .unauthenticated?: .signIn
            // The same question gets the same answer.
            case .server(403, _, _)?: .none
            default: failure?.isUnsupportedOperation == true ? .none : .retry
            }
            self.error = failure?.isUnsupportedOperation == true
                ? L("This server doesn’t support replays yet.") : error.localizedDescription
        }
    }
}
