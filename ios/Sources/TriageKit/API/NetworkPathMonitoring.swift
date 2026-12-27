import Foundation
import Network

public enum NetworkPathStatus: Hashable, Sendable {
    /// iOS has a way to send something. Whether anybody answers is another matter.
    case satisfied
    /// This phone is not connected to anything.
    case unsatisfied
}

/// Tells whether this phone has a network at all, replaceable in tests.
public protocol NetworkPathMonitoring: Sendable {
    /// The current status, and then every change until the consumer stops.
    func updates() -> AsyncStream<NetworkPathStatus>
}

extension NetworkPathMonitoring {
    /// `nil` if cancelled before it was known.
    public func currentStatus() async -> NetworkPathStatus? {
        for await status in updates() { return status }
        return nil
    }
}

/// `NWPathMonitor` behind ``NetworkPathMonitoring``.
public struct LiveNetworkPathMonitor: NetworkPathMonitoring {
    public init() {}

    public func updates() -> AsyncStream<NetworkPathStatus> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { path in
                // `requiresConnection` means that sending something would bring the connection up.
                continuation.yield(path.status == .unsatisfied ? .unsatisfied : .satisfied)
            }
            continuation.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "triage.network-path"))
        }
    }
}
