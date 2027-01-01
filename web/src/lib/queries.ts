import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { severityLabel } from "./format";
import { groupInfo } from "./groups";
import { serverNow, type ApiClient, type ConnectionState } from "./http";
import { tStatic } from "./i18n";
import { replayBody, type ReplayOverride, type ReplayPlacement, type ReplayRange, type ReplayResult, type ReplayScenario } from "./intelligence";
import type { ModelType } from "./model-trial";
import { useApi, useCan, useConnection, type Scope } from "./session";
import type {
  AiArtifact,
  AiConfigDraftResult,
  AiCorrelateResult,
  AiMessageDeltaEvent,
  AiOAuthStartResult,
  AiPendingApproval,
  AiProfileAgentsOutput,
  AiProfileMcpSetupInput,
  AiProfileMcpSetupResult,
  AiProfileModelsOutput,
  AiProfilePairResult,
  AiProfileTestResult,
  AiProfileUpsertInput,
  AiProfileView,
  AiSimulatorScenarioResult,
  AuditEntry,
  ClickHouseIncidentContextResponse,
  ClickHouseSchemaResult,
  ClickHouseTestInput,
  ClickHouseTestResult,
  Contact,
  ContactGroup,
  Destination,
  Device,
  EscalationPath,
  FrigateCamerasResult,
  FrigateDiscoverResult,
  HardwareSmsStatus,
  Incident,
  IncidentAiAbortResult,
  IncidentAiBriefView,
  IncidentAiPromptResult,
  IncidentAiResetResult,
  IncidentAiSession,
  IncidentAiSessionView,
  IncidentDetail,
  IncidentEvent,
  IntelligenceConfigInput,
  IntelligenceStatus,
  MessageTemplate,
  MikrotikProbeInput,
  MikrotikProbeResult,
  MikrotikProvisionInput,
  MikrotikProvisionResult,
  MonitorPreviewInput,
  MonitorPreviewResult,
  MqttDiscoverResult,
  OperationSpec,
  Principal,
  PrometheusTestResult,
  PromqlRange,
  RoutingRule,
  SourceConfig,
  SourceHealth,
  SourceMonitor,
  SourceMonitorInput,
  UserProfile,
} from "./types";

export const keys = {
  incidents: ["incidents"] as const,
  /** Starts with `incidents`, so refreshing those refreshes these too. */
  myIncidents: ["incidents", "mine"] as const,
  incident: (id: string) => ["incident", id] as const,
  timeline: (id: string) => ["timeline", id] as const,
  promql: (id: string, range: PromqlRange) => ["incident-promql", id, range] as const,
  sourceMonitors: (sourceType: string, sourceId: string) => ["source-monitors", sourceType, sourceId] as const,
  sourceMonitor: (sourceType: string, sourceId: string, monitorId: string) =>
    ["source-monitor", sourceType, sourceId, monitorId] as const,
  clickhouseIncident: (id: string, refresh: boolean) => ["incident-clickhouse", id, refresh] as const,
  clickHouseSchema: (sourceId: string, database = "") => ["clickhouse-schema", sourceId, database] as const,
  /** `topology` is a number standing in for the file, so its contents never become a key. */
  intelligenceReplay: (scenario: ReplayScenario, range: ReplayRange, topology: number, trial: ReplayTrial | null) =>
    ["intelligence-replay", scenario, range, topology, trial] as const,
  incidentGroup: (rootId: string) => ["incident-group", rootId] as const,
  intelligenceStatus: ["intelligence-status"] as const,
  aiProfiles: ["ai-profiles"] as const,
  aiProfileAgents: (id: string) => ["ai-profile-agents", id] as const,
  aiProfileModels: (id: string) => ["ai-profile-models", id] as const,
  aiProfileModelsOfType: (id: string, modelType: ModelType) => ["ai-profile-models", id, modelType] as const,
  incidentAiBrief: (id: string) => ["incident-ai-brief", id] as const,
  incidentAiSession: (id: string) => ["incident-ai-session", id] as const,
  incidentAiApprovals: (id: string) => ["incident-ai-approvals", id] as const,
};

/** Event streams drop silently on some networks, so polling always runs, faster while disconnected. */
const pollEvery = (connection: ConnectionState): number | false =>
  connection === "demo" ? false : connection === "live" ? 30_000 : 5_000;

const byNewest = (a: Incident, b: Incident) => b.created_at_ms - a.created_at_ms;

/** The list endpoint returns at most this many rows per request, most recently updated first. */
export const INCIDENT_LIMIT = 100;

export interface IncidentList {
  incidents: Incident[];
  /** Requests that came back full, so older incidents may be missing. `recent` covers every status. */
  capped: { new: boolean; acked: boolean; recent: boolean };
  /** When this list was asked for, on this device's clock. */
  asked_at_ms?: number;
  /** When incidents that came after the first list were first seen here. Absent means from the start. */
  seen_at_ms?: Record<string, number>;
}

/**
 * Splits open and closed incidents by whether the person takes part. An incident that the server has not been asked
 * about since it appeared counts as their own, because hiding it would be a guess.
 */
export function sortOutIncidents(mine: IncidentList | undefined, everyone: IncidentList | undefined): { own: Incident[]; others: Incident[]; unasked: string[] } {
  const own = new Map((mine?.incidents ?? []).map((i) => [i.id, i]));
  const others: Incident[] = [];
  const unasked: string[] = [];
  for (const incident of everyone?.incidents ?? []) {
    const known = own.get(incident.id);
    if (known) {
      if (incident.updated_at_ms > known.updated_at_ms) own.set(incident.id, incident);
    } else if (mine && (mine.asked_at_ms ?? 0) >= (everyone?.seen_at_ms?.[incident.id] ?? 0)) {
      others.push(incident);
    } else {
      own.set(incident.id, incident);
      unasked.push(incident.id);
    }
  }
  return { own: [...own.values()].sort(byNewest), others, unasked };
}

/** `mine` leaves only incidents that page the signed-in person, reached them, or that they acted on. */
export type IncidentScope = "mine" | "everyone";

/** Open incidents are asked for by status, so a long history of closed ones cannot push them out. */
export async function loadIncidents(client: ApiClient, scope: IncidentScope = "everyone"): Promise<IncidentList> {
  const mine = scope === "mine" ? "&mine=true" : "";
  const load = (q: string) => client.query<Incident[]>(`/api/incidents?${q}include_test=true${mine}`);
  const pages = await Promise.all([load("status=new&"), load("status=acked&"), load("")]);
  const [isNewFull, isAckedFull, isRecentFull] = pages.map((p) => p.length >= INCIDENT_LIMIT) as [boolean, boolean, boolean];
  const byId = new Map<string, Incident>();
  for (const incident of pages.flat()) {
    const known = byId.get(incident.id);
    if (!known || known.updated_at_ms <= incident.updated_at_ms) byId.set(incident.id, incident);
  }
  return {
    incidents: [...byId.values()].sort(byNewest),
    capped: { new: isNewFull, acked: isAckedFull, recent: isRecentFull },
  };
}

