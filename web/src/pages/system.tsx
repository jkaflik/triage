import { cn } from "cn";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Link } from "wouter";
import { ActorMention } from "@/components/actor";
import { AiProfilesPanel } from "@/components/ai-profiles-panel";
import { IntelligenceSettingsPanel } from "@/components/intelligence-settings-panel";
import { TimeAgo } from "@/components/incident-badges";
import { CopyButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { actorLabel, fullTime, sentence } from "@/lib/format";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import { operationDescription, operationLabel } from "@/lib/i18n/operations";
import { resolveActorProfile, useAudit, useOperations, useProfiles } from "@/lib/queries";
import { scopeName, useApi, useSession } from "@/lib/session";
import type { OperationSpec } from "@/lib/types";

function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <InputGroup className="h-8 max-w-xs min-w-48 bg-card">
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
      <InputGroupInput type="search" aria-label={label} placeholder={label} value={value} onChange={(e) => onChange(e.target.value)} />
    </InputGroup>
  );
}

export function AuditPage() {
  const query = useAudit();
  const profiles = useProfiles().data ?? [];
  const { me } = useApi();
  const { locale, t } = useI18n();
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState<"" | "ok" | "failed">("");

  const outcomeLabel = (value: string) =>
    value === "ok"
      ? t("audit.outcomeDone")
      : value === "forbidden"
        ? t("audit.outcomeForbidden")
        : t("audit.outcomeFailedCode", { code: value.replace("error_", "") });

  return (
    <Page>
      <PageHeader title={t("audit.title")} description={t("audit.description")} />
      <div className="flex flex-wrap gap-3">
        <SearchBox label={t("audit.searchLabel")} value={search} onChange={setSearch} />
        <Picker
          size="sm"
          className="w-40"
          aria-label={t("audit.outcomeAria")}
          value={outcome}
          none={t("audit.anyOutcome")}
          onChange={setOutcome}
          options={[
            { value: "ok", label: t("audit.outcomeDone") },
            { value: "failed", label: t("audit.outcomeFailed") },
          ]}
        />
      </div>
      <Loaded query={query}>
        {(entries) => {
          const shown = entries.filter((e) => {
            const label = operationLabel(e.operation_id, locale, sentence(e.operation_id));
            const profile = resolveActorProfile(e.actor, profiles, me);
            const who = profile?.display_name?.trim() || actorLabel(e.actor, locale);
            return (
              (!outcome || (e.outcome === "ok") === (outcome === "ok")) &&
              `${e.actor} ${who} ${e.operation_id} ${label} ${e.target_id}`.toLowerCase().includes(search.toLowerCase())
            );
          });
          return (
            <Panel className="overflow-hidden">
              {shown.length === 0 ? (
                <EmptyState title={entries.length ? t("audit.emptyFiltered") : t("audit.emptyNone")} />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-5">{t("audit.colWhen")}</TableHead>
                      <TableHead>{t("audit.colWho")}</TableHead>
                      <TableHead>{t("audit.colWhat")}</TableHead>
                      <TableHead>{t("audit.colTarget")}</TableHead>
                      <TableHead className="pr-5">{t("audit.colOutcome")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shown.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell className="py-2.5 pl-5 text-muted-foreground" title={fullTime(e.created_at_ms, locale)}>
                          <TimeAgo ms={e.created_at_ms} />
                        </TableCell>
                        <TableCell className="font-medium">
                          <ActorMention actor={e.actor} />
                        </TableCell>
                        <TableCell title={e.operation_id}>{operationLabel(e.operation_id, locale, sentence(e.operation_id))}</TableCell>
                        <TableCell className="max-w-64 truncate font-mono text-xs">
                          {e.target_id.startsWith("inc_") ? (
                            <Link href={`/incidents/${e.target_id}`} className="underline underline-offset-3">{e.target_id}</Link>
                          ) : (
                            e.target_id || <span className="text-muted-foreground">{t("common.noneLower")}</span>
                          )}
                        </TableCell>
                        <TableCell className={cn("pr-5", e.outcome === "ok" ? "text-muted-foreground" : "font-medium text-critical")}>
                          {outcomeLabel(e.outcome)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Panel>
          );
        }}
      </Loaded>
    </Page>
  );
}

interface Schema {
  required?: string[];
  properties?: Record<string, { type?: string }>;
}

function parseSchema(json: string): Schema {
  try {
    return JSON.parse(json) as Schema;
  } catch {
    return {};
  }
}

const exampleValue = (type?: string) => (type === "boolean" ? true : type === "integer" || type === "number" ? 1 : type === "array" ? [] : type === "object" ? {} : "…");

function OperationRow({ op, baseUrl }: { op: OperationSpec; baseUrl: string }) {
  const { locale, t } = useI18n();
  const [tab, setTab] = useState<"http" | "mcp">("http");
  const description = operationDescription(op.operation_id, locale, op.description);
  const schema = parseSchema(op.input_schema_json);
  const fields = Object.entries(schema.properties ?? {});
  const example = Object.fromEntries(fields.filter(([k]) => schema.required?.includes(k)).map(([k, v]) => [k, exampleValue(v.type)]));
  const origin = baseUrl || window.location.origin;
  const hasBody = op.http_method === "POST" || op.http_method === "PUT";
  const http = [
    `curl -X ${op.http_method} '${origin}${op.http_path}'`,
    `  -H "Authorization: Bearer $TRIAGE_TOKEN"`,
    ...(op.is_command ? [`  -H "Idempotency-Key: $(uuidgen)"`] : []),
    ...(hasBody ? [`  -H 'Content-Type: application/json'`, `  -d '${JSON.stringify(example)}'`] : []),
  ].join(" \\\n");
  const mcp = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: op.operation_id, arguments: example } }, null, 2);
  const code = tab === "http" ? http : mcp;
  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 px-5 py-3 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
          <span className="flex min-w-0 flex-col">
            <code className="truncate font-mono text-[0.8125rem] font-semibold">{op.operation_id}</code>
            <span className="text-sm text-muted-foreground">{description}</span>
          </span>
          <Badge variant={op.is_command ? "secondary" : "outline"}>
            {op.is_command ? t("operations.changesData") : t("operations.readOnly")}
          </Badge>
        </summary>
        <div className="grid gap-6 border-t bg-muted/40 px-5 py-5 pl-12 md:grid-cols-[14rem_minmax(0,1fr)]">
          <div className="flex flex-col gap-4 text-sm">
            <div>
              <p className="text-muted-foreground">{t("operations.permission")}</p>
              <code className="font-mono text-xs">{scopeName(op.required_scope)}</code>
            </div>
            <div>
              <p className="mb-1 text-muted-foreground">{t("operations.input")}</p>
              {fields.length === 0 && t("common.none")}
              <ul className="flex flex-col gap-1 font-mono text-xs">
                {fields.map(([name, { type }]) => (
                  <li key={name}>
                    <span className={cn(schema.required?.includes(name) && "font-semibold")}>{name}</span>{" "}
                    <span className="text-muted-foreground">
                      {type}
                      {schema.required?.includes(name) && `, ${t("common.required")}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center justify-between">
              <ToggleGroup type="single" size="sm" variant="outline" value={tab} onValueChange={(v) => v && setTab(v as typeof tab)} aria-label={t("operations.protocolAria")} className="bg-card">
                <ToggleGroupItem value="http">HTTP</ToggleGroupItem>
                <ToggleGroupItem value="mcp">MCP</ToggleGroupItem>
              </ToggleGroup>
              <CopyButton text={code} label={t("operations.copyExample")} />
            </div>
            <pre className="overflow-x-auto rounded-md border bg-card p-3 font-mono text-xs/5">{code}</pre>
          </div>
        </div>
      </details>
    </li>
  );
}

/** Operation ids share a prefix with their area: `incidents_ack`, `contact_groups_list`. */
const AREAS: [string, TranslationKey][] = [
  ["incidents_", "operations.areaIncidents"],
  ["alertmanager_", "operations.areaIncidents"],
  ["contact", "operations.areaContacts"],
  ["message_templates_", "operations.areaTemplates"],
  ["escalation_paths_", "operations.areaPaths"],
  ["routing_rules_", "operations.areaRouting"],
  ["devices_", "operations.areaDevices"],
  ["destinations_", "operations.areaDestinations"],
  ["sources_", "operations.areaSources"],
  ["hardware_sms_", "operations.areaSms"],
  ["profile", "operations.areaProfile"],
  ["test_incidents_", "operations.areaSimulator"],
];

export function OperationsPage() {
  const query = useOperations();
  const { baseUrl } = useSession();
  const { locale, t } = useI18n();
  const [search, setSearch] = useState("");
  return (
    <Page>
      <PageHeader title={t("operations.title")} description={t("operations.description")} />
      <SearchBox label={t("operations.searchLabel")} value={search} onChange={setSearch} />
      <Loaded query={query}>
        {(operations) => {
          const groups = new Map<string, OperationSpec[]>();
          for (const op of operations) {
            const label = operationLabel(op.operation_id, locale, "");
            const desc = operationDescription(op.operation_id, locale, op.description);
            if (!`${op.operation_id} ${label} ${desc} ${op.description} ${op.http_path}`.toLowerCase().includes(search.toLowerCase())) continue;
            const areaKey = AREAS.find(([prefix]) => op.operation_id.startsWith(prefix))?.[1] ?? "common.other";
            const area = t(areaKey);
            groups.set(area, [...(groups.get(area) ?? []), op]);
          }
          if (!groups.size) return <Panel><EmptyState title={t("operations.emptyFiltered")} /></Panel>;
          return [...groups].map(([area, ops]) => (
            <Section key={area} title={area}>
              <Panel className="overflow-hidden">
                <ul className="divide-y">
                  {ops.map((op) => (
                    <OperationRow key={op.operation_id} op={op} baseUrl={baseUrl} />
                  ))}
                </ul>
              </Panel>
            </Section>
          ));
        }}
      </Loaded>
    </Page>
  );
}

export interface AiOAuthNotice {
  status: "connected" | "error";
  profileId?: string;
  reasonCode?: string;
  reason?: string;
}

const AI_OAUTH_ERROR_MESSAGES: Record<string, string> = {
  oauth_denied: "Authorization was denied by the identity provider.",
  invalid_state: "The OAuth session state was invalid or expired. Please try connecting again.",
  token_exchange_failed: "Failed to exchange the authorization code for tokens. Check the OAuth client configuration and try again.",
  missing_token_source: "The identity provider response did not include the configured token type.",
};

const AI_OAUTH_DEFAULT_ERROR = "Check the profile OAuth settings and try connecting again.";
const AI_OAUTH_QUERY_KEYS = ["ai_oauth", "profile_id", "reason"] as const;

export function formatAiOAuthErrorReason(code: string): string {
  return AI_OAUTH_ERROR_MESSAGES[code] ?? AI_OAUTH_DEFAULT_ERROR;
}

/** Reads `?ai_oauth=connected|error&profile_id=...&reason=...` from either window search or hash query. */
export function parseAiOAuthNotice(search: string, hash = ""): AiOAuthNotice | null {
  const hashQueryIndex = hash.indexOf("?");
  const sources = [
    search.startsWith("?") ? search.slice(1) : search,
    hashQueryIndex >= 0 ? hash.slice(hashQueryIndex + 1) : "",
  ];
  for (const raw of sources) {
    if (!raw) continue;
    const params = new URLSearchParams(raw);
    const status = params.get("ai_oauth");
    const profileId = params.get("profile_id")?.trim() || undefined;
    if (status === "connected") {
      return profileId ? { status: "connected", profileId } : { status: "connected" };
    }
    if (status === "error") {
      const reasonCode = params.get("reason")?.trim() || undefined;
      if (reasonCode) {
        return {
          status: "error",
          ...(profileId ? { profileId } : {}),
          reasonCode,
          reason: formatAiOAuthErrorReason(reasonCode),
        };
      }
      return profileId ? { status: "error", profileId } : { status: "error" };
    }
  }
  return null;
}

export function clearAiOAuthQuery(): void {
  if (typeof window === "undefined") return;
  const searchParams = new URLSearchParams(window.location.search);
  let changed = AI_OAUTH_QUERY_KEYS.some((key) => searchParams.has(key));
  for (const key of AI_OAUTH_QUERY_KEYS) searchParams.delete(key);

  let nextHash = window.location.hash;
  const hashQueryIndex = nextHash.indexOf("?");
  if (hashQueryIndex >= 0) {
    const hashPath = nextHash.slice(0, hashQueryIndex);
    const hashParams = new URLSearchParams(nextHash.slice(hashQueryIndex + 1));
    if (AI_OAUTH_QUERY_KEYS.some((key) => hashParams.has(key))) {
      changed = true;
      for (const key of AI_OAUTH_QUERY_KEYS) hashParams.delete(key);
      const rest = hashParams.toString();
      nextHash = rest ? `${hashPath}?${rest}` : hashPath;
    }
  }

  if (!changed) return;
  const nextSearch = searchParams.toString();
  const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${nextHash}`;
  window.history.replaceState(window.history.state, "", nextUrl);
}

export function SettingsPage() {
  const { t } = useI18n();
  const [oauthNotice, setOauthNotice] = useState<AiOAuthNotice | null>(null);

  useEffect(() => {
    const notice = parseAiOAuthNotice(window.location.search, window.location.hash);
    if (!notice) return;
    setOauthNotice(notice);
    clearAiOAuthQuery();
    if (notice.status === "connected") {
      toast.success("OpenCode OAuth connected.");
    } else {
      toast.error(notice.reason ? `OpenCode OAuth failed: ${notice.reason}` : "OpenCode OAuth failed.");
    }
  }, []);

  return (
    <Page narrow>
      <PageHeader title={t("settings.title")} description={t("settings.description")} />
      {oauthNotice && (
        <Alert
          variant={oauthNotice.status === "error" ? "destructive" : "default"}
          className={oauthNotice.status === "connected" ? "border-ok/30 bg-ok/5" : undefined}
        >
          {oauthNotice.status === "connected" ? (
            <CheckCircle2Icon className="text-ok" aria-hidden="true" />
          ) : (
            <AlertCircleIcon aria-hidden="true" />
          )}
          <AlertTitle className="flex items-center justify-between gap-2">
            <span>
              {oauthNotice.status === "connected"
                ? "OpenCode OAuth connected"
                : "OpenCode OAuth connection failed"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Dismiss OAuth notice"
              onClick={() => setOauthNotice(null)}
            >
              <XIcon />
            </Button>
          </AlertTitle>
          <AlertDescription>
            {oauthNotice.status === "connected"
              ? "Your OpenCode backend profile is authenticated and ready to use."
              : oauthNotice.reason || "Check the profile OAuth settings and try connecting again."}
          </AlertDescription>
        </Alert>
      )}
      <AiProfilesPanel />
      <IntelligenceSettingsPanel />
    </Page>
  );
}
