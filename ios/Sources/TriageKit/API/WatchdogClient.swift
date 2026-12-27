import Foundation

/// Asks the external Watchdog whether it still hears from the Triage server.
///
/// The Watchdog is another machine, run by whoever runs the server. It gets its own read-only token and never
/// the user's sign-in.
public struct WatchdogClient: Sendable {
    public let config: WatchdogConfig
    private let server: ServerConfiguration
    private let transport: any HTTPTransport
    private let timeout: TimeInterval

    /// Throws ``ServerConfiguration/ValidationError`` unless the address uses HTTPS. The same exception for this
    /// very machine applies as for servers.
    public init(
        config: WatchdogConfig, transport: any HTTPTransport, allowInsecureLoopbackHTTP: Bool = false,
        timeout: TimeInterval = 6
    ) throws {
        self.config = config
        server = try ServerConfiguration(userInput: config.publicURL, allowInsecureLoopbackHTTP: allowInsecureLoopbackHTTP)
        self.transport = transport
        self.timeout = timeout
    }

    public func fetchStatus() async throws -> WatchdogStatus {
        var request = URLRequest(url: server.url(path: ["v1", "status"]), timeoutInterval: timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !config.statusToken.isEmpty {
            request.setValue("Bearer \(config.statusToken)", forHTTPHeaderField: "Authorization")
        }
        let data = try await TriageAPIClient.probe(request, using: transport, timeout: timeout)
        let status: WatchdogStatus
        do { status = try JSONDecoder().decode(WatchdogStatus.self, from: data) } catch {
            throw TriageAPIError.invalidResponse(String(describing: error))
        }
        // What it says about another server is no news about this one, and neither is an answer that leaves open
        // which one it means.
        guard config.instanceID.isEmpty || status.instanceID == config.instanceID else {
            throw TriageAPIError.invalidResponse("watchdog instance “\(status.instanceID)”")
        }
        return status
    }
}