/** How new an incident in the very first list must be to have possibly come after the question whose it is. */
const JUST_CREATED_MS = 60_000;

/** Takes over a fresh list, noting what is new in it and keeping what arrived live while it was being fetched. */
export function updateIncidentList(before: IncidentList | undefined, list: IncidentList, asked_at_ms: number, now: number): IncidentList {
  const known = new Set(before?.incidents.map((i) => i.id));
  const listed = new Set(list.incidents.map((i) => i.id));
  const arrived = (before?.incidents ?? []).filter((i) => !listed.has(i.id) && (before?.seen_at_ms?.[i.id] ?? 0) >= asked_at_ms);
  const incidents = [...arrived, ...list.incidents].sort(byNewest);
  const seen_at_ms: Record<string, number> = {};
  for (const { id, created_at_ms } of incidents) {
    const isNew = before ? !known.has(id) : created_at_ms > asked_at_ms - JUST_CREATED_MS;
    const at = isNew ? now : before?.seen_at_ms?.[id];
    if (at !== undefined) seen_at_ms[id] = at;
  }
  return { ...list, incidents, asked_at_ms, seen_at_ms };
}

function useIncidentList<T>(select: (list: IncidentList) => T, scope: IncidentScope = "everyone") {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const queryKey = scope === "mine" ? keys.myIncidents : keys.incidents;
  return useQuery({
    select,
    queryKey,
    queryFn: async (): Promise<IncidentList> => {
      const asked_at_ms = Date.now();
      const list = await loadIncidents(client, scope);
      return updateIncidentList(queryClient.getQueryData<IncidentList>(queryKey), list, asked_at_ms, Date.now());
    },
    refetchInterval: pollEvery(useConnection()),
  });
}

const selectIncidents = (list: IncidentList) => list.incidents;
const selectList = (list: IncidentList) => list;
const selectCapped = (list: IncidentList) => list.capped;
export const useIncidents = (scope?: IncidentScope) => useIncidentList(selectIncidents, scope);
export const useIncidentListOf = (scope: IncidentScope) => useIncidentList(selectList, scope);
export const useCappedIncidents = (scope?: IncidentScope) => useIncidentList(selectCapped, scope).data;

const detailQuery = (client: ApiClient, id: string, connection: ConnectionState) => ({
  queryKey: keys.incident(id),
  queryFn: () => client.query<IncidentDetail>(`/api/incidents/${encodeURIComponent(id)}`),
  refetchInterval: pollEvery(connection),
});

export function useIncident(id: string) {
  const { client } = useApi();
  return useQuery(detailQuery(client, id, useConnection()));
}

/** An imported file. It lives in memory only. */
export interface ReplayTopology {
  id: number;
  name: string;
  placements: ReplayPlacement[];
}

export interface ReplayTrial {
  /** Start of the replay the changes were made on. */
  from_ms: number;
  overrides: ReplayOverride[];
}

/** A read-only simulation. It never polls, so results do not shift while someone reads them. */
export function useIntelligenceReplay(scenario: ReplayScenario, range: ReplayRange, topology: ReplayTopology | null = null, trial: ReplayTrial | null = null) {
  const { client } = useApi();
  // Synthetic scenarios ignore the period, so they share one cache entry.
  const period: ReplayRange = scenario === "history" ? range : { kind: "24h" };
  const placements = scenario === "history" ? topology : null;
  const queryKey = keys.intelligenceReplay(scenario, period, placements?.id ?? 0, trial);
  const base = JSON.stringify(queryKey.slice(0, 4));
  return useQuery({
    queryKey,
    queryFn: () =>
      client.read<ReplayResult>("intelligence_replay", replayBody(scenario, period, serverNow(), placements?.placements, trial)),
    // A trial change redraws the same replay, so the previous answer stays up until the next arrives.
    placeholderData: (previous: ReplayResult | undefined, query) =>
      query && JSON.stringify(query.queryKey.slice(0, 4)) === base ? previous : undefined,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Every other alert in the group of this main incident, oldest first. */
export function useIncidentGroup(rootId: string, enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: keys.incidentGroup(rootId),
    queryFn: () => client.query<Incident[]>(`/api/incidents?group_id=${encodeURIComponent(rootId)}`),
    enabled,
    refetchInterval: pollEvery(useConnection()),
  });
}

/** Older servers do not have this operation, so callers must cope without an answer. */
export function useIntelligenceStatus(enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: keys.intelligenceStatus,
    queryFn: () => client.read<IntelligenceStatus>("intelligence_status", {}),
    enabled,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useUpdateIntelligenceConfig() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: IntelligenceConfigInput) =>
      client.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_update", input),
    onSuccess: (updated) => {
      queryClient.setQueryData<IntelligenceStatus>(keys.intelligenceStatus, updated);
      void queryClient.invalidateQueries({ queryKey: keys.intelligenceStatus });
    },
  });
}

export function useResetIntelligenceConfig() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_reset", {}),
    onSuccess: (updated) => {
      queryClient.setQueryData<IntelligenceStatus>(keys.intelligenceStatus, updated);
      void queryClient.invalidateQueries({ queryKey: keys.intelligenceStatus });
    },
  });
}

/** Details for several incidents, keyed by id. Lists use it to show who is paged next. */
export function useIncidentDetails(ids: string[]): Map<string, IncidentDetail> {
  const { client } = useApi();
  const connection = useConnection();
  return useQueries({
    queries: ids.slice(0, 25).map((id) => detailQuery(client, id, connection)),
    combine: (results) => new Map(results.flatMap((r) => (r.data ? [[r.data.incident.id, r.data] as const] : []))),
  });
}

/** Ids end in a counter (`ev_1700000000000_12`), which orders events from the same millisecond. */
const sequence = (id: string) => Number(id.slice(id.lastIndexOf("_") + 1)) || 0;

export function useTimeline(id: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: keys.timeline(id),
    queryFn: async () => {
      const events = await client.query<IncidentEvent[]>(`/api/incidents/${encodeURIComponent(id)}/timeline`);
      return events.sort((a, b) => a.created_at_ms - b.created_at_ms || sequence(a.id) - sequence(b.id));
    },
    refetchInterval: pollEvery(useConnection()),
  });
}

/** Incident-scoped PromQL visualization data. Active live windows poll; closed windows stay frozen. */
export function useIncidentPromql(incidentId: string, range: PromqlRange, enabled: boolean) {
  const { client } = useApi();
  const canRead = useCan("incidents:read");
  return useQuery({
    queryKey: keys.promql(incidentId, range),
    queryFn: () => client.getIncidentPromql(incidentId, range),
    enabled: enabled && canRead,
    staleTime: 15_000,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.configured && query.state.data.window_mode === "live" ? 30_000 : false,
  });
}

/** Tests a Prometheus base URL before saving the Alertmanager source config. */
export function useTestPrometheus() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (prometheusUrl: string): Promise<PrometheusTestResult> => client.testPrometheus(prometheusUrl),
  });
}

