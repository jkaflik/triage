import { cn } from "cn";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  PencilIcon,
  PlugZapIcon,
  PlusIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SwitchField, TextField } from "@/components/forms";
import { CommandButton, EmptyState, Loaded, Panel, Picker, Section } from "@/components/kit";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  useAiProfileAgents,
  useAiProfiles,
  useCreateAiProfile,
  useDeleteAiProfile,
  useDisconnectAiProfileOAuth,
  usePairAiProfile,
  useStartAiProfileOAuth,
  useTestAiProfile,
  useUpdateAiProfile,
} from "@/lib/queries";
import { useCan } from "@/lib/session";
import type {
  AiAuthMode,
  AiAuthStatus,
  AiOAuthTokenSource,
  AiPermissionPolicy,
  AiProfileTestResult,
  AiProfileUpsertInput,
  AiProfileView,
} from "@/lib/types";

export const AI_AUTH_MODES: readonly AiAuthMode[] = [
  "None",
  "Basic",
  "Bearer",
  "OAuth2ClientCredentials",
  "OAuth2AuthCode",
];

export const AI_PERMISSION_POLICIES: readonly AiPermissionPolicy[] = ["ReadOnly", "ApprovalRequired"];

export const AI_OAUTH_TOKEN_SOURCES: readonly AiOAuthTokenSource[] = ["AccessToken", "IdToken"];

export function aiAuthModeLabel(mode: AiAuthMode): string {
  switch (mode) {
    case "None":
      return "None";
    case "Basic":
      return "Basic";
    case "Bearer":
      return "Bearer";
    case "OAuth2ClientCredentials":
      return "OAuth2 Client Credentials";
    case "OAuth2AuthCode":
      return "OAuth2 Auth Code";
  }
}

export function aiPermissionPolicyLabel(policy: AiPermissionPolicy): string {
  return policy === "ApprovalRequired" ? "Approval required" : "Read-only";
}

export function aiAuthStatusMeta(status: AiAuthStatus): {
  label: string;
  variant: "ok" | "warning" | "critical";
} {
  switch (status) {
    case "Ready":
      return { label: "Ready", variant: "ok" };
    case "PendingOAuth":
      return { label: "Pending OAuth", variant: "warning" };
    case "ReauthRequired":
      return { label: "Reauth required", variant: "critical" };
  }
}

export function isOAuthMode(mode: AiAuthMode): boolean {
  return mode === "OAuth2ClientCredentials" || mode === "OAuth2AuthCode";
}

export interface ExtraHeaderEntry {
  name: string;
  value: string;
}

export interface AiProfileDraft {
  name: string;
  base_url: string;
  enabled: boolean;
  is_default: boolean;
  timeout_ms: string;
  location_directory: string;
  auth_mode: AiAuthMode;
  auth_secret: string;
  clear_auth_secret: boolean;
  issuer_url: string;
  authorization_endpoint: string;
  token_endpoint: string;
  client_id: string;
  client_secret: string;
  clear_client_secret: boolean;
  scopes: string;
  audience: string;
  token_source: AiOAuthTokenSource;
  saved_header_names: string[];
  remove_extra_headers: string[];
  new_headers: ExtraHeaderEntry[];
  default_agent: string;
  default_model: string;
  permission_policy: AiPermissionPolicy;
  allow_media_evidence: boolean;
}

export function createAiProfileDraft(profile?: AiProfileView | null): AiProfileDraft {
  if (!profile) {
    return {
      name: "",
      base_url: "",
      enabled: true,
      is_default: false,
      timeout_ms: "30000",
      location_directory: "",
      auth_mode: "None",
      auth_secret: "",
      clear_auth_secret: false,
      issuer_url: "",
      authorization_endpoint: "",
      token_endpoint: "",
      client_id: "",
      client_secret: "",
      clear_client_secret: false,
      scopes: "openid profile email",
      audience: "",
      token_source: "AccessToken",
      saved_header_names: [],
      remove_extra_headers: [],
      new_headers: [],
      default_agent: "",
      default_model: "",
      permission_policy: "ReadOnly",
      allow_media_evidence: false,
    };
  }
  return {
    name: profile.name,
    base_url: profile.base_url,
    enabled: profile.enabled,
    is_default: profile.is_default,
    timeout_ms: String(profile.timeout_ms || 30000),
    location_directory: profile.location_directory ?? "",
    auth_mode: profile.auth_mode,
    auth_secret: "",
    clear_auth_secret: false,
    issuer_url: profile.oauth_config?.issuer_url ?? "",
    authorization_endpoint: profile.oauth_config?.authorization_endpoint ?? "",
    token_endpoint: profile.oauth_config?.token_endpoint ?? "",
    client_id: profile.oauth_config?.client_id ?? "",
    client_secret: "",
    clear_client_secret: false,
    scopes: profile.oauth_config?.scopes ?? "",
    audience: profile.oauth_config?.audience ?? "",
    token_source: profile.oauth_config?.token_source ?? "AccessToken",
    saved_header_names: [...(profile.extra_header_names ?? [])],
    remove_extra_headers: [],
    new_headers: [],
    default_agent: profile.default_agent ?? "",
    default_model: profile.default_model ?? "",
    permission_policy: profile.permission_policy,
    allow_media_evidence: profile.allow_media_evidence,
  };
}

