/** Wire types mirroring the Triage HTTP API (`/api/*`). Optional values may be `null` or absent. */
export type Maybe<T> = T | null | undefined;

export type Severity = "Info" | "Warning" | "High" | "Critical";
export type IncidentStatus = "New" | "Acked" | "Resolved" | "FalseAlarm" | "AutoSuppressed";
export type ActivityState = "Live" | "Quiet";
export type SignalKind = "Trigger" | "Update" | "Clear" | "Suppress";
export type ChannelKind = "IosPush" | "IosCritical" | "HardwareSms";
export type DeliveryStatus = "Pending" | "Sent" | "Failed" | "SkippedDryRun" | "Cancelled";
export type EscalationRunStatus = "PendingGrace" | "Active" | "Acked" | "Completed" | "Cancelled";
export type OnDeliveryError = "AdvanceImmediately" | "WaitNormal";
export type MatchOp = "Equals" | "InList" | "Prefix" | "Contains";

export interface EvidenceRef {
  kind: string;
  id: string;
  label: string;
  local_path?: string;
}

export interface Incident {
  id: string;
  source_type: string;
  source_id: string;
  correlation_key: string;
  title: string;
  summary: string;
  severity: Severity;
  status: IncidentStatus;
  activity_state: ActivityState;
  requires_ack: boolean;
  auto_resolve_on_clear?: boolean;
  is_test: boolean;
  dry_run: boolean;
  time_scale: number;
  escalation_path_id?: Maybe<string>;
  routing_rule_id?: Maybe<string>;
  grace_until_ms?: Maybe<number>;
  attributes: Record<string, string>;
  evidence_refs: EvidenceRef[];
  signal_count: number;
  created_at_ms: number;
  updated_at_ms: number;
  last_signal_at_ms: number;
  acked_at_ms?: Maybe<number>;
  acked_by?: Maybe<string>;
  closed_at_ms?: Maybe<number>;
  closed_by?: Maybe<string>;
}

export interface IncidentEvent {
  id: string;
  incident_id: string;
  event_type: string;
  actor: string;
  message: string;
  payload_json: string;
  created_at_ms: number;
}

export interface EscalationRun {
  id: string;
  incident_id: string;
  escalation_path_id: string;
  status: EscalationRunStatus;
  current_step_index: number;
  next_step_due_at_ms?: Maybe<number>;
  started_at_ms: number;
  updated_at_ms: number;
}

export interface DeliveryAttempt {
  id: string;
  incident_id: string;
  escalation_run_id: string;
  step_index: number;
  channel: ChannelKind;
  contact_id: string;
  destination: string;
  template_id: string;
  cancel_template_id?: Maybe<string>;
  is_cancel: boolean;
  status: DeliveryStatus;
  rendered_text: string;
  error_message: string;
  created_at_ms: number;
}

export interface IncidentDetail {
  incident: Incident;
  escalation_run?: Maybe<EscalationRun>;
  delivery_attempts: DeliveryAttempt[];
}

export interface FalseAlarmResult {
  incident: Incident;
  cancels_dispatched: number;
}

export interface Contact {
  id: string;
  name: string;
  role: string;
  phone: string;
  push_enabled: boolean;
  sms_enabled: boolean;
  is_external: boolean;
}

export interface ContactGroup {
  id: string;
  name: string;
  member_contact_ids: string[];
}

export interface MessageTemplate {
  id: string;
  name: string;
  channel: ChannelKind;
  title_template: string;
  body_template: string;
  max_length: number;
}

export interface EscalationStep {
  step_index: number;
  delay_sec: number;
  channel: ChannelKind;
  target_contact_ids: string[];
  target_group_ids: string[];
  template_id: string;
  repeat_every_sec?: Maybe<number>;
  on_delivery_error: OnDeliveryError;
  cancel_template_id?: Maybe<string>;
  destination_id?: Maybe<string>;
}

export interface EscalationPath {
  id: string;
  name: string;
  description: string;
  steps: EscalationStep[];
}

export interface AttributeCondition {
  key: string;
  op: MatchOp;
  value: string;
  values: string[];
}

export interface TimeWindow {
  start_minute: number;
  end_minute: number;
}

export interface RoutingRule {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
  source_type: string;
  min_severity?: Maybe<Severity>;
  conditions: AttributeCondition[];
  time_window?: Maybe<TimeWindow>;
  escalation_path_id: string;
  grace_window_sec: number;
  requires_ack: boolean;
  auto_resolve_on_clear?: boolean;
}