/** Lists monitors configured for a specific source. */
export function useSourceMonitors(sourceType: string, sourceId: string, enabled = true) {
  const { client } = useApi();
  const canRead = useCan("config:read");
  return useQuery({
    queryKey: keys.sourceMonitors(sourceType, sourceId),
    queryFn: () =>
      client.query<SourceMonitor[]>(
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors`,
      ),
    enabled: enabled && canRead && Boolean(sourceType) && Boolean(sourceId),
  });
}

/** Loads a single source monitor by id. */
export function useSourceMonitor(sourceType: string, sourceId: string, monitorId: string, enabled = true) {
  const { client } = useApi();
  const canRead = useCan("config:read");
  return useQuery({
    queryKey: keys.sourceMonitor(sourceType, sourceId, monitorId),
    queryFn: () =>
      client.query<SourceMonitor>(
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors/${encodeURIComponent(monitorId)}`,
      ),
    enabled: enabled && canRead && Boolean(sourceType) && Boolean(sourceId) && Boolean(monitorId),
  });
}

function useInvalidateSourceMonitors(sourceType: string, sourceId: string) {
  const queryClient = useQueryClient();
  return (monitorId?: string) => {
    void queryClient.invalidateQueries({ queryKey: keys.sourceMonitors(sourceType, sourceId) });
    if (monitorId) {
      void queryClient.invalidateQueries({ queryKey: keys.sourceMonitor(sourceType, sourceId, monitorId) });
    }
    void queryClient.invalidateQueries({ queryKey: ["sources"] });
    void queryClient.invalidateQueries({ queryKey: ["source-health"] });
  };
}

/** Creates a monitor attached to a source. */
export function useCreateSourceMonitor(sourceType: string, sourceId: string) {
  const { client } = useApi();
  const invalidate = useInvalidateSourceMonitors(sourceType, sourceId);
  return useMutation({
    mutationFn: (input: SourceMonitorInput): Promise<SourceMonitor> =>
      client.command<SourceMonitor>(
        "POST",
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors`,
        input,
      ),
    onSuccess: (output) => invalidate(output.id),
  });
}

/** Updates a source monitor in place. */
export function useUpdateSourceMonitor(sourceType: string, sourceId: string) {
  const { client } = useApi();
  const invalidate = useInvalidateSourceMonitors(sourceType, sourceId);
  return useMutation({
    mutationFn: (input: SourceMonitorInput): Promise<SourceMonitor> =>
      client.command<SourceMonitor>(
        "PUT",
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors/${encodeURIComponent(input.id)}`,
        input,
      ),
    onSuccess: (output, input) => invalidate(output.id || input.id),
  });
}

/** Deletes a source monitor. */
export function useDeleteSourceMonitor(sourceType: string, sourceId: string) {
  const { client } = useApi();
  const invalidate = useInvalidateSourceMonitors(sourceType, sourceId);
  return useMutation({
    mutationFn: (id: string): Promise<{ deleted: boolean; id: string }> =>
      client.command<{ deleted: boolean; id: string }>(
        "DELETE",
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors/${encodeURIComponent(id)}`,
      ),
    onSuccess: (_output, id) => invalidate(id),
  });
}

/** Runs a one-shot dry-run preview of a source monitor without persisting or opening incidents. */
export function usePreviewSourceMonitor(sourceType: string, sourceId: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: MonitorPreviewInput): Promise<MonitorPreviewResult> =>
      client.probe<MonitorPreviewResult>(
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/monitors/preview`,
        input,
      ),
  });
}

/** Probes ClickHouse connection settings before saving the source config. */
export function useTestClickHouse() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: ClickHouseTestInput): Promise<ClickHouseTestResult> =>
      client.read<ClickHouseTestResult>("sources_clickhouse_test", input),
  });
}

/** Introspects ClickHouse databases, tables, columns, and functions for a configured source. */
export function fetchClickHouseSchema(
  client: ApiClient,
  sourceId: string,
  database?: string,
): Promise<ClickHouseSchemaResult> {
  const db = database?.trim() ?? "";
  const qs = db ? `?database=${encodeURIComponent(db)}` : "";
  return client.query<ClickHouseSchemaResult>(`/api/sources/clickhouse/${encodeURIComponent(sourceId)}/schema${qs}`);
}

/** Fetches ClickHouse schema metadata with a 5-minute cache to avoid hammering ClickHouse while editing SQL. */
export function useClickHouseSchema(sourceId: string, database?: string, enabled = true) {
  const { client } = useApi();
  const canRead = useCan("config:read");
  const trimmedSourceId = sourceId.trim();
  const trimmedDatabase = database?.trim() ?? "";
  return useQuery({
    queryKey: keys.clickHouseSchema(trimmedSourceId, trimmedDatabase),
    queryFn: () => fetchClickHouseSchema(client, trimmedSourceId, trimmedDatabase),
    enabled: enabled && canRead && Boolean(trimmedSourceId),
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** ClickHouse rows attached to an incident. `refresh` asks the server to run the query live. */
export function useIncidentClickHouse(incidentId: string, refresh: boolean, enabled: boolean) {
  const { client } = useApi();
  const canRead = useCan("incidents:read");
  return useQuery({
    queryKey: keys.clickhouseIncident(incidentId, refresh),
    queryFn: () =>
      client.query<ClickHouseIncidentContextResponse>(
        `/api/incidents/${encodeURIComponent(incidentId)}/clickhouse${refresh ? "?refresh=1" : ""}`,
      ),
    enabled: enabled && canRead,
    staleTime: refresh ? 0 : 15_000,
    retry: false,
  });
}

function useList<T>(name: string, path: string, requiredScope?: Scope) {
  const { client } = useApi();
  const allowed = useCan(requiredScope ?? "incidents:read");
  return useQuery({
    queryKey: [name],
    queryFn: () => client.query<T>(path),
    enabled: requiredScope ? allowed : true,
  });
}

export const useContacts = () => useList<Contact[]>("contacts", "/api/contacts", "config:read");
export const useGroups = () => useList<ContactGroup[]>("contact-groups", "/api/contact-groups", "config:read");
export const useTemplates = () => useList<MessageTemplate[]>("templates", "/api/templates", "config:read");
export const usePaths = () => useList<EscalationPath[]>("escalation-paths", "/api/escalation-paths", "config:read");
export const useRules = () => useList<RoutingRule[]>("routing-rules", "/api/routing-rules", "config:read");
export const useSources = () => useList<SourceConfig[]>("sources", "/api/sources", "config:read");
export const useSourceHealth = () => useList<SourceHealth[]>("source-health", "/api/sources/status", "config:read");

export interface FrigateMqttDiscoverInput {
  broker: string;
  prefix?: string;
  timeout_ms?: number;
}

/** Runs the Frigate MQTT discovery probe against the configured broker. */
export function discoverFrigateMqtt(client: ApiClient, input: FrigateMqttDiscoverInput): Promise<MqttDiscoverResult> {
  return client.probe<MqttDiscoverResult>("/api/sources/frigate/mqtt/discover", input);
}

export function useFrigateMqttDiscovery() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: FrigateMqttDiscoverInput) => discoverFrigateMqtt(client, input),
  });
}