/** Builds a write-only-safe upsert payload, omitting blank secrets unless explicitly cleared. */
export function buildAiProfileInput(draft: AiProfileDraft): AiProfileUpsertInput {
  const parsedTimeout = Number.parseInt(draft.timeout_ms.trim(), 10);
  const timeout_ms = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 30000;

  const extra_headers: Record<string, string> = {};
  for (const row of draft.new_headers) {
    const key = row.name.trim();
    const val = row.value.trim();
    if (key && val) extra_headers[key] = val;
  }

  const input: AiProfileUpsertInput = {
    name: draft.name.trim(),
    base_url: draft.base_url.trim(),
    enabled: draft.enabled,
    is_default: draft.is_default,
    timeout_ms,
    location_directory: draft.location_directory.trim(),
    auth_mode: draft.auth_mode,
    default_agent: draft.default_agent.trim(),
    default_model: draft.default_model.trim(),
    permission_policy: draft.permission_policy,
    allow_media_evidence: draft.allow_media_evidence,
  };

  if (draft.auth_mode === "Basic" || draft.auth_mode === "Bearer") {
    if (draft.clear_auth_secret) {
      input.clear_auth_secret = true;
    } else if (draft.auth_secret.trim()) {
      input.auth_secret = draft.auth_secret.trim();
    }
  }

  if (isOAuthMode(draft.auth_mode)) {
    const oauth: NonNullable<AiProfileUpsertInput["oauth_config"]> = {
      issuer_url: draft.issuer_url.trim(),
      authorization_endpoint: draft.auth_mode === "OAuth2AuthCode" ? draft.authorization_endpoint.trim() : "",
      token_endpoint: draft.token_endpoint.trim(),
      client_id: draft.client_id.trim(),
      scopes: draft.scopes.trim(),
      audience: draft.audience.trim(),
      token_source: draft.token_source,
    };
    if (draft.clear_client_secret) {
      input.clear_client_secret = true;
    } else if (draft.client_secret.trim()) {
      oauth.client_secret = draft.client_secret.trim();
    }
    input.oauth_config = oauth;
  }

  if (Object.keys(extra_headers).length > 0) {
    input.extra_headers = extra_headers;
  }
  if (draft.remove_extra_headers.length > 0) {
    input.remove_extra_headers = draft.remove_extra_headers;
  }

  return input;
}

function validateDraft(draft: AiProfileDraft): { name?: string; base_url?: string; timeout_ms?: string } {
  const errors: { name?: string; base_url?: string; timeout_ms?: string } = {};
  if (!draft.name.trim()) errors.name = "Enter a profile name.";
  const url = draft.base_url.trim();
  if (!url) {
    errors.base_url = "Enter the OpenCode server URL.";
  } else if (!/^https?:\/\/[^/\s]+/.test(url)) {
    errors.base_url = "Use an http:// or https:// URL.";
  }
  const timeout = Number.parseInt(draft.timeout_ms.trim(), 10);
  if (!Number.isFinite(timeout) || timeout < 1000) {
    errors.timeout_ms = "Enter a timeout of at least 1000 ms.";
  }
  return errors;
}

function buildOAuthReturnTo(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  params.delete("ai_oauth");
  params.delete("profile_id");
  params.delete("reason");
  const query = params.toString();
  return `${window.location.pathname}${query ? `?${query}` : ""}#/settings`;
}

