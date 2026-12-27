/// The time for a lock-screen action, from the tap until iOS is told that the app is done.
///
/// One deadline covers everything in between. Part of it is set aside for reporting a failure, because an action
/// that fails silently looks like one that worked. All of it is well inside the 30 seconds after which iOS ends
/// the app.
public struct BackgroundBudget: Sendable {
    private let deadline: ContinuousClock.Instant
    private let reserve: Duration

    /// Starts now.
    public init(total: Duration = .seconds(15), reserve: Duration = .seconds(2)) {
        deadline = .now + total
        self.reserve = reserve
    }

    var remaining: Duration { max(.zero, deadline - .now) }
    /// What is left for the action itself.
    var forAction: Duration { max(.zero, remaining - reserve) }
}