export interface FrigateDiscoverInput {
  base_url: string;
}

/** Reads cameras, labels, zones, faces and profiles from the Frigate API. */
export function discoverFrigate(client: ApiClient, input: FrigateDiscoverInput): Promise<FrigateDiscoverResult> {
  return client.probe<FrigateDiscoverResult>("/api/sources/frigate/discover", input);
}

export function useDiscoverFrigate() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: FrigateDiscoverInput) => discoverFrigate(client, input),
  });
}

/** Lists all cameras known to the configured Frigate source; readable by responders. */
export function useFrigateCameras(enabled: boolean) {
  const { client } = useApi();
  const canRead = useCan("incidents:read");
  return useQuery({
    queryKey: ["frigate-cameras"],
    queryFn: () => client.query<FrigateCamerasResult>("/sources/frigate/cameras"),
    enabled: enabled && canRead,
    staleTime: 60_000,
    retry: false,
  });
}
/** Probes a MikroTik RouterOS v7 router for version, LTE interfaces and `/tool/sms` state. */
export function probeMikrotikRouter(client: ApiClient, input: MikrotikProbeInput): Promise<MikrotikProbeResult> {
  return client.probe<MikrotikProbeResult>("/api/destinations/mikrotik/probe", input);
}

/**
 * Optionally creates a dedicated RouterOS user/group and configures `/tool/sms`.
 * Called directly from the component (not through TanStack Mutation) so the transient admin
 * password and generated destination password are not retained in the global mutation cache.
 * The generous timeout covers the sequential RouterOS requests; callers must never auto-retry.
 */
export const MIKROTIK_PROVISION_TIMEOUT_MS = 180_000;

export function provisionMikrotikRouter(
  client: ApiClient,
  input: MikrotikProvisionInput,
): Promise<MikrotikProvisionResult> {
  return client.probe<MikrotikProvisionResult>("/api/destinations/mikrotik/provision", input, {
    timeoutMs: MIKROTIK_PROVISION_TIMEOUT_MS,
  });
}

export const useDevices = () => useList<Device[]>("devices", "/api/devices", "config:read");
export const useDestinations = () => useList<Destination[]>("destinations", "/api/destinations", "config:read");
export const useSmsStatus = () => useList<HardwareSmsStatus>("sms-status", "/api/channels/hardware-sms/status", "config:read");
export const useAudit = () => useList<AuditEntry[]>("audit", "/api/audit", "config:read");
export const useOperations = () => useList<OperationSpec[]>("operations", "/api/operations");
/** Profiles are readable by every signed-in person so timelines and contact lists show faces. */
export const useProfiles = () => useList<UserProfile[]>("profiles", "/api/profiles");
export const useProfile = () => useList<UserProfile>("profile", "/api/profile");

const normalizeActor = (value: string) => value.trim().toLowerCase();
const actorLocalPart = (value: string) => {
  const normalized = normalizeActor(value);
  const at = normalized.indexOf("@");
  return at > 0 ? normalized.slice(0, at) : normalized;
};

function uniqueLocalPartMatch(needle: string, candidates: readonly UserProfile[]): UserProfile | undefined {
  const normalized = normalizeActor(needle);
  if (!normalized || normalized.includes("@")) return undefined;
  const matches = candidates.filter((profile) => {
    const actorLocal = actorLocalPart(profile.actor);
    const ownerLocal = actorLocalPart(profile.owner_key);
    return actorLocal === normalized || ownerLocal === normalized;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Finds the profile for an actor in strict priority order:
 * 1. exact `owner_key` (case-sensitive),
 * 2. exact case-insensitive `actor` (plus the signed-in principal's own profile/email),
 * 3. email local-part only when exactly one profile matches it.
 */
export function resolveActorProfile(
  actor: string | null | undefined,
  profiles: readonly UserProfile[] | null | undefined,
  currentMe?: Pick<Principal, "actor" | "email" | "profile"> | null,
): UserProfile | undefined {
  const raw = (actor ?? "").trim();
  if (!raw) return undefined;
  const needle = raw.toLowerCase();
  const list = profiles ?? [];
  const meProfile = currentMe?.profile ?? undefined;
  const freshMe = meProfile ? (list.find((p) => p.owner_key === meProfile.owner_key) ?? meProfile) : undefined;

  // 1. Exact owner_key.
  const byOwner = list.find((profile) => profile.owner_key === raw);
  if (byOwner) return byOwner;
  if (meProfile && meProfile.owner_key === raw) return freshMe;

  // 2. Exact case-insensitive actor.
  const byActor = list.find((profile) => profile.actor.trim().toLowerCase() === needle);
  if (byActor) return byActor;
  if (freshMe && freshMe.actor.trim().toLowerCase() === needle) return freshMe;

  // The signed-in principal is authoritative for its own actor and email.
  if (freshMe) {
    if (normalizeActor(currentMe?.actor ?? "") === needle) return freshMe;
    if (normalizeActor(currentMe?.email ?? "") === needle) return freshMe;
  }

  // 3. Email local-part, only when uniquely matched by exactly one profile.
  const candidates = [...list];
  if (freshMe && !list.some((profile) => profile.owner_key === freshMe.owner_key)) candidates.push(freshMe);
  return uniqueLocalPartMatch(raw, candidates);
}

/** Profiles are keyed by owner_key/actor, while contacts can link via owner_key or fall back to id/name. */
export function resolveContactProfile(
  contact: Pick<Contact, "id" | "name" | "owner_key">,
  profiles: readonly UserProfile[] | null | undefined,
  currentMe?: Pick<Principal, "actor" | "email" | "profile"> | null,
): UserProfile | undefined {
  const list = profiles ?? [];
  const linked = contact.owner_key?.trim();
  if (linked) {
    const freshMe = currentMe?.profile;
    if (freshMe?.owner_key === linked) return freshMe;
    return list.find((profile) => profile.owner_key === linked);
  }
  const byActor = resolveActorProfile(contact.id, list, currentMe);
  if (byActor) return byActor;
  const name = contact.name.trim().toLowerCase();
  if (!name) return undefined;
  const byName = list.filter((profile) => profile.display_name.trim().toLowerCase() === name);
  return byName.length === 1 ? byName[0] : undefined;
}

/** Link the server builds for investigating an alert. */
export function useTroubleshootUrl(incident: Incident): string | undefined {
  const { client } = useApi();
  const supported = useOperations().data?.some((o) => o.operation_id === "alertmanager_troubleshoot");
  return useQuery({
    queryKey: ["troubleshoot", incident.id],
    queryFn: () => client.read<{ provider_url: string }>("alertmanager_troubleshoot", { incident_id: incident.id }),
    enabled: Boolean(supported && incident.attributes.alertname),
    staleTime: Infinity,
  }).data?.provider_url;
}

/** People, groups, templates and paths together: most screens need names for the ids they hold. */
export function useDirectory() {
  const contacts = useContacts().data ?? [];
  const groups = useGroups().data ?? [];
  const templates = useTemplates().data ?? [];
  const paths = usePaths().data ?? [];
  return {
    contacts,
    groups,
    templates,
    paths,
    contactName: (id: string) => contacts.find((c) => c.id === id)?.name ?? id,
    groupName: (id: string) => groups.find((g) => g.id === id)?.name ?? id,
  };
}

interface CommandOptions<I, O> {
  success?: string | ((output: O, input: I) => string);
  /** Query names to refresh. */
  refresh?: string[];
  onDone?: (output: O, input: I) => void;
}

/** One user action: runs the command, reports the result, refreshes what it changed. */
export function useCommand<I = void, O = unknown>(
  run: (client: ApiClient, input: I) => Promise<O>,
  { success, refresh = [], onDone }: CommandOptions<I, O> = {},
) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: I) => run(client, input),
    onSuccess: (output, input) => {
      if (success) toast.success(typeof success === "string" ? success : success(output, input));
      onDone?.(output, input);
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      for (const name of [...refresh, "audit"]) void queryClient.invalidateQueries({ queryKey: [name] });
    },
  });
}