/** Presentational profile row, exported so tests can render it without live queries. */
export function AiProfileRow({
  profile,
  canWrite = true,
  testResult,
  testing,
  oauthStarting,
  oauthDisconnecting,
  deleting,
  onTest,
  onPair,
  onStartOAuth,
  onDisconnectOAuth,
  onEdit,
  onDelete,
}: {
  profile: AiProfileView;
  canWrite?: boolean;
  testResult?: AiProfileTestResult | null;
  testing?: boolean;
  oauthStarting?: boolean;
  oauthDisconnecting?: boolean;
  deleting?: boolean;
  onTest?: () => void;
  onPair?: () => void;
  onStartOAuth?: () => void;
  onDisconnectOAuth?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const statusMeta = aiAuthStatusMeta(profile.auth_status);
  const savedHeaders = profile.extra_header_names ?? [];
  const writeTitle = (fallback?: string) => (canWrite ? fallback : "Requires config:write permission");
  const writeBtnClass = !canWrite ? "pointer-events-auto cursor-not-allowed" : undefined;

  return (
    <li className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("font-semibold", !profile.enabled && "text-muted-foreground")}>
              {profile.name}
            </span>
            {profile.is_default && <Badge variant="default">Default</Badge>}
            {!profile.enabled && <Badge variant="secondary">Disabled</Badge>}
            <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
          </div>
          <p className="truncate font-mono text-xs text-muted-foreground">{profile.base_url}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            <Badge variant="outline" className="font-normal">
              {aiAuthModeLabel(profile.auth_mode)}
            </Badge>
            <Badge variant="secondary" className="font-normal">
              {aiPermissionPolicyLabel(profile.permission_policy)}
            </Badge>
            {profile.allow_media_evidence && (
              <Badge variant="info" className="font-normal">
                <ShieldCheckIcon aria-hidden="true" />
                Media opt-in
              </Badge>
            )}
            {profile.auth_configured && (profile.auth_mode === "Basic" || profile.auth_mode === "Bearer") && (
              <Badge variant="secondary" className="font-normal">
                Secret saved
              </Badge>
            )}
            {isOAuthMode(profile.auth_mode) && profile.oauth_config?.client_secret_configured && (
              <Badge variant="secondary" className="font-normal">
                Client secret saved
              </Badge>
            )}
            {profile.auth_mode === "OAuth2AuthCode" && profile.oauth_connected && (
              <Badge variant="ok" className="font-normal">
                OAuth connected
              </Badge>
            )}
            {profile.default_agent && (
              <Badge variant="outline" className="font-mono font-normal">
                agent:{profile.default_agent}
              </Badge>
            )}
            {savedHeaders.length > 0 && (
              <span className="inline-flex flex-wrap items-center gap-1 text-muted-foreground">
                <span>Headers ({savedHeaders.length}):</span>
                {savedHeaders.map((headerName) => (
                  <Badge key={headerName} variant="outline" className="font-mono font-normal">
                    {headerName}
                  </Badge>
                ))}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onTest && (
            <Button type="button" variant="outline" size="sm" disabled={testing} onClick={onTest}>
              {testing ? <Spinner data-icon="inline-start" /> : <PlugZapIcon data-icon="inline-start" />}
              Test connection
            </Button>
          )}
          {onPair && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite}
              title={writeTitle()}
              className={writeBtnClass}
              onClick={onPair}
            >
              <KeyRoundIcon data-icon="inline-start" />
              Pair with code
            </Button>
          )}
          {profile.auth_mode === "OAuth2AuthCode" && onStartOAuth && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite || oauthStarting}
              title={writeTitle()}
              className={writeBtnClass}
              onClick={onStartOAuth}
            >
              {oauthStarting ? <Spinner data-icon="inline-start" /> : <ExternalLinkIcon data-icon="inline-start" />}
              {profile.oauth_connected ? "Reconnect OAuth" : "Connect with OAuth"}
            </Button>
          )}
          {profile.auth_mode === "OAuth2AuthCode" && profile.oauth_connected && onDisconnectOAuth && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!canWrite || oauthDisconnecting}
                  title={writeTitle("Disconnect")}
                  className={writeBtnClass}
                >
                  {oauthDisconnecting ? <Spinner data-icon="inline-start" /> : <UnlinkIcon data-icon="inline-start" />}
                  Disconnect
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Disconnect OAuth for {profile.name}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Stored OAuth tokens for this profile will be removed. You will need to connect again before running AI requests.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={onDisconnectOAuth}>Disconnect</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          {onEdit && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!canWrite}
              aria-label={`Edit ${profile.name}`}
              title={writeTitle(`Edit ${profile.name}`)}
              className={writeBtnClass}
              onClick={onEdit}
            >
              <PencilIcon />
            </Button>
          )}
          {onDelete && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={!canWrite || deleting}
                  aria-label={`Delete ${profile.name}`}
                  title={writeTitle(`Delete ${profile.name}`)}
                  className={cn("text-destructive", writeBtnClass)}
                >
                  {deleting ? <Spinner /> : <Trash2Icon />}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete {profile.name}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Escalation paths referencing this profile will stop using it until reassigned or switched to the default profile.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={onDelete}>Delete profile</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      {testResult && (
        <div
          role="status"
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-xs",
            testResult.ok
              ? "border-ok/30 bg-ok/5 text-foreground"
              : "border-critical/30 bg-critical/5 text-critical",
          )}
        >
          {testResult.ok ? (
            <CheckCircle2Icon className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
          ) : (
            <AlertCircleIcon className="size-3.5 shrink-0 text-critical" aria-hidden="true" />
          )}
          {testResult.ok ? (
            <>
              <span className="font-medium">Connection ok</span>
              <span className="text-muted-foreground">
                {testResult.ready ? "Ready" : "Not ready"}
                {testResult.version ? ` · v${testResult.version}` : ""}
                {` · ${testResult.latency_ms} ms`}
                {testResult.instance_id ? ` · ${testResult.instance_id}` : ""}
              </span>
            </>
          ) : (
            <span>{testResult.error || `Connection failed (${testResult.latency_ms} ms)`}</span>
          )}
        </div>
      )}
    </li>
  );
}

