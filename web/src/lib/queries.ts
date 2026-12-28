import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { severityLabel } from "./format";
import type { ApiClient, ConnectionState } from "./http";
import { tStatic } from "./i18n";
import { useApi, useCan, useConnection, type Scope } from "./session";
import type {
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
  IncidentDetail,
  IncidentEvent,
  MessageTemplate,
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
  incident: (id: string) => ["incident", id] as const,
  timeline: (id: string) => ["timeline", id] as const,
  promql: (id: string, range: PromqlRange) => ["incident-promql", id, range] as const,
  sourceMonitors: (sourceType: string, sourceId: string) => ["source-monitors", sourceType, sourceId] as const,
  sourceMonitor: (sourceType: string, sourceId: string, monitorId: string) =>
    ["source-monitor", sourceType, sourceId, monitorId] as const,
  clickhouseIncident: (id: string, refresh: boolean) => ["incident-clickhouse", id, refresh] as const,
  clickHouseSchema: (sourceId: string, database = "") => ["clickhouse-schema", sourceId, database] as const,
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
}

/** Open incidents are asked for by status, so a long history of closed ones cannot push them out. */
export async function loadIncidents(client: ApiClient): Promise<IncidentList> {
  const load = (q: string) => client.query<Incident[]>(`/api/incidents?${q}include_test=true`);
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

function useIncidentList<T>(select: (list: IncidentList) => T) {
  const { client } = useApi();
  return useQuery({
    select,
    queryKey: keys.incidents,
    queryFn: () => loadIncidents(client),
    refetchInterval: pollEvery(useConnection()),
  });
}

const selectIncidents = (list: IncidentList) => list.incidents;
const selectCapped = (list: IncidentList) => list.capped;
export const useIncidents = () => useIncidentList(selectIncidents);
export const useCappedIncidents = () => useIncidentList(selectCapped).data;

const detailQuery = (client: ApiClient, id: string, connection: ConnectionState) => ({
  queryKey: keys.incident(id),
  queryFn: () => client.query<IncidentDetail>(`/api/incidents/${encodeURIComponent(id)}`),
  refetchInterval: pollEvery(connection),
});

export function useIncident(id: string) {
  const { client } = useApi();
  return useQuery(detailQuery(client, id, useConnection()));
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

/** Profiles are keyed by actor, while contacts are keyed by id/name; match those too. */
export function resolveContactProfile(
  contact: Pick<Contact, "id" | "name">,
  profiles: readonly UserProfile[] | null | undefined,
  currentMe?: Pick<Principal, "actor" | "email" | "profile"> | null,
): UserProfile | undefined {
  const list = profiles ?? [];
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
  queryClient.setQueryData<IncidentList>(keys.incidents, (list) =>
    list && { ...list, incidents: [incident, ...list.incidents.filter((i) => i.id !== incident.id)].sort(byNewest) },
  );
  queryClient.setQueryData<IncidentDetail>(keys.incident(incident.id), (d) => d && { ...d, incident });
}

export function refreshIncident(queryClient: QueryClient, id: string) {
  void queryClient.invalidateQueries({ queryKey: keys.incident(id) });
  void queryClient.invalidateQueries({ queryKey: keys.timeline(id) });
  void queryClient.invalidateQueries({ queryKey: ["incident-promql", id] });
  void queryClient.invalidateQueries({ queryKey: ["incident-clickhouse", id] });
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
          for (const name of ["incidents", "incident", "timeline"]) {
            void queryClient.invalidateQueries({ queryKey: [name] });
          }
        }
      },
      onEvent: (name, data) => {
        let payload: Partial<Incident> & Partial<IncidentEvent>;
        try {
          payload = JSON.parse(data) as typeof payload;
        } catch {
          return;
        }
        if (payload.incident_id) refreshIncident(queryClient, payload.incident_id);
        else if (payload.id && payload.status) {
          const incident = payload as Incident;
          storeIncident(queryClient, incident);
          refreshIncident(queryClient, incident.id);
          if (name === "incident.created" && incident.status === "New" && !incident.is_test) {
            toast.error(incident.title, {
              description: tStatic("toast.newIncident", { severity: severityLabel(incident.severity).toLowerCase() }),
              action: { label: tStatic("common.open"), onClick: () => (window.location.hash = `/incidents/${incident.id}`) },
            });
          }
        }
      },
    });
  }, [client, queryClient, failing, canRead, onState]);
}
