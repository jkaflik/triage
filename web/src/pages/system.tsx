import { cn } from "cn";
import { ChevronRightIcon, MoonIcon, SearchIcon, SunIcon, SunMoonIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CopyButton, EmptyState, Facts, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { actorLabel, fullTime, sentence } from "@/lib/format";
import { useTheme, type Theme } from "@/lib/hooks";
import { useAudit, useOperations } from "@/lib/queries";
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

const outcomeLabel = (outcome: string) => (outcome === "ok" ? "Done" : outcome === "forbidden" ? "Not permitted" : `Failed, ${outcome.replace("error_", "")}`);

export function AuditPage() {
  const query = useAudit();
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState<"" | "ok" | "failed">("");
  return (
    <Page>
      <PageHeader title="Audit log" description="The last 100 changes made through this console, the iOS app, the API or MCP." />
      <div className="flex flex-wrap gap-3">
        <SearchBox label="Person, operation or target" value={search} onChange={setSearch} />
        <Picker size="sm" className="w-40" aria-label="Outcome" value={outcome} none="Any outcome" onChange={setOutcome} options={[{ value: "ok", label: "Done" }, { value: "failed", label: "Failed" }]} />
      </div>
      <Loaded query={query}>
        {(entries) => {
          const shown = entries.filter((e) => (!outcome || (e.outcome === "ok") === (outcome === "ok")) && `${e.actor} ${e.operation_id} ${e.target_id}`.toLowerCase().includes(search.toLowerCase()));
          return (
            <Panel className="overflow-hidden">
              {shown.length === 0 ? (
                <EmptyState title={entries.length ? "No entries match" : "No changes yet"} />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-5">When</TableHead>
                      <TableHead>Who</TableHead>
                      <TableHead>What</TableHead>
                      <TableHead>Target</TableHead>
                      <TableHead className="pr-5">Outcome</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shown.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell className="py-2.5 pl-5 text-muted-foreground" title={fullTime(e.created_at_ms)}>
                          <TimeAgo ms={e.created_at_ms} />
                        </TableCell>
                        <TableCell className="font-medium">{actorLabel(e.actor)}</TableCell>
                        <TableCell title={e.operation_id}>{sentence(e.operation_id)}</TableCell>
                        <TableCell className="max-w-64 truncate font-mono text-xs">
                          {e.target_id.startsWith("inc_") ? <Link href={`/incidents/${e.target_id}`} className="underline underline-offset-3">{e.target_id}</Link> : e.target_id || <span className="text-muted-foreground">none</span>}
                        </TableCell>
                        <TableCell className={cn("pr-5", e.outcome === "ok" ? "text-muted-foreground" : "font-medium text-critical")}>{outcomeLabel(e.outcome)}</TableCell>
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
  const [tab, setTab] = useState<"http" | "mcp">("http");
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
            <span className="text-sm text-muted-foreground">{op.description}</span>
          </span>
          <Badge variant={op.is_command ? "secondary" : "outline"}>{op.is_command ? "Changes data" : "Read only"}</Badge>
        </summary>
        <div className="grid gap-6 border-t bg-muted/40 px-5 py-5 pl-12 md:grid-cols-[14rem_minmax(0,1fr)]">
          <div className="flex flex-col gap-4 text-sm">
            <div>
              <p className="text-muted-foreground">Permission</p>
              <code className="font-mono text-xs">{scopeName(op.required_scope)}</code>
            </div>
            <div>
              <p className="mb-1 text-muted-foreground">Input</p>
              {fields.length === 0 && "None"}
              <ul className="flex flex-col gap-1 font-mono text-xs">
                {fields.map(([name, { type }]) => (
                  <li key={name}>
                    <span className={cn(schema.required?.includes(name) && "font-semibold")}>{name}</span> <span className="text-muted-foreground">{type}{schema.required?.includes(name) && ", required"}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center justify-between">
              <ToggleGroup type="single" size="sm" variant="outline" value={tab} onValueChange={(v) => v && setTab(v as typeof tab)} aria-label="Protocol" className="bg-card">
                <ToggleGroupItem value="http">HTTP</ToggleGroupItem>
                <ToggleGroupItem value="mcp">MCP</ToggleGroupItem>
              </ToggleGroup>
              <CopyButton text={code} label="Copy example" />
            </div>
            <pre className="overflow-x-auto rounded-md border bg-card p-3 font-mono text-xs/5">{code}</pre>
          </div>
        </div>
      </details>
    </li>
  );
}

/** Operation ids share a prefix with their area: `incidents_ack`, `contact_groups_list`. */
const AREAS: [string, string][] = [
  ["incidents_", "Incidents"],
  ["alertmanager_", "Incidents"],
  ["contact", "Contacts and groups"],
  ["message_templates_", "Templates"],
  ["escalation_paths_", "Escalation paths"],
  ["routing_rules_", "Routing rules"],
  ["devices_", "iPhones"],
  ["sources_", "Sources"],
  ["hardware_sms_", "SMS gateway"],
  ["test_incidents_", "Simulator"],
];

export function OperationsPage() {
  const query = useOperations();
  const { baseUrl } = useSession();
  const [search, setSearch] = useState("");
  return (
    <Page>
      <PageHeader title="Operations" description="Everything this console can do is also open to scripts and AI agents. Each operation has the same name, permission and rules over HTTP and MCP." />
      <SearchBox label="Find an operation" value={search} onChange={setSearch} />
      <Loaded query={query}>
        {(operations) => {
          const groups = new Map<string, OperationSpec[]>();
          for (const op of operations) {
            if (!`${op.operation_id} ${op.description} ${op.http_path}`.toLowerCase().includes(search.toLowerCase())) continue;
            const area = AREAS.find(([prefix]) => op.operation_id.startsWith(prefix))?.[1] ?? "Other";
            groups.set(area, [...(groups.get(area) ?? []), op]);
          }
          if (!groups.size) return <Panel><EmptyState title="No operation matches" /></Panel>;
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

const AUTH_METHOD: Record<string, string> = {
  bearer: "API token",
  oauth_bearer: "OAuth access token",
  oidc: "Single sign-on",
  oidc_proxy: "Single sign-on, through your proxy",
  anonymous_dev: "None, open development server",
  demo: "Demo",
};

export function SettingsPage() {
  const { me, demo } = useApi();
  const { baseUrl, setBaseUrl, signOut } = useSession();
  const { theme, setTheme } = useTheme();
  const [url, setUrl] = useState(baseUrl);
  const urlError = url.trim() && !/^https?:\/\/[^/\s]+/.test(url.trim()) ? "Start with https:// or http://." : undefined;
  return (
    <Page narrow>
      <PageHeader title="Settings" description="Kept in this browser. Nobody else is affected." />
      <Section title="Session">
        <Panel className="flex flex-col gap-5 p-5">
          <Facts
            items={[
              ["Signed in as", <span className="font-medium">{me.actor}</span>],
              ...(me.email ? ([["Email", me.email]] as [string, string][]) : []),
              ["Method", AUTH_METHOD[me.auth_method] ?? me.auth_method],
              ...(me.groups?.length ? ([["Groups", me.groups.join(", ")]] as [string, string][]) : []),
              ["Permissions", <span className="flex flex-wrap justify-end gap-1">{me.scopes.map((s) => <Badge key={s} variant="secondary" className="font-mono font-normal">{scopeName(s)}</Badge>)}</span>],
            ]}
          />
          <Button variant="outline" className="w-fit" onClick={signOut}>
            {demo ? "Leave the demo" : "Sign out"}
          </Button>
        </Panel>
      </Section>
      <Section title="Appearance">
        <ToggleGroup type="single" variant="outline" value={theme} onValueChange={(v) => v && setTheme(v as Theme)} aria-label="Theme" className="bg-card">
          <ToggleGroupItem value="light"><SunIcon />Light</ToggleGroupItem>
          <ToggleGroupItem value="dark"><MoonIcon />Dark</ToggleGroupItem>
          <ToggleGroupItem value="system"><SunMoonIcon />Match system</ToggleGroupItem>
        </ToggleGroup>
      </Section>
      <Section title="Server">
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!urlError) setBaseUrl(url);
          }}
        >
          <TextField id="settings-url" label="Triage server address" type="url" inputMode="url" placeholder={window.location.origin} value={url} onChange={setUrl} error={urlError} description="Leave empty when the server hosts this console. Changing it signs you out. Live updates need the console and the server on the same address; otherwise the console checks every 5 seconds." />
          <Button type="submit" variant="outline" className="w-fit" disabled={url.trim().replace(/\/+$/, "") === baseUrl && !demo}>
            Connect
          </Button>
        </form>
      </Section>
    </Page>
  );
}
