/** Invented ClickHouse demo data. Hosts use the reserved example.com domain. */
import type { ClickHouseColumn, ClickHouseMonitorSpec, Incident, RoutingRule, SourceConfig, SourceMonitor } from "@/lib/types";

export const DEMO_CLICKHOUSE_SOURCE_ID = "default";

export const demoClickHouseSourceConfig = {
  base_url: "http://clickhouse.example.com:8123",
  database: "observability",
  username: "triage",
  has_password: true,
  timeout_sec: 10,
  max_result_rows: 100,
} as const;

export function clickHouseSource(now: number): SourceConfig {
  return {
    source_type: "clickhouse",
    source_id: DEMO_CLICKHOUSE_SOURCE_ID,
    enabled: true,
    config_json: JSON.stringify(demoClickHouseSourceConfig),
    updated_at_ms: now - 14 * 86_400_000,
  };
}

const HTTP_ERRORS_SQL = `SELECT
  service,
  round(100 * sum(if(status >= 500, 1, 0)) / count(), 2) AS error_rate,
  count() AS requests
FROM observability.http_requests
WHERE timestamp >= now() - INTERVAL 5 MINUTE
GROUP BY service
HAVING error_rate > 5
ORDER BY error_rate DESC`;

const FAILED_JOBS_SQL = `SELECT job, host, count() AS failures
FROM analytics.job_runs
WHERE status = 'failed' AND finished_at >= now() - INTERVAL 15 MINUTE
GROUP BY job, host
ORDER BY failures DESC`;

export const DEMO_CLICKHOUSE_QUERY_IDS = {
  httpErrors: "http-5xx-rate",
  failedJobs: "failed-batch-jobs",
} as const;

export const DEMO_CLICKHOUSE_HTTP_ERRORS_SQL = HTTP_ERRORS_SQL;

export function sourceMonitors(now: number): SourceMonitor[] {
  const httpErrorsSpec: ClickHouseMonitorSpec = {
    sql: HTTP_ERRORS_SQL,
    database_override: "",
    eval_mode: "threshold",
    threshold_op: ">",
    threshold_value: 5,
    value_column: "error_rate",
    severity_column: "",
    correlation_columns: ["service"],
  };
  const failedJobsSpec: ClickHouseMonitorSpec = {
    sql: FAILED_JOBS_SQL,
    database_override: "analytics",
    eval_mode: "rows",
    threshold_op: ">",
    threshold_value: 0,
    value_column: "",
    severity_column: "",
    correlation_columns: ["job", "host"],
  };
  return [
    {
      id: DEMO_CLICKHOUSE_QUERY_IDS.httpErrors,
      source_type: "clickhouse",
      source_id: DEMO_CLICKHOUSE_SOURCE_ID,
      name: "HTTP 5xx rate above 5%",
      enabled: true,
      interval_sec: 60,
      for_consecutive: 2,
      clear_after_misses: 2,
      severity: "High",
      title_template: "{{service}} HTTP 5xx rate is {{error_rate}}%",
      summary_template: "{{service}} is returning 5xx errors on {{error_rate}}% of requests ({{requests}} requests in 5 minutes).",
      static_attributes: { team: "platform" },
      spec_json: JSON.stringify(httpErrorsSpec),
      updated_at_ms: now - 6 * 86_400_000,
      active_alerts: 1,
      last_run_at_ms: now - 35_000,
      last_ok_at_ms: now - 35_000,
      last_duration_ms: 42,
      last_match_count: 2,
      last_error: "",
    },
    {
      id: DEMO_CLICKHOUSE_QUERY_IDS.failedJobs,
      source_type: "clickhouse",
      source_id: DEMO_CLICKHOUSE_SOURCE_ID,
      name: "Failed batch jobs",
      enabled: true,
      interval_sec: 300,
      for_consecutive: 1,
      clear_after_misses: 2,
      severity: "Warning",
      title_template: "Batch job {{job}} failed on {{host}}",
      summary_template: "{{failures}} failed runs for {{job}} on {{host}} in the last 15 minutes.",
      static_attributes: { team: "data" },
      spec_json: JSON.stringify(failedJobsSpec),
      updated_at_ms: now - 3 * 86_400_000,
      active_alerts: 0,
      last_run_at_ms: now - 2 * 60_000,
      last_ok_at_ms: now - 2 * 60_000,
      last_duration_ms: 118,
      last_match_count: 0,
      last_error: "",
    },
  ];
}

export const clickHouseRoutingRule: RoutingRule = {
  id: "clickhouse-alerts",
  name: "ClickHouse query alerts",
  priority: 40,
  enabled: true,
  source_type: "clickhouse",
  min_severity: "Warning",
  conditions: [],
  escalation_path_id: "infrastructure",
  grace_window_sec: 0,
  requires_ack: true,
  auto_resolve_on_clear: true,
};

