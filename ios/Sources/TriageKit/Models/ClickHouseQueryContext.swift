import Foundation

/// One column of a ClickHouse query result.
public struct ClickHouseColumn: Codable, Hashable, Sendable, Identifiable {
    public var name: String
    public var type: String

    public var id: String { name }

    enum CodingKeys: String, CodingKey {
        case name, type
    }

    public init(name: String, type: String = "") {
        self.name = name
        self.type = type
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.value(.name, default: "")
        type = try c.value(.type, default: "")
    }
}

/// Whether these query results came from the incident's stored snapshot or a live query.
public enum ClickHouseContextMode: String, Codable, Hashable, Sendable {
    case snapshot
    case live
}

/// Payload from `GET /api/incidents/{id}/clickhouse`.
public struct ClickHouseIncidentContext: Codable, Hashable, Sendable {
    public var incidentID: String
    public var sourceID: String
    public var queryID: String
    public var queryName: String
    public var database: String
    public var sql: String
    public var evalMode: String
    public var thresholdOp: String
    public var thresholdValue: Double
    public var valueColumn: String
    public var mode: ClickHouseContextMode
    public var fetchedAtMs: Int64
    public var durationMs: Int64
    public var rowCount: Int
    public var truncated: Bool
    public var columns: [ClickHouseColumn]
    public var rows: [[String]]
    public var error: String

    enum CodingKeys: String, CodingKey {
        case database, sql, mode, truncated, columns, rows, error
        case incidentID = "incident_id"
        case sourceID = "source_id"
        case queryID = "query_id"
        case queryName = "query_name"
        case evalMode = "eval_mode"
        case thresholdOp = "threshold_op"
        case thresholdValue = "threshold_value"
        case valueColumn = "value_column"
        case fetchedAtMs = "fetched_at_ms"
        case durationMs = "duration_ms"
        case rowCount = "row_count"
    }

    public init(
        incidentID: String = "",
        sourceID: String = "",
        queryID: String = "",
        queryName: String = "",
        database: String = "",
        sql: String = "",
        evalMode: String = "rows",
        thresholdOp: String = ">",
        thresholdValue: Double = 0,
        valueColumn: String = "",
        mode: ClickHouseContextMode = .snapshot,
        fetchedAtMs: Int64 = 0,
        durationMs: Int64 = 0,
        rowCount: Int = 0,
        truncated: Bool = false,
        columns: [ClickHouseColumn] = [],
        rows: [[String]] = [],
        error: String = ""
    ) {
        self.incidentID = incidentID
        self.sourceID = sourceID
        self.queryID = queryID
        self.queryName = queryName
        self.database = database
        self.sql = sql
        self.evalMode = evalMode
        self.thresholdOp = thresholdOp
        self.thresholdValue = thresholdValue
        self.valueColumn = valueColumn
        self.mode = mode
        self.fetchedAtMs = fetchedAtMs
        self.durationMs = durationMs
        self.rowCount = rowCount
        self.truncated = truncated
        self.columns = columns
        self.rows = rows
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        incidentID = try c.value(.incidentID, default: "")
        sourceID = try c.value(.sourceID, default: "")
        queryID = try c.value(.queryID, default: "")
        queryName = try c.value(.queryName, default: "")
        database = try c.value(.database, default: "")
        sql = try c.value(.sql, default: "")
        evalMode = try c.value(.evalMode, default: "rows")
        thresholdOp = try c.value(.thresholdOp, default: ">")
        thresholdValue = try c.value(.thresholdValue, default: 0)
        valueColumn = try c.value(.valueColumn, default: "")
        mode = (try? c.decode(ClickHouseContextMode.self, forKey: .mode)) ?? .snapshot
        fetchedAtMs = try c.value(.fetchedAtMs, default: 0)
        durationMs = try c.value(.durationMs, default: 0)
        rowCount = try c.value(.rowCount, default: 0)
        truncated = try c.value(.truncated, default: false)
        columns = try c.value(.columns, default: [])
        rows = try c.value(.rows, default: [])
        error = try c.value(.error, default: "")
    }

    public var fetchedAt: Date? {
        fetchedAtMs > 0 ? Date(epochMilliseconds: fetchedAtMs) : nil
    }

    public var hasRows: Bool { !rows.isEmpty }
}

extension Incident {
    /// True for incidents raised by the ClickHouse source adapter.
    public var hasClickHouseContext: Bool { sourceType == "clickhouse" }
}
