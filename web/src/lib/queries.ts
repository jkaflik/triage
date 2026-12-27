import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { severityLabel } from "./format";
import type { ApiClient, ConnectionState } from "./http";
import { tStatic } from "./i18n";
import { useApi, useCan, useConnection, type Scope } from "./session";
import type {
  AuditEntry,
  Contact,
  ContactGroup,
  Device,
  EscalationPath,
  HardwareSmsStatus,
  Incident,
  IncidentDetail,
  IncidentEvent,
  MessageTemplate,
  OperationSpec,
  RoutingRule,
  SourceConfig,
  SourceHealth,
} from "./types";

export const keys = {
  incidents: ["incidents"] as const,
  incident: (id: string) => ["incident", id] as const,
  timeline: (id: string) => ["timeline", id] as const,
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
export const useDevices = () => useList<Device[]>("devices", "/api/devices", "config:read");
export const useSmsStatus = () => useList<HardwareSmsStatus>("sms-status", "/api/channels/hardware-sms/status", "config:read");
export const useAudit = () => useList<AuditEntry[]>("audit", "/api/audit", "config:read");
export const useOperations = () => useList<OperationSpec[]>("operations", "/api/operations");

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