export interface SourceConfig {
  source_type: string;
  source_id: string;
  enabled: boolean;
  config_json: string;
  updated_at_ms: number;
}

export interface SourceHealth {
  source_type: string;
  source_id: string;
  healthy: boolean;
  status_message: string;
  last_signal_at_ms?: Maybe<number>;
}

export interface MqttDiscoverTopic {
  topic: string;
  payload_preview: string;
  retained: boolean;
}

export interface MqttDiscoverResult {
  ok: boolean;
  broker: string;
  suggested_prefixes: string[];
  topics: MqttDiscoverTopic[];
  detected_profile: string;
  detected_availability: string;
  error: string;
}

export interface FrigateDiscoverResult {
  ok: boolean;
  base_url: string;
  cameras: string[];
  tracked_labels: string[];
  zones: string[];
  sub_labels: string[];
  profiles: string[];
  mqtt_topic_prefix: string;
  error: string;
}

export interface FrigateCamerasResult {
  cameras: string[];
}

export type PromqlRange = "15m" | "1h" | "6h" | "24h";

export interface PromqlPoint {
  ts_ms: number;
  value: number;
}

export interface PromqlSeries {
  id: string;
  label: string;
  metric: Record<string, string>;
  matched_incident: boolean;
  match_score: number;
  latest_value: number | null;
  latest_at_ms: number | null;
  points: PromqlPoint[];
}

export interface PromqlInstantRow {
  label: string;
  metric: Record<string, string>;
  matched_incident: boolean;
  match_score: number;
  value: number;
  timestamp_ms: number;
}

export interface PromqlIncidentResponse {
  ok: boolean;
  configured: boolean;
  incident_id: string;
  expr: string;
  generator_url: string;
  range: PromqlRange;
  window_mode: "live" | "frozen";
  start_ms: number;
  end_ms: number;
  step_sec: number;
  opened_at_ms: number;
  resolved_at_ms: number | null;
  truncated_series: number;
  series: PromqlSeries[];
  instant: PromqlInstantRow[];
  error: string;
}

export interface PrometheusTestResult {
  ok: boolean;
  prometheus_url: string;
  version: string;
  error: string;
}

export type ClickHouseEvalMode = "rows" | "threshold";
export type ClickHouseThresholdOp = ">" | ">=" | "<" | "<=" | "==" | "!=";

export interface ClickHouseColumn {
  name: string;
  type: string;
}

export interface ClickHouseMonitorSpec {
  sql: string;
  database_override: string;
  eval_mode: ClickHouseEvalMode;
  threshold_op: ClickHouseThresholdOp;
  threshold_value: number;
  value_column: string;
  severity_column: string;
  correlation_columns: string[];
}

export interface SourceMonitor {
  id: string;
  source_type: string;
  source_id: string;
  name: string;
  enabled: boolean;
  interval_sec: number;
  for_consecutive: number;
  clear_after_misses: number;
  severity: Severity;
  title_template: string;
  summary_template: string;
  static_attributes: Record<string, string>;
  spec_json: string;
  updated_at_ms: number;
  active_alerts: number;
  last_run_at_ms: number;
  last_ok_at_ms: number;
  last_duration_ms: number;
  last_match_count: number;
  last_error: string;
}

export interface SourceMonitorInput {
  id: string;
  name: string;
  enabled: boolean;
  interval_sec: number;
  for_consecutive: number;
  clear_after_misses: number;
  severity: Severity;
  title_template: string;
  summary_template: string;
  static_attributes: Record<string, string>;
  spec_json: string;
}

export interface ClickHouseTestInput {
  source_id?: string;
  base_url?: string;
  database?: string;
  username?: string;
  password?: string;
  use_saved_password?: boolean;
  timeout_sec?: number;
}

export interface ClickHouseTestResult {
  ok: boolean;
  base_url: string;
  version: string;
  database: string;
  databases?: string[];
  duration_ms: number;
  error: string;
}

export interface ClickHouseSchemaColumn {
  name: string;
  type: string;
}

export interface ClickHouseSchemaTable {
  name: string;
  engine: string;
  columns: ClickHouseSchemaColumn[];
}

export interface ClickHouseSchemaResult {
  ok: boolean;
  source_id: string;
  database: string;
  databases: string[];
  tables: ClickHouseSchemaTable[];
  functions: string[];
  truncated: boolean;
  duration_ms: number;
  error: string;
}

export interface MonitorPreviewSampleSignal {
  correlation_key: string;
  severity: Severity;
  title: string;
  summary: string;
  attributes: Record<string, string>;
}

