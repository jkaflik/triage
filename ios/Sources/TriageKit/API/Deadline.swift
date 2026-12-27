import Foundation

public struct DeadlineExceededError: Error, Equatable {}

/// Returns the result of `work`, or throws ``DeadlineExceededError`` once `limit` has passed.
///
/// Unlike a task group this does not wait for `work` to notice its cancellation, so the caller gets control
/// back on time even if something underneath is stuck.
public func withDeadline<T: Sendable>(
    _ limit: Duration, _ work: @escaping @Sendable () async throws -> T
) async throws -> T {
    let (results, continuation) = AsyncThrowingStream<T, any Error>.makeStream()
    let worker = Task {
        do {
            continuation.yield(try await work())
            continuation.finish()
        } catch { continuation.finish(throwing: error) }
    }
    let timer = Task {
        try await Task.sleep(for: limit)
        continuation.finish(throwing: DeadlineExceededError())
    }
    defer {
        worker.cancel()
        timer.cancel()
    }
    for try await result in results { return result }
    throw CancellationError()
}