export const demoClickHouseIncident = {
  correlationKey: `mon:clickhouse:${DEMO_CLICKHOUSE_SOURCE_ID}:${DEMO_CLICKHOUSE_QUERY_IDS.httpErrors}:service=checkout`,
  severity: "High" as const,
  title: "checkout HTTP 5xx rate is 8.4%",
  summary: "checkout is returning 5xx errors on 8.4% of requests (1240 requests in 5 minutes).",
  attributes: {
    team: "platform",
    service: "checkout",
    error_rate: "8.4",
    requests: "1240",
    clickhouse_source_id: DEMO_CLICKHOUSE_SOURCE_ID,
    clickhouse_query_id: DEMO_CLICKHOUSE_QUERY_IDS.httpErrors,
    clickhouse_query_name: "HTTP 5xx rate above 5%",
    clickhouse_database: "observability",
    clickhouse_eval_mode: "threshold",
    clickhouse_sql: HTTP_ERRORS_SQL,
    row_count: "3",
    metric_value: "8.4",
    threshold_op: ">",
    threshold_value: "5",
  },
};

export interface DemoClickHouseDataset {
  columns: ClickHouseColumn[];
  rows: string[][];
}

function isHttpErrorsQuery(sql: string): boolean {
  return /http_requests|error_rate|5xx/i.test(sql);
}

function isFailedJobsQuery(sql: string): boolean {
  return /job_runs|failures|batch job/i.test(sql);
}

/** Deterministic sample rows for a SQL query; `refresh` shifts values for live context requests. */
export function demoClickHouseDataset(sql: string, refresh = false): DemoClickHouseDataset {
  if (isHttpErrorsQuery(sql)) {
    return {
      columns: [
        { name: "service", type: "String" },
        { name: "error_rate", type: "Float64" },
        { name: "requests", type: "UInt64" },
      ],
      rows: refresh
        ? [
            ["checkout", "9.1", "1310"],
            ["payments", "6.4", "892"],
            ["catalog", "2.1", "1540"],
          ]
        : [
            ["checkout", "8.4", "1240"],
            ["payments", "6.1", "860"],
            ["catalog", "2.1", "1540"],
          ],
    };
  }
  if (isFailedJobsQuery(sql)) {
    return {
      columns: [
        { name: "job", type: "String" },
        { name: "host", type: "String" },
        { name: "failures", type: "UInt64" },
      ],
      rows: refresh
        ? [
            ["billing-rollup", "worker-2.example.com", "15"],
            ["invoice-sync", "worker-1.example.com", "4"],
          ]
        : [
            ["billing-rollup", "worker-2.example.com", "14"],
            ["invoice-sync", "worker-1.example.com", "3"],
          ],
    };
  }
  return {
    columns: [
      { name: "name", type: "String" },
      { name: "value", type: "Float64" },
    ],
    rows: [
      ["alpha", refresh ? "12.5" : "11.0"],
      ["beta", refresh ? "4.5" : "5.0"],
    ],
  };
}

/** Sample rows attached to a ClickHouse incident, falling back to the query's last run shape. */
export function demoClickHouseIncidentDataset(queryId: string, sql: string, refresh = false): DemoClickHouseDataset {
  if (queryId === DEMO_CLICKHOUSE_QUERY_IDS.httpErrors) return demoClickHouseDataset(HTTP_ERRORS_SQL, refresh);
  if (queryId === DEMO_CLICKHOUSE_QUERY_IDS.failedJobs) return demoClickHouseDataset(FAILED_JOBS_SQL, refresh);
  return demoClickHouseDataset(sql || "", refresh);
}

const lost = (alertname: string, attributes: Record<string, string>, severity: Incident["severity"] = "Warning") =>
  ({ severity, title: alertname, summary: "", attributes: { alertname, cluster: "production", ...attributes } });

/** What Prometheus reports about workloads on a node that just disappeared. */
export const lostNodeAlerts = [
  lost("CheckoutUnavailable", { namespace: "shop", deployment: "checkout" }, "Critical"),
  ...["cart-7d9c5", "search-5f6bb", "mailer-0", "reports-6c4d9"].map((pod) => lost("KubePodNotReady", { namespace: "shop", pod })),
  ...["log-shipper", "node-exporter", "network-agent"].map((daemonset) => lost("KubeDaemonSetRolloutStuck", { namespace: "platform", daemonset })),
  lost("KubeDeploymentReplicasMismatch", { namespace: "shop", deployment: "reports" }),
  lost("KubeStatefulSetReplicasMismatch", { namespace: "shop", statefulset: "mailer" }),
  lost("TargetDown", { namespace: "platform", job: "kubelet" }),
];