/** Presentational list of AI profiles, exported so tests can verify badges and secret redaction. */
export function AiProfilesList({
  profiles,
  canWrite = true,
  testResults = {},
  testingId,
  oauthStartingId,
  oauthDisconnectingId,
  deletingId,
  onTest,
  onPair,
  onStartOAuth,
  onDisconnectOAuth,
  onEdit,
  onDelete,
}: {
  profiles: AiProfileView[];
  canWrite?: boolean;
  testResults?: Record<string, AiProfileTestResult>;
  testingId?: string | null;
  oauthStartingId?: string | null;
  oauthDisconnectingId?: string | null;
  deletingId?: string | null;
  onTest?: (profile: AiProfileView) => void;
  onPair?: (profile: AiProfileView) => void;
  onStartOAuth?: (profile: AiProfileView) => void;
  onDisconnectOAuth?: (profile: AiProfileView) => void;
  onEdit?: (profile: AiProfileView) => void;
  onDelete?: (profile: AiProfileView) => void;
}) {
  if (profiles.length === 0) {
    return (
      <Panel>
        <EmptyState title="No AI backends configured">
          Connect a self-hosted or remote OpenCode server to enable incident briefs, copilot sessions, and config drafts.
        </EmptyState>
      </Panel>
    );
  }
  return (
    <Panel className="overflow-hidden">
      <ul className="divide-y">
        {profiles.map((profile) => (
          <AiProfileRow
            key={profile.id}
            profile={profile}
            canWrite={canWrite}
            testResult={testResults[profile.id]}
            testing={testingId === profile.id}
            oauthStarting={oauthStartingId === profile.id}
            oauthDisconnecting={oauthDisconnectingId === profile.id}
            deleting={deletingId === profile.id}
            onTest={onTest ? () => onTest(profile) : undefined}
            onPair={onPair ? () => onPair(profile) : undefined}
            onStartOAuth={onStartOAuth ? () => onStartOAuth(profile) : undefined}
            onDisconnectOAuth={onDisconnectOAuth ? () => onDisconnectOAuth(profile) : undefined}
            onEdit={onEdit ? () => onEdit(profile) : undefined}
            onDelete={onDelete ? () => onDelete(profile) : undefined}
          />
        ))}
      </ul>
    </Panel>
  );
}