export function storeIncident(queryClient: QueryClient, incident: Incident) {
  // The list shows what pages. An alert covered by another incident appears there instead.
  const own = groupInfo(incident).isSilent ? [] : [incident];
  queryClient.setQueryData<IncidentList>(keys.incidents, (list) =>
    list && {
      ...list,
      incidents: [...own, ...list.incidents.filter((i) => i.id !== incident.id)].sort(byNewest),
      seen_at_ms: list.incidents.some((i) => i.id === incident.id) ? list.seen_at_ms : { ...list.seen_at_ms, [incident.id]: Date.now() },
    },
  );
  // Only the server knows who takes part, so update what is listed and ask again about the rest.
  queryClient.setQueryData<IncidentList>(keys.myIncidents, (list) =>
    list && { ...list, incidents: list.incidents.flatMap((i) => (i.id === incident.id ? own : [i])) },
  );
  void queryClient.invalidateQueries({ queryKey: keys.myIncidents });
  void queryClient.invalidateQueries({ queryKey: ["incident-group"] });
  queryClient.setQueryData<IncidentDetail>(keys.incident(incident.id), (d) => d && { ...d, incident });
}

export function refreshIncident(queryClient: QueryClient, id: string) {
  void queryClient.invalidateQueries({ queryKey: keys.incident(id) });
  void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
  void queryClient.invalidateQueries({ queryKey: ["incident-promql", id] });
  void queryClient.invalidateQueries({ queryKey: ["incident-clickhouse", id] });
}

export function refreshIncidentAiBrief(queryClient: QueryClient, id: string) {
  void queryClient.invalidateQueries({ queryKey: keys.incidentAiBrief(id) });
  void queryClient.invalidateQueries({ queryKey: keys.incidentAiSession(id) });
  void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
}

export function refreshIncidentAiApprovals(queryClient: QueryClient, id: string) {
  void queryClient.invalidateQueries({ queryKey: keys.incidentAiApprovals(id) });
  void queryClient.invalidateQueries({ queryKey: keys.incidentAiSession(id) });
}

// ---------------------------------------------------------------------------
// BYO OpenCode AI delta pub/sub (live token streaming over SSE `/events`)
// ---------------------------------------------------------------------------

export type { AiMessageDeltaEvent };

interface AiSessionWatermark {
  highestGen: number;
  closedGen: number;
  closedSessionIds: Set<string>;
}

const aiSessionWatermarks = new Map<string, AiSessionWatermark>();

function getAiWatermark(incidentId: string): AiSessionWatermark {
  let wm = aiSessionWatermarks.get(incidentId);
  if (!wm) {
    wm = { highestGen: 0, closedGen: 0, closedSessionIds: new Set() };
    aiSessionWatermarks.set(incidentId, wm);
  }
  return wm;
}

/** Records a reset/closed tombstone for an incident AI session so delayed SSE status/delta events cannot resurrect it. */
export function recordAiSessionClosed(incidentId: string, session?: IncidentAiSession | null) {
  const wm = getAiWatermark(incidentId);
  const gen = typeof session?.session_generation === "number" && session.session_generation > 0
    ? session.session_generation
    : 0;
  wm.highestGen = Math.max(wm.highestGen, gen);
  wm.closedGen = Math.max(wm.closedGen, gen, wm.highestGen);
  const sid = (session?.opencode_session_id ?? "").trim();
  if (sid) wm.closedSessionIds.add(sid);
}

/**
 * Guards `ai.session.status` SSE transitions by `session_generation` and reset tombstones so
 * delayed status events from a reset/superseded session can never restore an older session.
 */
export function aiSessionStatusShouldApply(
  incidentId: string,
  current: IncidentAiSession | null | undefined,
  incoming: IncidentAiSession,
): boolean {
  const wm = getAiWatermark(incidentId);
  const curGen = typeof current?.session_generation === "number" && current.session_generation > 0
    ? current.session_generation
    : 0;
  const incGen = typeof incoming.session_generation === "number" && incoming.session_generation > 0
    ? incoming.session_generation
    : 0;
  const incSid = (incoming.opencode_session_id ?? "").trim();
  const curSid = (current?.opencode_session_id ?? "").trim();

  if (curGen > 0) wm.highestGen = Math.max(wm.highestGen, curGen);
  if (current?.status === "Closed") {
    wm.closedGen = Math.max(wm.closedGen, curGen);
    if (curSid) wm.closedSessionIds.add(curSid);
  }

  if (incGen > 0 && incGen < wm.highestGen) {
    return false;
  }
  if (incoming.status !== "Closed") {
    if (incGen > 0 && incGen <= wm.closedGen) {
      return false;
    }
    if (incSid && wm.closedSessionIds.has(incSid)) {
      return false;
    }
    if (current?.status === "Closed" && incGen === 0 && (!incSid || incSid === curSid)) {
      return false;
    }
  }

  if (incGen > 0) wm.highestGen = Math.max(wm.highestGen, incGen);
  if (incoming.status === "Closed") {
    wm.closedGen = Math.max(wm.closedGen, incGen || curGen);
    if (incSid) wm.closedSessionIds.add(incSid);
  }
  return true;
}

/**
 * Returns true only when an incoming `ai.message.delta` matches the active, non-closed
 * incident AI session (both remote `session_id` and `session_generation` when present).
 */
