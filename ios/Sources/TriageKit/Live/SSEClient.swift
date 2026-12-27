import Foundation

public enum SSEUpdate: Hashable, Sendable {
    case connecting
    /// The first bytes arrived. `URLSession` withholds the response head until then, which takes up to one
    /// heartbeat interval. Events missed while disconnected are not replayed, so refetch now.
    case connected
    /// Proof that the stream still delivers. Nothing has changed.
    case heartbeat
    case event(TriageLiveEvent)
    /// Updates arrived faster than they were read, and the oldest were dropped. Refetch now.
    case overflowed
    case disconnected(retryIn: Duration)
    /// The session is no longer accepted (401). The sequence ends after this.
    case unauthenticated
    /// The account may not read incidents (403). The sequence ends after this.
    case forbidden
}

/// Exponential backoff with full jitter on the upper half, so many phones never reconnect in lockstep.
public struct SSEBackoff: Sendable {
    public var base: Duration
    public var maximum: Duration
    private let jitter: @Sendable () -> Double

    public init(
        base: Duration = .seconds(1), maximum: Duration = .seconds(30),
        jitter: @escaping @Sendable () -> Double = { .random(in: 0...1) }
    ) {
        self.base = base
        self.maximum = maximum
        self.jitter = jitter
    }

    /// `attempt` counts consecutive failures, starting at 0.
    public func delay(attempt: Int, serverRetry: Duration? = nil) -> Duration {
        let ceiling = min(maximum, (serverRetry ?? base) * (1 << min(attempt, 10)))
        return ceiling * (0.5 + 0.5 * jitter())
    }
}

/// Self-healing subscription to `GET /events`.
public struct SSEClient: Sendable {
    private let api: TriageAPIClient
    private let backoff: SSEBackoff
    private let idleTimeout: TimeInterval

    /// - Parameter idleTimeout: The server sends a heartbeat every 15 seconds. A stream that misses three in
    ///   a row is dead, even if the connection was never reset.
    public init(api: TriageAPIClient, backoff: SSEBackoff = SSEBackoff(), idleTimeout: TimeInterval = 45) {
        self.api = api
        self.backoff = backoff
        self.idleTimeout = idleTimeout
    }

    /// The most updates kept for a consumer that is busy.
    static let maximumBacklog = 64

    /// Runs until the consumer stops iterating or the session is rejected.
    ///
    /// The newest updates win, so the end of the session is always reported. After every loss there is an
    /// ``SSEUpdate/overflowed`` still to be read.
    public func updates() -> AsyncStream<SSEUpdate> {
        AsyncStream(bufferingPolicy: .bufferingNewest(Self.maximumBacklog)) { continuation in
            let task = Task {
                // Losses happen only while the backlog is full, and always at its old end. A report still in it
                // is therefore read later than anything lost, and covers that too.
                var sinceReport = Self.maximumBacklog
                await run { update in
                    sinceReport += 1
                    guard case .dropped = continuation.yield(update), sinceReport >= Self.maximumBacklog else { return }
                    continuation.yield(.overflowed)
                    sinceReport = 0
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func run(_ emit: (SSEUpdate) -> Void) async {
        var lastEventID = ""
        var serverRetry: Duration?
        var failures = 0

        while !Task.isCancelled {
            emit(.connecting)
            var parser = SSEParser(lastEventID: lastEventID)
            do {
                let headers = lastEventID.isEmpty ? [:] : ["Last-Event-ID": lastEventID]
                let stream = try await api.openStream(
                    api.server.url(path: ["events"]), accept: "text/event-stream",
                    idleTimeout: idleTimeout, headers: headers
                )
                guard stream.response.statusCode == 200 else {
                    throw TriageAPIError.server(status: stream.response.statusCode, code: "", message: "")
                }
                emit(.connected)
                for try await case .data(let chunk) in stream.body {
                    for frame in try parser.feed(chunk) {
                        failures = 0 // only a delivered frame proves the stream healthy
                        emit(frame.event == "heartbeat" ? .heartbeat : .event(TriageLiveEvent(frame: frame)))
                    }
                    lastEventID = parser.lastEventID
                    serverRetry = parser.retryDelay ?? serverRetry
                }
            } catch TriageAPIError.unauthenticated {
                return emit(.unauthenticated)
            } catch TriageAPIError.server(403, _, _) {
                return emit(.forbidden)
            } catch is CancellationError {
                return
            } catch {
                // Handled below together with an orderly close. That includes an oversized event: whatever it
                // said is refetched when the next connection reports `connected`.
            }
            if Task.isCancelled { return }
            let delay = backoff.delay(attempt: failures, serverRetry: serverRetry)
            failures += 1
            emit(.disconnected(retryIn: delay))
            try? await Task.sleep(for: delay)
        }
    }
}
