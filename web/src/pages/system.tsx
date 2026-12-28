import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  GlobeIcon,
  MoonIcon,
  SearchIcon,
  SunIcon,
  SunMoonIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useState, type ChangeEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Link } from "wouter";
import { ActorMention } from "@/components/actor";
import { AiProfilesPanel } from "@/components/ai-profiles-panel";
import { TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CopyButton, EmptyState, Facts, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { UserAvatar } from "@/components/user-avatar";
import { AvatarError, buildProfileUpdate, isSafeAvatarUrl, processAvatarFile, type ProfileUpdateInput } from "@/lib/avatar";
import { actorLabel, fullTime, sentence } from "@/lib/format";
import { useTheme, type Theme } from "@/lib/hooks";
import { useI18n, type LocalePreference, type TranslationKey } from "@/lib/i18n";
import { operationDescription, operationLabel } from "@/lib/i18n/operations";
import { resolveActorProfile, useAudit, useCommand, useOperations, useProfile, useProfiles } from "@/lib/queries";
import { scopeName, useApi, useIsAdmin, useSession } from "@/lib/session";
import type { OperationSpec, UserProfile } from "@/lib/types";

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

const AUTH_METHOD_KEYS: Record<string, TranslationKey> = {
  bearer: "settings.authBearer",
  oauth_bearer: "settings.authOauthBearer",
  oidc: "settings.authOidc",
  oidc_proxy: "settings.authOidcProxy",
  anonymous_dev: "settings.authAnonymousDev",
  demo: "settings.authDemo",
};

/** Presentational profile form, exported so component tests can render it without a live session. */
export function ProfileEditorForm({
  name,
  onNameChange,
  previewName,
  avatarUrl,
  processing,
  photoError,
  nameError,
  providerName,
  saving,
  onFile,
  onRemovePhoto,
  onSubmit,
}: {
  name: string;
  onNameChange: (value: string) => void;
  previewName: string;
  avatarUrl?: string;
  processing: boolean;
  photoError?: string | null;
  nameError?: string;
  providerName: string;
  saving: boolean;
  onFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onRemovePhoto: () => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  return (
    <Panel className="p-5">
      <form
        noValidate
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="flex flex-wrap items-start gap-4">
          <UserAvatar name={previewName} avatarUrl={avatarUrl} size="lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="profile-avatar-file"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label={t("settings.profileChoosePhoto")}
                disabled={processing}
                onChange={onFile}
                className="max-w-xs bg-card file:mr-3 file:rounded-md file:border-0 file:bg-secondary file:px-2.5 file:py-1 file:text-sm file:font-medium file:text-secondary-foreground"
              />
              {avatarUrl && (
                <Button type="button" variant="outline" size="sm" disabled={processing} onClick={onRemovePhoto}>
                  <Trash2Icon data-icon="inline-start" />
                  {t("settings.profileRemovePhoto")}
                </Button>
              )}
              {processing && <Spinner className="size-4 text-muted-foreground" />}
            </div>
            <p className="text-xs text-muted-foreground">{t("settings.profilePhotoDesc")}</p>
            {photoError && (
              <p role="alert" className="text-sm text-destructive">
                {photoError}
              </p>
            )}
          </div>
        </div>
        <TextField
          id="profile-display-name"
          label={t("settings.profileDisplayName")}
          autoComplete="name"
          placeholder={providerName}
          value={name}
          onChange={onNameChange}
          error={nameError}
          description={t("settings.profileDisplayNameDesc")}
        />
        <Button type="submit" className="w-fit" disabled={saving || processing}>
          {saving && <Spinner data-icon="inline-start" />}
          {t("common.save")}
        </Button>
      </form>
    </Panel>
  );
}

export const isDisplayNameWithinLimit = (value: string) => [...value.trim()].length <= 80;

function ProfileEditor({ profile }: { profile: UserProfile | null }) {
  const queryClient = useQueryClient();
  const { me } = useApi();
  const { refreshMe } = useSession();
  const { t } = useI18n();
  const savedAvatar = profile?.avatar_data_url && isSafeAvatarUrl(profile.avatar_data_url) ? profile.avatar_data_url : "";
  const [name, setName] = useState(profile?.display_name ?? "");
  const [pickedAvatar, setPickedAvatar] = useState<string | null>(null);
  const [avatarCleared, setAvatarCleared] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const nameError = isDisplayNameWithinLimit(name) ? undefined : t("settings.profileNameTooLong");
  const previewAvatar = pickedAvatar ?? (avatarCleared ? "" : savedAvatar);
  const previewName = name.trim() || profile?.display_name || me.actor;

  const save = useCommand(
    (c, payload: ProfileUpdateInput) => c.command<UserProfile>("PUT", "/api/profile", payload),
    {
      success: () => t("settings.profileSaved"),
      refresh: ["profiles", "profile"],
      onDone: (updated) => {
        setName(updated.display_name ?? "");
        setPickedAvatar(null);
        setAvatarCleared(false);
        setSubmitted(false);
        void queryClient.invalidateQueries({ queryKey: ["profiles"] });
        void refreshMe().catch(() => {});
      },
    },
  );

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPhotoError(null);
    setProcessing(true);
    try {
      const dataUrl = await processAvatarFile(file);
      setPickedAvatar(dataUrl);
      setAvatarCleared(false);
    } catch (error) {
      const code = error instanceof AvatarError ? error.code : "decode_failed";
      setPhotoError(
        code === "unsupported_type"
          ? t("settings.profilePhotoType")
          : code === "too_large"
            ? t("settings.profilePhotoTooLarge")
            : t("settings.profilePhotoError"),
      );
    } finally {
      setProcessing(false);
    }
  };

  const submit = () => {
    setSubmitted(true);
    if (nameError) return;
    save.mutate(buildProfileUpdate({ displayName: name, pickedAvatar, clearAvatar: avatarCleared && !pickedAvatar }));
  };

  return (
    <ProfileEditorForm
      name={name}
      onNameChange={setName}
      previewName={previewName}
      avatarUrl={previewAvatar || undefined}
      processing={processing}
      photoError={photoError}
      nameError={submitted ? nameError : undefined}
      providerName={me.actor}
      saving={save.isPending}
      onFile={(event) => void onFile(event)}
      onRemovePhoto={() => {
        setPickedAvatar(null);
        setAvatarCleared(Boolean(savedAvatar));
        setPhotoError(null);
      }}
      onSubmit={submit}
    />
  );
}

function ProfileSection() {
  const query = useProfile();
  const { me } = useApi();
  const { t } = useI18n();
  const profile = query.data;
  return (
    <Section title={t("settings.profile")} description={t("settings.profileDesc")}>
      {profile ? (
        <ProfileEditor
          key={`${profile.updated_at_ms}-${profile.display_name}-${profile.avatar_data_url.length}`}
          profile={profile}
        />
      ) : query.error ? (
        <ProfileEditor key={me.profile?.updated_at_ms ?? "fallback"} profile={me.profile ?? null} />
      ) : (
        <Panel className="flex flex-col gap-4 p-5" aria-busy="true">
          <div className="flex items-center gap-4">
            <Skeleton className="size-20 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-64" />
            </div>
          </div>
          <Skeleton className="h-9 w-full" />
        </Panel>
      )}
    </Section>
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
  const { me, demo } = useApi();
  const admin = useIsAdmin();
  const { baseUrl, setBaseUrl, signOut } = useSession();
  const { theme, setTheme } = useTheme();
  const { preference, setPreference, t } = useI18n();
  const [url, setUrl] = useState(baseUrl);
  const [oauthNotice, setOauthNotice] = useState<AiOAuthNotice | null>(null);
  const urlError = url.trim() && !/^https?:\/\/[^/\s]+/.test(url.trim()) ? t("settings.serverAddressError") : undefined;
  const authMethodKey = AUTH_METHOD_KEYS[me.auth_method];
  const displayName = me.profile?.display_name?.trim();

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
      <ProfileSection />
      <Section title={t("settings.session")}>
        <Panel className="flex flex-col gap-5 p-5">
          <Facts
            items={[
              [
                t("settings.signedInAs"),
                <span className="flex flex-col items-end gap-0.5">
                  <span className="font-medium">{displayName || me.actor}</span>
                  {displayName && <span className="text-xs text-muted-foreground">{me.actor}</span>}
                </span>,
              ],
              [
                t("settings.role"),
                <Badge variant={admin ? "default" : "secondary"}>{admin ? t("role.admin") : t("role.responder")}</Badge>,
              ],
              ...(me.email ? ([[t("settings.email"), me.email]] as [ReactNode, ReactNode][]) : []),
              [t("settings.method"), authMethodKey ? t(authMethodKey) : me.auth_method],
              ...(me.groups?.length ? ([[t("settings.groups"), me.groups.join(", ")]] as [ReactNode, ReactNode][]) : []),
              [
                t("settings.permissions"),
                <span className="flex flex-wrap justify-end gap-1">
                  {me.scopes.map((s) => (
                    <Badge key={s} variant="secondary" className="font-mono font-normal">
                      {scopeName(s)}
                    </Badge>
                  ))}
                </span>,
              ],
            ]}
          />
          <Button variant="outline" className="w-fit" onClick={signOut}>
            {demo ? t("settings.leaveDemo") : t("settings.signOut")}
          </Button>
        </Panel>
      </Section>
      <AiProfilesPanel />
      <Section title={t("settings.appearance")}>
        <ToggleGroup type="single" variant="outline" value={theme} onValueChange={(v) => v && setTheme(v as Theme)} aria-label={t("settings.themeAria")} className="bg-card">
          <ToggleGroupItem value="light"><SunIcon />{t("settings.themeLight")}</ToggleGroupItem>
          <ToggleGroupItem value="dark"><MoonIcon />{t("settings.themeDark")}</ToggleGroupItem>
          <ToggleGroupItem value="system"><SunMoonIcon />{t("settings.themeSystem")}</ToggleGroupItem>
        </ToggleGroup>
      </Section>
      <Section title={t("settings.language")}>
        <ToggleGroup
          type="single"
          variant="outline"
          value={preference}
          onValueChange={(v) => v && setPreference(v as LocalePreference)}
          aria-label={t("settings.languageAria")}
          className="bg-card"
        >
          <ToggleGroupItem value="system"><GlobeIcon />{t("settings.languageSystem")}</ToggleGroupItem>
          <ToggleGroupItem value="en">{t("settings.languageEn")}</ToggleGroupItem>
          <ToggleGroupItem value="pl">{t("settings.languagePl")}</ToggleGroupItem>
        </ToggleGroup>
      </Section>
      <Section title={t("settings.server")}>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!urlError) setBaseUrl(url);
          }}
        >
          <TextField
            id="settings-url"
            label={t("settings.serverAddress")}
            type="url"
            inputMode="url"
            placeholder={window.location.origin}
            value={url}
            onChange={setUrl}
            error={urlError}
            description={t("settings.serverAddressDesc")}
          />
          <Button type="submit" variant="outline" className="w-fit" disabled={url.trim().replace(/\/+$/, "") === baseUrl && !demo}>
            {t("settings.connect")}
          </Button>
        </form>
      </Section>
    </Page>
  );
}