export function aiDeltaMatchesSession(
  session: IncidentAiSession | null | undefined,
  event: AiMessageDeltaEvent,
): boolean {
  if (!session || session.status === "Closed") return false;
  const activeSid = (session.opencode_session_id ?? "").trim();
  const eventSid = (
    (typeof event.session_id === "string" && event.session_id.trim()) ||
    (typeof event.opencode_session_id === "string" && event.opencode_session_id.trim()) ||
    ""
  );
  if (!activeSid || !eventSid || eventSid !== activeSid) return false;
  if (
    typeof event.session_generation === "number" &&
    event.session_generation > 0 &&
    typeof session.session_generation === "number" &&
    session.session_generation > 0 &&
    event.session_generation !== session.session_generation
  ) {
    return false;
  }
  return true;
}

export type AiMessageDeltaListener = (event: AiMessageDeltaEvent) => void;

const aiDeltaListeners = new Map<string, Set<AiMessageDeltaListener>>();

/** Subscribes to streamed `ai.message.delta` events for a single incident. Returns an unsubscribe function. */
export function subscribeAiMessageDelta(incidentId: string, listener: AiMessageDeltaListener): () => void {
  let set = aiDeltaListeners.get(incidentId);
  if (!set) {
    set = new Set();
    aiDeltaListeners.set(incidentId, set);
  }
  set.add(listener);
  return () => {
    const current = aiDeltaListeners.get(incidentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) aiDeltaListeners.delete(incidentId);
  };
}

function emitAiMessageDelta(event: AiMessageDeltaEvent) {
  const listeners = aiDeltaListeners.get(event.incident_id);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener(event);
  }
}

function mergeAiDeltaIntoSession(
  current: IncidentAiSessionView,
  event: AiMessageDeltaEvent,
): IncidentAiSessionView {
  if (!aiDeltaMatchesSession(current.session, event)) return current;
  const messageId = typeof event.message_id === "string" && event.message_id ? event.message_id : null;
  const hasDelta = typeof event.delta === "string" && event.delta.length > 0;
  const hasText = typeof event.text === "string";
  if (!hasDelta && !hasText) return current;

  const role = typeof event.role === "string" && event.role ? event.role : "assistant";
  const createdAt = typeof event.created_at_ms === "number" ? event.created_at_ms : Date.now();
  const messages = [...current.messages];

  if (messageId) {
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx >= 0) {
      const existing = messages[idx]!;
      messages[idx] = {
        ...existing,
        role: event.role ? role : existing.role,
        text: hasDelta ? existing.text + event.delta! : event.text!,
      };
      return { ...current, messages };
    }
    messages.push({
      id: messageId,
      role,
      text: hasDelta ? event.delta! : event.text!,
      created_at_ms: createdAt,
    });
    return { ...current, messages };
  }

  const last = messages[messages.length - 1];
  if (last && last.id === "stream" && last.role === role) {
    messages[messages.length - 1] = {
      ...last,
      text: hasDelta ? last.text + event.delta! : event.text!,
    };
    return { ...current, messages };
  }

  messages.push({
    id: "stream",
    role,
    text: hasDelta ? event.delta! : event.text!,
    created_at_ms: createdAt,
  });
  return { ...current, messages };
}

// ---------------------------------------------------------------------------
// BYO OpenCode AI query hooks
// ---------------------------------------------------------------------------

/** Lists configured OpenCode AI profiles. Disabled without `config:read` or in demo mode. */
export function useAiProfiles() {
  const { client, demo } = useApi();
  const canRead = useCan("config:read");
  return useQuery({
    queryKey: keys.aiProfiles,
    queryFn: () => client.query<AiProfileView[]>("/api/ai/profiles"),
    enabled: canRead && !demo,
    retry: false,
  });
}

/** Lists agents exposed by an OpenCode profile. Disabled without `config:read`, profileId, or in demo mode. */
export function useAiProfileAgents(profileId: string | null) {
  const { client, demo } = useApi();
  const canRead = useCan("config:read");
  const trimmed = profileId?.trim() ?? "";
  return useQuery({
    queryKey: keys.aiProfileAgents(trimmed),
    queryFn: () => client.query<AiProfileAgentsOutput>(`/api/ai/profiles/${encodeURIComponent(trimmed)}/agents`),
    enabled: canRead && !demo && Boolean(trimmed),
    staleTime: 60_000,
    retry: false,
  });
}

/** Lists chat models exposed by an OpenCode profile. Disabled without `config:read`, profileId, or in demo mode. */
export function useAiProfileModels(profileId: string | null) {
  const { client, demo } = useApi();
  const canRead = useCan("config:read");
  const trimmed = profileId?.trim() ?? "";
  return useQuery({
    queryKey: keys.aiProfileModels(trimmed),
    queryFn: () => client.query<AiProfileModelsOutput>(`/api/ai/profiles/${encodeURIComponent(trimmed)}/models`),
    enabled: canRead && !demo && Boolean(trimmed),
    staleTime: 60_000,
    retry: false,
  });
}

/** Lists one type of model from every provider connected to an OpenCode profile. Same limits as `useAiProfileModels`. */
export function useAiProfileModelsOfType(profileId: string | null, modelType: ModelType) {
  const { client, demo } = useApi();
  const canRead = useCan("config:read");
  const id = profileId?.trim() ?? "";
  return useQuery({
    queryKey: keys.aiProfileModelsOfType(id, modelType),
    refetchOnWindowFocus: false,
    queryFn: () => client.read<AiProfileModelsOutput>("ai_profiles_models_list", { id, model_type: modelType }),
    enabled: canRead && !demo && Boolean(id),
    staleTime: 60_000,
    retry: false,
  });
}

/** Loads the AI brief, snapshot analysis, and postmortem artifacts for an incident. */
export function useIncidentAiBrief(incidentId: string) {
  const { client, demo } = useApi();
  const canRead = useCan("incidents:read");
  const connection = useConnection();
  return useQuery({
    queryKey: keys.incidentAiBrief(incidentId),
    queryFn: () => client.query<IncidentAiBriefView>(`/api/incidents/${encodeURIComponent(incidentId)}/ai/brief`),
    enabled: canRead && !demo && Boolean(incidentId),
    retry: false,
    refetchInterval: pollEvery(connection),
  });
}

/** Loads the interactive Incident Copilot session, message history, and pending approvals. */
export function useIncidentAiSession(incidentId: string, enabled = true) {
  const { client, demo } = useApi();
  const canRead = useCan("incidents:read");
  const connection = useConnection();
  return useQuery({
    queryKey: keys.incidentAiSession(incidentId),
    queryFn: () => client.query<IncidentAiSessionView>(`/api/incidents/${encodeURIComponent(incidentId)}/ai/session`),
    enabled: enabled && canRead && !demo && Boolean(incidentId),
    retry: false,
    refetchInterval: pollEvery(connection),
  });
}

/** Lists pending and historical AI approvals/questions for an incident. */
export function useIncidentAiApprovals(incidentId: string) {
  const { client, demo } = useApi();
  const canRead = useCan("incidents:read");
  const connection = useConnection();
  return useQuery({
    queryKey: keys.incidentAiApprovals(incidentId),
    queryFn: () => client.query<AiPendingApproval[]>(`/api/incidents/${encodeURIComponent(incidentId)}/ai/approvals`),
    enabled: canRead && !demo && Boolean(incidentId),
    retry: false,
    refetchInterval: pollEvery(connection),
  });
}

