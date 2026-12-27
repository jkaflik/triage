import Foundation

/// Carries the requests of one signed-in session and stops all of them when that session ends.
///
/// After ``invalidate()`` every running and future request fails with `CancellationError`, so late answers
/// from a server the user has left cannot reach the app.
public final class SessionTransport: HTTPTransport, @unchecked Sendable {
    private let base: any HTTPTransport
    private let lock = NSLock()
    private var isInvalid = false
    private var running: [UUID: @Sendable () -> Void] = [:]

    public init(_ base: any HTTPTransport) { self.base = base }

    public func invalidate() {
        let cancels = lock.withLock {
            defer { running = [:] }
            isInvalid = true
            return Array(running.values)
        }
        cancels.forEach { $0() }
    }

    public func data(
        for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy
    ) async throws -> (Data, HTTPURLResponse) {
        try await tracked { [base] in try await base.data(for: request, maximumBytes: maximumBytes, redirects: redirects) }
    }

    public func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
        let stream = try await tracked { [base] in try await base.stream(for: request, redirects: redirects) }
        return HTTPStream(response: stream.response, body: stream.body.inspecting { [weak self] _ in try self?.checkValid() })
    }

    private func checkValid() throws {
        if lock.withLock({ isInvalid }) { throw CancellationError() }
    }

    private func tracked<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        let id = UUID()
        let started: Task<T, any Error>? = lock.withLock {
            guard !isInvalid else { return nil }
            let task = Task { try await work() }
            running[id] = { task.cancel() }
            return task
        }
        guard let started else { throw CancellationError() }
        defer { lock.withLock { running[id] = nil } }
        do {
            let result = try await withTaskCancellationHandler { try await started.value } onCancel: { started.cancel() }
            try checkValid()
            return result
        } catch {
            try checkValid()
            throw error
        }
    }
}
