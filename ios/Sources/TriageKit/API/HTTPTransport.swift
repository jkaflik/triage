import Foundation

/// Response head plus a body delivered as it arrives.
public struct HTTPStream: Sendable {
    public enum Chunk: Hashable, Sendable {
        case data(Data)
        /// Start of the next part of a `multipart/x-mixed-replace` body. `URLSession` consumes the
        /// boundaries and part headers itself and reports only the declared length, if there is one.
        case partStart(length: Int?)

        var byteCount: Int { if case .data(let data) = self { data.count } else { 0 } }
    }

    public typealias Body = AsyncThrowingStream<Chunk, any Error>

    public let response: HTTPURLResponse
    public let body: Body

    public init(response: HTTPURLResponse, body: Body) {
        self.response = response
        self.body = body
    }
}

extension HTTPStream.Body {
    /// The same stream, calling `inspect` as each chunk is handed to the consumer.
    func inspecting(_ inspect: @escaping @Sendable (HTTPStream.Chunk) throws -> Void) -> HTTPStream.Body {
        let reader = Reader(self)
        return HTTPStream.Body(unfolding: {
            guard let chunk = try await reader.next() else { return nil }
            try inspect(chunk)
            return chunk
        })
    }

    /// Holds the iterator for the closure above. A stream has a single consumer, so calls never overlap.
    private final class Reader: @unchecked Sendable {
        private var iterator: HTTPStream.Body.Iterator
        init(_ body: HTTPStream.Body) { iterator = body.makeAsyncIterator() }
        func next() async throws -> HTTPStream.Chunk? { try await iterator.next() }
    }
}

/// The body grew past what the caller was prepared to hold in memory.
public struct ResponseTooLargeError: Error, Equatable, LocalizedError {
    public init() {}
    public var errorDescription: String? { L("The server sent more data than this app accepts.") }
}

/// What to do when a server answers with a redirect. A refused redirect is returned as the 3xx reply it is.
public enum RedirectPolicy: Hashable, Sendable {
    case sameOrigin
    case refuse
}

/// Seam between Triage clients and the network, replaceable in tests.
public protocol HTTPTransport: Sendable {
    /// Throws ``ResponseTooLargeError`` as soon as the body exceeds `maximumBytes`.
    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse)
    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream
}

extension HTTPTransport {
    public func data(for request: URLRequest, maximumBytes: Int) async throws -> (Data, HTTPURLResponse) {
        try await data(for: request, maximumBytes: maximumBytes, redirects: .sameOrigin)
    }

    public func stream(for request: URLRequest) async throws -> HTTPStream {
        try await stream(for: request, redirects: .sameOrigin)
    }
}

/// `URLSession` transport that never writes to disk and never follows a redirect to another origin,
/// so neither tokens nor camera media can leave the configured server.
public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(protocolClasses: [AnyClass]? = nil) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.waitsForConnectivity = false
        // Streams stay open indefinitely; each request sets its own idle timeout.
        configuration.timeoutIntervalForResource = 7 * 24 * 3600
        if let protocolClasses { configuration.protocolClasses = protocolClasses }
        session = URLSession(configuration: configuration)
    }

    public func data(
        for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy
    ) async throws -> (Data, HTTPURLResponse) {
        let stream = try await stream(for: request, redirects: redirects)
        // Leaving early drops the body, which cancels the download.
        guard stream.response.expectedContentLength <= Int64(maximumBytes) else { throw ResponseTooLargeError() }
        var data = Data()
        for try await case .data(let chunk) in stream.body {
            guard data.count + chunk.count <= maximumBytes else { throw ResponseTooLargeError() }
            data.append(chunk)
        }
        try Task.checkCancellation()
        return (data, stream.response)
    }

    public func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
        let task = session.dataTask(with: request)
        let delegate = StreamDelegate(redirects: redirects)
        task.delegate = delegate
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                delegate.start(continuation, task: task)
            }
        } onCancel: {
            task.cancel()
        }
    }
}

/// Bridges delegate callbacks to `HTTPStream`. All mutable state is guarded by `lock`.
private final class StreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    /// Bytes received but not yet read. A consumer this far behind is not coming back.
    private static let maximumBacklog = 12 * 1024 * 1024

    private let redirects: RedirectPolicy
    private let lock = NSLock()
    private var head: CheckedContinuation<HTTPStream, any Error>?
    private var body: HTTPStream.Body.Continuation?
    private var backlog = 0

    init(redirects: RedirectPolicy) { self.redirects = redirects }

    func start(_ continuation: CheckedContinuation<HTTPStream, any Error>, task: URLSessionDataTask) {
        lock.withLock { head = continuation }
        task.resume()
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard redirects == .sameOrigin, let from = task.originalRequest?.url, let to = request.url,
              ServerConfiguration.origin(from) == ServerConfiguration.origin(to)
        else { return completionHandler(nil) }
        completionHandler(request)
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let (waiting, open) = lock.withLock {
            defer { head = nil }
            return (head, body)
        }
        guard let waiting else {
            // Every part of a multipart body announces itself with another response.
            let length = response.expectedContentLength
            open?.yield(.partStart(length: length > 0 ? Int(length) : nil))
            return completionHandler(.allow)
        }
        guard let http = response as? HTTPURLResponse else {
            waiting.resume(throwing: URLError(.badServerResponse))
            return completionHandler(.cancel)
        }
        let (stream, continuation) = HTTPStream.Body.makeStream()
        continuation.onTermination = { _ in dataTask.cancel() }
        lock.withLock { body = continuation }
        completionHandler(.allow)
        waiting.resume(returning: HTTPStream(response: http, body: stream.inspecting { [weak self] chunk in
            self?.consumed(chunk)
        }))
    }

    private func consumed(_ chunk: HTTPStream.Chunk) { lock.withLock { backlog -= chunk.byteCount } }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let (open, isOverflowing) = lock.withLock {
            backlog += data.count
            return (body, backlog > Self.maximumBacklog)
        }
        guard !isOverflowing else {
            open?.finish(throwing: ResponseTooLargeError())
            return dataTask.cancel()
        }
        open?.yield(.data(data))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let (waiting, open) = lock.withLock {
            defer { head = nil; body = nil }
            return (head, body)
        }
        waiting?.resume(throwing: error ?? URLError(.badServerResponse))
        open?.finish(throwing: error)
    }
}