export function PairProfileDialog({
  profile,
  onClose,
}: {
  profile: AiProfileView | null;
  onClose: () => void;
}) {
  const [code, setCode] = useState("");
  const pair = usePairAiProfile();
  const resetPair = pair.reset;

  useEffect(() => {
    setCode("");
    resetPair();
  }, [profile?.id, resetPair]);

  const handleClose = () => {
    setCode("");
    resetPair();
    onClose();
  };

  const submit = () => {
    if (!profile || !code.trim()) return;
    pair.mutate(
      { id: profile.id, code: code.trim() },
      {
        onSuccess: (res) => {
          toast.success(res.paired ? `Paired ${profile.name}` : `Updated pairing for ${profile.name}`);
          setCode("");
          resetPair();
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open={Boolean(profile)} onOpenChange={(open) => !open && handleClose()}>
      <DialogContent key={profile?.id ?? "closed"} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pair with code</DialogTitle>
          <DialogDescription>
            Paste a one-time pairing code generated by OpenCode for{" "}
            <span className="font-medium text-foreground">{profile?.name}</span>.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <TextField
            id="ai-pair-code"
            label="Pairing code"
            type="password"
            mono
            autoComplete="one-time-code"
            placeholder="Paste one-time code"
            value={code}
            onChange={setCode}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={handleClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!code.trim() || pair.isPending}>
              {pair.isPending && <Spinner data-icon="inline-start" />}
              Pair profile
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AiProfileDialog({
  open,
  editing,
  onClose,
}: {
  open: boolean;
  editing: AiProfileView | null;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<AiProfileDraft>(() => createAiProfileDraft(editing));
  const [submitted, setSubmitted] = useState(false);
  const [headerNameDraft, setHeaderNameDraft] = useState("");
  const [headerValueDraft, setHeaderValueDraft] = useState("");

  const createProfile = useCreateAiProfile();
  const updateProfile = useUpdateAiProfile();
  const agentsQuery = useAiProfileAgents(open && editing ? editing.id : null);
  const agents = agentsQuery.data?.agents ?? [];

  const patch = (partial: Partial<AiProfileDraft>) => setDraft((prev) => ({ ...prev, ...partial }));
  const errors = validateDraft(draft);
  const hasErrors = Object.keys(errors).length > 0;
  const saving = createProfile.isPending || updateProfile.isPending;

  const activeSavedHeaders = draft.saved_header_names.filter(
    (name) => !draft.remove_extra_headers.includes(name),
  );

  const toggleRemoveSavedHeader = (name: string) => {
    setDraft((prev) => {
      const removed = prev.remove_extra_headers.includes(name)
        ? prev.remove_extra_headers.filter((h) => h !== name)
        : [...prev.remove_extra_headers, name];
      return { ...prev, remove_extra_headers: removed };
    });
  };

  const addHeaderPair = () => {
    const name = headerNameDraft.trim();
    const value = headerValueDraft.trim();
    if (!name || !value) return;
    setDraft((prev) => ({
      ...prev,
      new_headers: [...prev.new_headers.filter((h) => h.name.toLowerCase() !== name.toLowerCase()), { name, value }],
      remove_extra_headers: prev.remove_extra_headers.filter((h) => h !== name),
    }));
    setHeaderNameDraft("");
    setHeaderValueDraft("");
  };

  const removeNewHeader = (name: string) => {
    setDraft((prev) => ({
      ...prev,
      new_headers: prev.new_headers.filter((h) => h.name !== name),
    }));
  };

  const submit = () => {
    setSubmitted(true);
    if (hasErrors) return;
    const payload = buildAiProfileInput(draft);
    if (editing) {
      updateProfile.mutate(
        { id: editing.id, ...payload },
        {
          onSuccess: () => {
            toast.success(`Updated ${payload.name}`);
            onClose();
          },
        },
      );
    } else {
      createProfile.mutate(payload, {
        onSuccess: () => {
          toast.success(`Added ${payload.name}`);
          onClose();
        },
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>{editing ? `Edit ${editing.name}` : "Add OpenCode profile"}</DialogTitle>
          <DialogDescription>
            Secrets and header values are write-only and are never returned after saving.
          </DialogDescription>
        </DialogHeader>

        <form
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <FieldGroup className="gap-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField
                  id="ai-profile-name"
                  label="Name"
                  required
                  placeholder="Primary OpenCode"
                  value={draft.name}
                  onChange={(name) => patch({ name })}
                  error={submitted ? errors.name : undefined}
                />
                <TextField
                  id="ai-profile-base-url"
                  label="Base URL"
                  type="url"
                  inputMode="url"
                  required
                  mono
                  placeholder="https://opencode.example.com"
                  value={draft.base_url}
                  onChange={(base_url) => patch({ base_url })}
                  error={submitted ? errors.base_url : undefined}
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <TextField
                  id="ai-profile-timeout"
                  label="Timeout (ms)"
                  inputMode="numeric"
                  placeholder="30000"
                  value={draft.timeout_ms}
                  onChange={(timeout_ms) => patch({ timeout_ms })}
                  error={submitted ? errors.timeout_ms : undefined}
                />
                <TextField
                  id="ai-profile-location"
                  label="Location directory"
                  mono
                  placeholder="/workspace"
                  value={draft.location_directory}
                  onChange={(location_directory) => patch({ location_directory })}
                  description="Optional remote working directory passed to OpenCode."
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <SwitchField
                  id="ai-profile-enabled"
                  label="Enabled"
                  description="Disabled profiles cannot be used for new briefs or chats."
                  checked={draft.enabled}
                  onChange={(enabled) => patch({ enabled })}
                />
                <SwitchField
                  id="ai-profile-default"
                  label="Default profile"
                  description="Used by paths that do not pick a specific profile."
                  checked={draft.is_default}
                  onChange={(is_default) => patch({ is_default })}
                />
              </div>

              <div className="flex flex-col gap-4 border-t pt-5">
                <Field>
                  <FieldLabel htmlFor="ai-profile-auth-mode">Authentication mode</FieldLabel>
                  <Picker
                    id="ai-profile-auth-mode"
                    value={draft.auth_mode}
                    options={AI_AUTH_MODES.map((mode) => ({
                      value: mode,
                      label: aiAuthModeLabel(mode),
                    }))}
                    onChange={(auth_mode) =>
                      patch({ auth_mode, auth_secret: "", clear_auth_secret: false, client_secret: "", clear_client_secret: false })
                    }
                  />
                </Field>

                {(draft.auth_mode === "Basic" || draft.auth_mode === "Bearer") && (
                  <div className="flex flex-col gap-2">
                    <TextField
                      id="ai-profile-auth-secret"
                      label={draft.auth_mode === "Basic" ? "Basic credentials" : "Bearer token"}
                      type="password"
                      autoComplete="new-password"
                      disabled={draft.clear_auth_secret}
                      placeholder={
                        editing?.auth_configured
                          ? "Saved (leave blank to keep)"
                          : draft.auth_mode === "Basic"
                            ? "username:password"
                            : "Enter bearer token"
                      }
                      value={draft.auth_secret}
                      onChange={(auth_secret) => patch({ auth_secret })}
                    />
                    {editing?.auth_configured && (
                      <label className="flex w-fit items-center gap-2 text-sm text-muted-foreground">
                        <input
                          type="checkbox"
                          className="size-4 rounded border-input accent-primary"
                          checked={draft.clear_auth_secret}
                          onChange={(e) => patch({ clear_auth_secret: e.target.checked, auth_secret: "" })}
                        />
                        Clear saved secret
                      </label>
                    )}
                  </div>
                )}

                {isOAuthMode(draft.auth_mode) && (
                  <div className="flex flex-col gap-4 rounded-lg border bg-muted/20 p-4">
                    <TextField
                      id="ai-profile-issuer-url"
                      label="Issuer URL"
                      type="url"
                      mono
                      placeholder="https://idp.example.com"
                      value={draft.issuer_url}
                      onChange={(issuer_url) => patch({ issuer_url })}
                    />
                    <div className="grid gap-4 sm:grid-cols-2">
                      {draft.auth_mode === "OAuth2AuthCode" && (
                        <TextField
                          id="ai-profile-auth-endpoint"
                          label="Authorization endpoint (optional)"
                          type="url"
                          mono
                          placeholder="https://idp.example.com/oauth2/authorize"
                          value={draft.authorization_endpoint}
                          onChange={(authorization_endpoint) => patch({ authorization_endpoint })}
                        />
                      )}
                      <TextField
                        id="ai-profile-token-endpoint"
                        label="Token endpoint (optional)"
                        type="url"
                        mono
                        placeholder="https://idp.example.com/oauth2/token"
                        value={draft.token_endpoint}
                        onChange={(token_endpoint) => patch({ token_endpoint })}
                      />
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <TextField
                        id="ai-profile-client-id"
                        label="Client ID"
                        mono
                        placeholder="triage-opencode"
                        value={draft.client_id}
                        onChange={(client_id) => patch({ client_id })}
                      />
                      <div className="flex flex-col gap-2">
                        <TextField
                          id="ai-profile-client-secret"
                          label="Client secret"
                          type="password"
                          autoComplete="new-password"
                          disabled={draft.clear_client_secret}
                          placeholder={
                            editing?.oauth_config?.client_secret_configured
                              ? "Saved (leave blank to keep)"
                              : "Enter client secret"
                          }
                          value={draft.client_secret}
                          onChange={(client_secret) => patch({ client_secret })}
                        />
                        {editing?.oauth_config?.client_secret_configured && (
                          <label className="flex w-fit items-center gap-2 text-sm text-muted-foreground">
                            <input
                              type="checkbox"
                              className="size-4 rounded border-input accent-primary"
                              checked={draft.clear_client_secret}
                              onChange={(e) => patch({ clear_client_secret: e.target.checked, client_secret: "" })}
                            />
                            Clear saved client secret
                          </label>
                        )}
                      </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <TextField
                        id="ai-profile-scopes"
                        label="Scopes"
                        mono
                        placeholder="openid profile email"
                        value={draft.scopes}
                        onChange={(scopes) => patch({ scopes })}
                      />
                      <TextField
                        id="ai-profile-audience"
                        label="Audience (optional)"
                        mono
                        placeholder="https://opencode.example.com"
                        value={draft.audience}
                        onChange={(audience) => patch({ audience })}
                      />
                    </div>
                    <Field>
                      <FieldLabel htmlFor="ai-profile-token-source">Token source</FieldLabel>
                      <Picker
                        id="ai-profile-token-source"
                        value={draft.token_source}
                        options={[
                          { value: "AccessToken", label: "Access token (AccessToken)" },
                          { value: "IdToken", label: "ID token (IdToken)" },
                        ]}
                        onChange={(token_source) => patch({ token_source })}
                      />
                      <FieldDescription>
                        Use ID token when authenticating behind an OIDC proxy such as oauth2-proxy that expects an IdToken.
                      </FieldDescription>
                    </Field>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-3 border-t pt-5">
                <div>
                  <h3 className="text-sm font-medium">Protected proxy headers</h3>
                  <p className="text-xs text-muted-foreground">
                    Add custom headers such as X-Proxy-Token or CF-Access-Client-Id. Values are write-only.
                  </p>
                </div>

                {draft.saved_header_names.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      Saved headers ({activeSavedHeaders.length} kept)
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {draft.saved_header_names.map((name) => {
                        const markedRemoved = draft.remove_extra_headers.includes(name);
                        return (
                          <Badge
                            key={name}
                            variant={markedRemoved ? "outline" : "secondary"}
                            className={cn("gap-1 pr-1 font-mono font-normal", markedRemoved && "line-through opacity-60")}
                          >
                            {name}
                            <button
                              type="button"
                              aria-label={markedRemoved ? `Keep header ${name}` : `Remove header ${name}`}
                              onClick={() => toggleRemoveSavedHeader(name)}
                              className="grid size-4 place-items-center rounded-sm hover:bg-foreground/10"
                            >
                              <XIcon className="size-3" />
                            </button>
                          </Badge>
                        );
                      })}
                    </div>
                  </div>
                )}

                {draft.new_headers.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {draft.new_headers.map((entry) => (
                      <Badge key={entry.name} variant="info" className="gap-1 pr-1 font-mono font-normal">
                        {entry.name}: ••••••
                        <button
                          type="button"
                          aria-label={`Discard new header ${entry.name}`}
                          onClick={() => removeNewHeader(entry.name)}
                          className="grid size-4 place-items-center rounded-sm hover:bg-foreground/10"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                )}

                <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <Input
                    aria-label="Header name"
                    placeholder="CF-Access-Client-Id"
                    value={headerNameDraft}
                    onChange={(e) => setHeaderNameDraft(e.target.value)}
                    className="bg-card font-mono text-xs"
                  />
                  <Input
                    type="password"
                    aria-label="Header value"
                    placeholder="Header value"
                    autoComplete="new-password"
                    value={headerValueDraft}
                    onChange={(e) => setHeaderValueDraft(e.target.value)}
                    className="bg-card font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!headerNameDraft.trim() || !headerValueDraft.trim()}
                    onClick={addHeaderPair}
                  >
                    <PlusIcon data-icon="inline-start" />
                    Add header
                  </Button>
                </div>
              </div>

              <div className="flex flex-col gap-4 border-t pt-5">
                <h3 className="text-sm font-medium">Agent &amp; policy</h3>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-2">
                    <TextField
                      id="ai-profile-default-agent"
                      label="Default agent"
                      mono
                      placeholder="build"
                      value={draft.default_agent}
                      onChange={(default_agent) => patch({ default_agent })}
                    />
                    {editing && agents.length > 0 && (
                      <Picker
                        aria-label="Pick discovered OpenCode agent"
                        size="sm"
                        value={agents.some((a) => a.id === draft.default_agent) ? draft.default_agent : ""}
                        none="Select from server agents…"
                        options={agents.map((a) => ({
                          value: a.id,
                          label: a.name ? `${a.name} (${a.id})` : a.id,
                        }))}
                        onChange={(value) => {
                          if (value) patch({ default_agent: value });
                        }}
                      />
                    )}
                  </div>
                  <TextField
                    id="ai-profile-default-model"
                    label="Default model"
                    mono
                    placeholder="provider/model"
                    value={draft.default_model}
                    onChange={(default_model) => patch({ default_model })}
                  />
                </div>

                <Field>
                  <FieldLabel htmlFor="ai-profile-permission-policy">Permission policy</FieldLabel>
                  <Picker
                    id="ai-profile-permission-policy"
                    value={draft.permission_policy}
                    options={AI_PERMISSION_POLICIES.map((policy) => ({
                      value: policy,
                      label: aiPermissionPolicyLabel(policy),
                    }))}
                    onChange={(permission_policy) => patch({ permission_policy })}
                  />
                  <FieldDescription>
                    Read-only prevents tool writes. Approval required pauses mutating actions until a responder approves them.
                  </FieldDescription>
                </Field>

                <SwitchField
                  id="ai-profile-allow-media"
                  label="Allow media evidence (snapshot analysis)"
                  description="Disabled by default for privacy. Sending snapshots to OpenCode requires opt-in on both this profile and the escalation path."
                  checked={draft.allow_media_evidence}
                  onChange={(allow_media_evidence) => patch({ allow_media_evidence })}
                />
              </div>
            </FieldGroup>
          </div>

          <DialogFooter className="border-t px-6 py-4">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Spinner data-icon="inline-start" />}
              {editing ? "Save changes" : "Add profile"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AiProfilesPanel() {
  const canRead = useCan("config:read");
  const canWrite = useCan("config:write");
  const query = useAiProfiles();
  const testProfile = useTestAiProfile();
  const deleteProfile = useDeleteAiProfile();
  const startOAuth = useStartAiProfileOAuth();
  const disconnectOAuth = useDisconnectAiProfileOAuth();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<AiProfileView | null>(null);
  const [pairing, setPairing] = useState<AiProfileView | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AiProfileTestResult>>({});

  if (!canRead) return null;

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = (profile: AiProfileView) => {
    setEditing(profile);
    setDialogOpen(true);
  };

  const handleTest = (profile: AiProfileView) => {
    testProfile.mutate(profile.id, {
      onSuccess: (result) => {
        setTestResults((prev) => ({ ...prev, [profile.id]: result }));
      },
      onError: (err) => {
        setTestResults((prev) => ({
          ...prev,
          [profile.id]: {
            ok: false,
            version: "",
            instance_id: "",
            ready: false,
            latency_ms: 0,
            auth_status: profile.auth_status,
            error: err.message,
          },
        }));
      },
    });
  };

  const handleStartOAuth = (profile: AiProfileView) => {
    startOAuth.mutate(
      { id: profile.id, return_to: buildOAuthReturnTo() },
      {
        onSuccess: (res) => {
          window.location.assign(res.authorize_url);
        },
      },
    );
  };

  const handleDisconnectOAuth = (profile: AiProfileView) => {
    disconnectOAuth.mutate(profile.id, {
      onSuccess: () => {
        toast.success(`Disconnected OAuth for ${profile.name}`);
      },
    });
  };

  const handleDelete = (profile: AiProfileView) => {
    deleteProfile.mutate(profile.id, {
      onSuccess: () => {
        toast.success(`Deleted ${profile.name}`);
      },
    });
  };

  return (
    <Section
      title={
        <span className="inline-flex items-center gap-2">
          <SparklesIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          AI Backends (OpenCode)
        </span>
      }
      description="Bring your own OpenCode server profiles for incident briefs, copilot sessions, and configuration drafts. Secrets are write-only."
      actions={
        <CommandButton scope="config:write" size="sm" onClick={openCreate}>
          <PlusIcon data-icon="inline-start" />
          Add profile
        </CommandButton>
      }
    >
      <Loaded query={query} rows={2}>
        {(profiles) => (
          <AiProfilesList
            profiles={profiles}
            canWrite={canWrite}
            testResults={testResults}
            testingId={testProfile.isPending ? testProfile.variables ?? null : null}
            oauthStartingId={startOAuth.isPending ? startOAuth.variables?.id ?? null : null}
            oauthDisconnectingId={disconnectOAuth.isPending ? disconnectOAuth.variables ?? null : null}
            deletingId={deleteProfile.isPending ? deleteProfile.variables ?? null : null}
            onTest={handleTest}
            onPair={setPairing}
            onStartOAuth={handleStartOAuth}
            onDisconnectOAuth={handleDisconnectOAuth}
            onEdit={openEdit}
            onDelete={handleDelete}
          />
        )}
      </Loaded>

      {dialogOpen && (
        <AiProfileDialog
          key={editing?.id ?? "new"}
          open={dialogOpen}
          editing={editing}
          onClose={() => setDialogOpen(false)}
        />
      )}
      {pairing && (
        <PairProfileDialog
          key={pairing.id}
          profile={pairing}
          onClose={() => setPairing(null)}
        />
      )}
    </Section>
  );
}