// ---------------------------------------------------------------------------
// BYO OpenCode AI mutation hooks
// ---------------------------------------------------------------------------

export type AiProfileUpdateInput = AiProfileUpsertInput & { id: string };

export interface AiProfilePairInput {
  id: string;
  code: string;
}

export interface AiOAuthStartInput {
  id: string;
  return_to?: string;
}

export interface IncidentAiBriefRefreshInput {
  instructions?: string;
}

export interface IncidentAiAnalyzeSnapshotInput {
  evidence_id?: string;
  prompt?: string;
}

export interface IncidentAiPostmortemInput {
  instructions?: string;
}

export interface IncidentAiPromptInput {
  prompt: string;
  ai_profile_id?: string;
  agent?: string;
  model?: string;
}

export interface IncidentAiApprovalRespondInput {
  approval_id: string;
  decision: "approve" | "approve_always" | "reject" | "answer";
  reply?: string;
  answers?: string[][];
  answers_json?: string;
  note?: string;
}

export interface AiCorrelateInput {
  incident_ids?: string[];
  ai_profile_id?: string;
  include_closed?: boolean;
}

export interface AiConfigDraftInput {
  kind: "routing_rule" | "escalation_path" | "message_template";
  prompt: string;
  ai_profile_id?: string;
}

export interface AiSimulatorScenarioInput {
  prompt: string;
  ai_profile_id?: string;
  source_type?: string;
  dry_run?: boolean;
  time_scale?: number;
}

function useIncidentAiCommand<I = void, O = unknown>(
  incidentId: string,
  run: (client: ApiClient, input: I) => Promise<O>,
  invalidate: (queryClient: QueryClient, id: string) => void,
  onDone?: (queryClient: QueryClient, output: O, input: I) => void,
) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: I) => run(client, input),
    onSuccess: (output, input) => {
      onDone?.(queryClient, output, input);
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      invalidate(queryClient, incidentId);
      void queryClient.invalidateQueries({ queryKey: ["audit"] });
    },
  });
}

export function useCreateAiProfile() {
  return useCommand<AiProfileUpsertInput, AiProfileView>(
    (client, input) => client.command("POST", "/api/ai/profiles", input),
    { refresh: ["ai-profiles"] },
  );
}

export function useUpdateAiProfile() {
  const queryClient = useQueryClient();
  return useCommand<AiProfileUpdateInput, AiProfileView>(
    (client, { id, ...input }) => client.command("PUT", `/api/ai/profiles/${encodeURIComponent(id)}`, input),
    {
      refresh: ["ai-profiles"],
      onDone: (_output, input) => {
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileAgents(input.id) });
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileModels(input.id) });
      },
    },
  );
}

export function useDeleteAiProfile() {
  const queryClient = useQueryClient();
  return useCommand<string, unknown>(
    (client, id) => client.command("DELETE", `/api/ai/profiles/${encodeURIComponent(id)}`),
    {
      refresh: ["ai-profiles"],
      onDone: (_output, id) => {
        void queryClient.removeQueries({ queryKey: keys.aiProfileAgents(id) });
        void queryClient.removeQueries({ queryKey: keys.aiProfileModels(id) });
      },
    },
  );
}

export function usePairAiProfile() {
  const queryClient = useQueryClient();
  return useCommand<AiProfilePairInput, AiProfilePairResult>(
    (client, { id, code }) => client.command("POST", `/api/ai/profiles/${encodeURIComponent(id)}/pair`, { code }),
    {
      refresh: ["ai-profiles"],
      onDone: (_output, input) => {
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileAgents(input.id) });
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileModels(input.id) });
      },
    },
  );
}

export function useTestAiProfile() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (id: string): Promise<AiProfileTestResult> =>
      client.probe<AiProfileTestResult>(`/api/ai/profiles/${encodeURIComponent(id)}/test`, {}),
  });
}

export function useStartAiProfileOAuth() {
  return useCommand<AiOAuthStartInput, AiOAuthStartResult>(
    (client, { id, return_to }) =>
      client.command("POST", `/api/ai/profiles/${encodeURIComponent(id)}/oauth/start`, return_to ? { return_to } : {}),
    { refresh: ["ai-profiles"] },
  );
}

export function useDisconnectAiProfileOAuth() {
  const queryClient = useQueryClient();
  return useCommand<string, AiProfileView>(
    (client, id) => client.command("POST", `/api/ai/profiles/${encodeURIComponent(id)}/oauth/disconnect`, {}),
    {
      refresh: ["ai-profiles"],
      onDone: (_output, id) => {
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileAgents(id) });
        void queryClient.invalidateQueries({ queryKey: keys.aiProfileModels(id) });
      },
    },
  );
}

export function useSetupAiProfileMcp() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string } & AiProfileMcpSetupInput) =>
      client.command<AiProfileMcpSetupResult>(
        "POST",
        `/api/ai/profiles/${encodeURIComponent(id)}/mcp/setup`,
        input,
        { timeoutMs: 30_000, retryOnUnreachable: false },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.aiProfiles });
    },
  });
}

export function useRefreshIncidentAiBrief(incidentId: string) {
  return useIncidentAiCommand<IncidentAiBriefRefreshInput | void, AiArtifact>(
    incidentId,
    (client, input) =>
      client.command(
        "POST",
        `/api/incidents/${encodeURIComponent(incidentId)}/ai/brief/refresh`,
        input ?? {},
        { timeoutMs: 135_000, retryOnUnreachable: false },
      ),
    refreshIncidentAiBrief,
  );
}

export function useAnalyzeIncidentSnapshot(incidentId: string) {
  return useIncidentAiCommand<IncidentAiAnalyzeSnapshotInput | void, AiArtifact>(
    incidentId,
    (client, input) =>
      client.command(
        "POST",
        `/api/incidents/${encodeURIComponent(incidentId)}/ai/analyze-evidence`,
        input ?? {},
        { timeoutMs: 135_000, retryOnUnreachable: false },
      ),
    refreshIncidentAiBrief,
  );
}

export function useGenerateIncidentPostmortem(incidentId: string) {
  return useIncidentAiCommand<IncidentAiPostmortemInput | void, AiArtifact>(
    incidentId,
    (client, input) =>
      client.command(
        "POST",
        `/api/incidents/${encodeURIComponent(incidentId)}/ai/postmortem`,
        input ?? {},
        { timeoutMs: 135_000, retryOnUnreachable: false },
      ),
    refreshIncidentAiBrief,
  );
}

export function useSendIncidentAiPrompt(incidentId: string) {
  return useIncidentAiCommand<IncidentAiPromptInput, IncidentAiPromptResult>(
    incidentId,
    (client, input) =>
      client.command(
        "POST",
        `/api/incidents/${encodeURIComponent(incidentId)}/ai/prompt`,
        input,
        { timeoutMs: 135_000, retryOnUnreachable: false },
      ),
    (queryClient, id) => {
      refreshIncidentAiApprovals(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
    },
    (queryClient, output) => {
      queryClient.setQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId), (current) => {
        if (!current) return current;
        return {
          ...current,
          session: output.session,
          messages: output.messages,
          pending_approvals: output.pending_approvals,
        };
      });
    },
  );
}

