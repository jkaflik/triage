import Foundation

/// Where to ask the external Watchdog about this server, from `GET /api/auth/me`.
///
/// It is needed exactly when the server cannot be asked anymore, so it is stored with the session.
public struct WatchdogConfig: Codable, Hashable, Sendable {
    public var publicURL: String
    public var instanceID: String
    /// Read-only token for the status route. Empty when the route is open.
    public var statusToken: String

    enum CodingKeys: String, CodingKey {
        case publicURL = "public_url"
        case instanceID = "instance_id"
        case statusToken = "status_token"
    }

    public init(publicURL: String, instanceID: String = "", statusToken: String = "") {
        self.publicURL = publicURL
        self.instanceID = instanceID
        self.statusToken = statusToken
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        publicURL = try c.decode(String.self, forKey: .publicURL)
        instanceID = try c.value(.instanceID, default: "")
        statusToken = try c.value(.statusToken, default: "")
    }
}

/// The Watchdog's verdict on the Triage server.
public enum WatchdogHealth: String, TriageWireEnum {
    case healthy
    /// Heartbeats have stopped.
    case alerting
    /// No heartbeat has ever arrived, so there is nothing to judge.
    case waiting
    case unknown
}

/// Reply of the Watchdog's `GET /v1/status`.
public struct WatchdogStatus: Codable, Hashable, Sendable {
    public var status: WatchdogHealth
    public var monitorState: String
    /// Empty if the Watchdog did not say. ``WatchdogClient`` accepts that only if none is expected.
    public var instanceID: String
    /// `nil` before the first heartbeat.
    public var lastHeartbeatUnix: Int64?
    /// As measured by the Watchdog, so the phone's clock does not matter. `nil` before the first heartbeat.
    public var secondsSinceHeartbeat: Int?
    public var timeoutSec: Int

    enum CodingKeys: String, CodingKey {
        case status
        case monitorState = "monitor_state"
        case instanceID = "instance_id"
        case lastHeartbeatUnix = "last_heartbeat_unix"
        case secondsSinceHeartbeat = "seconds_since_heartbeat"
        case timeoutSec = "timeout_sec"
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = try c.decode(WatchdogHealth.self, forKey: .status)
        monitorState = try c.value(.monitorState, default: "")
        instanceID = try c.value(.instanceID, default: "")
        timeoutSec = try c.value(.timeoutSec, default: 0)
        let last = try c.decodeIfPresent(Int64.self, forKey: .lastHeartbeatUnix) ?? 0
        let isHeard = last > 0 && status != .waiting
        lastHeartbeatUnix = isHeard ? last : nil
        secondsSinceHeartbeat = isHeard ? try c.decodeIfPresent(Int.self, forKey: .secondsSinceHeartbeat).map { max(0, $0) } : nil
    }
}