export interface MonitorPreviewInput {
  id?: string;
  name?: string;
  severity?: Severity;
  title_template?: string;
  summary_template?: string;
  static_attributes?: Record<string, string>;
  spec_json: string;
  max_rows?: number;
}

export interface ClickHousePreviewPayload {
  database: string;
  row_count: number;
  total_rows?: number | null;
  columns: ClickHouseColumn[];
  rows: string[][];
}

export interface MonitorPreviewResult {
  ok: boolean;
  source_type: string;
  duration_ms: number;
  would_fire: boolean;
  match_count: number;
  truncated: boolean;
  sample_signals: MonitorPreviewSampleSignal[];
  result_json: string;
  error: string;
}

export interface ClickHouseIncidentContextResponse {
  incident_id: string;
  source_id: string;
  query_id: string;
  query_name: string;
  database: string;
  sql: string;
  eval_mode: ClickHouseEvalMode;
  threshold_op: ClickHouseThresholdOp;
  threshold_value: number;
  value_column: string;
  mode: "snapshot" | "live";
  fetched_at_ms: number;
  duration_ms: number;
  row_count: number;
  truncated: boolean;
  columns: ClickHouseColumn[];
  rows: string[][];
  error: string;
}

export interface Device {
  id: string;
  contact_id: string;
  name: string;
  platform: string;
  environment: string;
  critical_alerts_enabled: boolean;
  live_activities_enabled: boolean;
  registered_at_ms: number;
  last_seen_at_ms: number;
}

export interface HardwareSmsStatus {
  mode: string;
  gateway_url_configured: boolean;
  test_redirect_phone_configured: boolean;
  healthy: boolean;
}

export type SmsGatewayMode = "mock" | "hilink" | "android_sms_gateway" | "http_json" | "twilio" | "at_serial";

export interface SmsDestinationConfigView {
  mode: SmsGatewayMode;
  gateway_url: string;
  test_redirect_phone: string;
  test_prefix: string;
  auth_username: string;
  has_auth_secret: boolean;
  auth_header: string;
  from_number: string;
  device_path: string;
  baud_rate: number;
}

export interface SmsDestinationConfigInput {
  mode: SmsGatewayMode;
  gateway_url: string;
  test_redirect_phone: string;
  test_prefix: string;
  auth_username: string;
  auth_secret?: string;
  clear_auth_secret?: boolean;
  auth_header: string;
  from_number: string;
  device_path: string;
  baud_rate: number;
}

export interface Destination {
  id: string;
  kind: "hardware_sms";
  name: string;
  enabled: boolean;
  sms: SmsDestinationConfigView;
  updated_at_ms: number;
  /** Whether the server has an effective test redirect phone (gateway or server fallback). */
  effective_test_redirect_configured?: boolean;
}

export interface SmsDispatchPlan {
  destination_phone: string;
  original_phone: string;
  message: string;
  redirected: boolean;
}

export interface DestinationTestResult {
  destination_id: string;
  mode: string;
  plan: SmsDispatchPlan;
  status: DeliveryStatus;
  error: string;
}

export interface UserProfile {
  owner_key: string;
  actor: string;
  display_name: string;
  avatar_data_url: string;
  updated_at_ms: number;
}

export interface DispatchedNotification {
  channel: ChannelKind;
  destination: string;
  original_destination: string;
  title: string;
  body: string;
  is_test: boolean;
  is_cancel: boolean;
  dry_run: boolean;
  redirected: boolean;
  status: DeliveryStatus;
  error?: string;
}

export interface TickResult {
  now_ms: number;
  steps_executed: number;
  dispatches: DispatchedNotification[];
}

export interface AuditEntry {
  id: string;
  operation_id: string;
  actor: string;
  scope: string;
  target_id: string;
  idempotency_key?: Maybe<string>;
  outcome: string;
  detail_json: string;
  created_at_ms: number;
}

export interface OperationSpec {
  operation_id: string;
  description: string;
  http_method: string;
  http_path: string;
  required_scope: string;
  is_command: boolean;
  input_schema_json: string;
}

export type TokenExchangeMode = "direct" | "server";

export interface AuthConfig {
  enabled: boolean;
  issuer_url: string;
  client_id: string;
  scopes: string;
  proxy_auth_enabled: boolean;
  token_exchange_mode?: TokenExchangeMode;
}

export type PrincipalRole = "admin" | "responder";

export interface Principal {
  actor: string;
  email?: string;
  groups?: string[];
  scopes: string[];
  role?: PrincipalRole;
  auth_method: string;
  profile?: Maybe<UserProfile>;
}