export function useAbortIncidentAiSession(incidentId: string) {
  return useIncidentAiCommand<void, IncidentAiAbortResult>(
    incidentId,
    (client) => client.command("POST", `/api/incidents/${encodeURIComponent(incidentId)}/ai/abort`, {}),
    refreshIncidentAiApprovals,
    (_queryClient, output) => {
      if (output?.warning?.trim()) toast.warning(output.warning);
    },
  );
}

export function useResetIncidentAiSession(incidentId: string) {
  return useIncidentAiCommand<void, IncidentAiResetResult>(
    incidentId,
    (client) => client.command("POST", `/api/incidents/${encodeURIComponent(incidentId)}/ai/reset`, {}),
    (queryClient, id) => {
      refreshIncidentAiApprovals(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
    },
    (queryClient, output) => {
      if (output?.reset) {
        const existing = queryClient.getQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId));
        recordAiSessionClosed(incidentId, existing?.session);
        if (existing) {
          queryClient.setQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId), {
            ...existing,
            session: null,
            messages: [],
            pending_approvals: [],
          });
        }
      }
      if (output?.warning?.trim()) toast.warning(output.warning);
    },
  );
}

export function useRespondIncidentAiApproval(incidentId: string) {
  return useIncidentAiCommand<IncidentAiApprovalRespondInput, AiPendingApproval>(
    incidentId,
    (client, { approval_id, ...body }) =>
      client.command(
        "POST",
        `/api/incidents/${encodeURIComponent(incidentId)}/ai/approvals/${encodeURIComponent(approval_id)}/respond`,
        body,
      ),
    (queryClient, id) => {
      refreshIncidentAiApprovals(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
    },
  );
}

export function useCorrelateIncidentsAi() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input?: AiCorrelateInput): Promise<AiCorrelateResult> =>
      client.probe<AiCorrelateResult>("/api/incidents/ai/correlate", input ?? {}, { timeoutMs: 135_000 }),
  });
}

export function useAiConfigDraft() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: AiConfigDraftInput): Promise<AiConfigDraftResult> =>
      client.probe<AiConfigDraftResult>("/api/ai/config/draft", input, { timeoutMs: 135_000 }),
  });
}

export function useGenerateAiSimulatorScenario() {
  return useCommand<AiSimulatorScenarioInput, AiSimulatorScenarioResult>(
    (client, input) =>
      client.command("POST", "/api/simulator/ai/scenario", input, {
        timeoutMs: 135_000,
        retryOnUnreachable: false,
      }),
  );
}

/** Applies a single SSE event payload from `/events` to the React Query cache and AI delta subscribers. */
export function applyLiveEvent(queryClient: QueryClient, name: string, data: string): void {
  let payload: Partial<Incident> & Partial<IncidentEvent> & Partial<AiMessageDeltaEvent>;
  try {
    payload = JSON.parse(data) as typeof payload;
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;

  const incidentId = typeof payload.incident_id === "string" && payload.incident_id ? payload.incident_id : undefined;

  switch (name) {
    case "ai.brief.updated":
      if (incidentId) refreshIncidentAiBrief(queryClient, incidentId);
      return;
    case "ai.session.status":
      if (incidentId) {
        const incomingSession =
          payload.session && typeof payload.session === "object"
            ? (payload.session as IncidentAiSession)
            : null;
        const existing = queryClient.getQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId));
        if (incomingSession) {
          if (!aiSessionStatusShouldApply(incidentId, existing?.session, incomingSession)) {
            return;
          }
          if (existing) {
            if (incomingSession.status === "Closed") {
              queryClient.setQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId), {
                ...existing,
                session: incomingSession,
                messages: [],
                pending_approvals: [],
              });
            } else {
              queryClient.setQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId), {
                ...existing,
                session: incomingSession,
              });
            }
          }
        }
        void queryClient.invalidateQueries({ queryKey: keys.incidentAiSession(incidentId) });
      }
      return;
    case "ai.message.delta":
      if (incidentId) {
        const deltaEvent = payload as AiMessageDeltaEvent;
        const existing = queryClient.getQueryData<IncidentAiSessionView>(keys.incidentAiSession(incidentId));
        if (existing) {
          if (!aiDeltaMatchesSession(existing.session, deltaEvent)) {
            return;
          }
          emitAiMessageDelta(deltaEvent);
          queryClient.setQueryData<IncidentAiSessionView>(
            keys.incidentAiSession(incidentId),
            mergeAiDeltaIntoSession(existing, deltaEvent),
          );
          if (deltaEvent.done) {
            void queryClient.invalidateQueries({ queryKey: keys.incidentAiSession(incidentId) });
          }
        } else {
          emitAiMessageDelta(deltaEvent);
          void queryClient.invalidateQueries({ queryKey: keys.incidentAiSession(incidentId) });
        }
      }
      return;
    case "ai.approval.requested":
    case "ai.approval.resolved":
      if (incidentId) refreshIncidentAiApprovals(queryClient, incidentId);
      return;
    default:
      break;
  }

  if (incidentId) refreshIncident(queryClient, incidentId);
  else if (payload.id && payload.status) {
    const incident = payload as Incident;
    storeIncident(queryClient, incident);
    refreshIncident(queryClient, incident.id);
    if (name === "incident.created" && incident.status === "New" && !incident.is_test && !groupInfo(incident).isSilent) {
      toast.error(incident.title, {
        description: tStatic("toast.newIncident", { severity: severityLabel(incident.severity).toLowerCase() }),
        action: { label: tStatic("common.open"), onClick: () => (window.location.hash = `/incidents/${incident.id}`) },
      });
    }
  }
}

/**
 * Applies the live event stream to cached data and reports the connection state. A proxy can hide a
 * dead stream, so a failing poll also counts as disconnected and forces a new subscription.
 */
export function useLiveUpdates(onState: (state: ConnectionState) => void) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const failing = useIncidents().isError;
  // The server answers 403 without this scope, which would end a session that is fine for other screens.
  const canRead = useCan("incidents:read");
  useEffect(() => {
    if (failing || !canRead) {
      onState("reconnecting");
      return;
    }
    return client.subscribe({
      onState: (next) => {
        onState(next);
        // Catch up on whatever happened while the stream was down.
        if (next === "live") {
          for (const name of [
            "incidents",
            "incident",
            "timeline",
            "incident-ai-brief",
            "incident-ai-session",
            "incident-ai-approvals",
          ]) {
            void queryClient.invalidateQueries({ queryKey: [name] });
          }
        }
      },
      onEvent: (name, data) => applyLiveEvent(queryClient, name, data),
    });
  }, [client, queryClient, failing, canRead, onState]);
}
