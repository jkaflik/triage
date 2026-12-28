import { ArrowLeftIcon, CheckIcon, ShieldCheckIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Logo } from "@/components/shell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { UserAvatar } from "@/components/user-avatar";
import { ApiError } from "@/lib/http";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import { useSession } from "@/lib/session";

export interface OAuthConsentChallenge {
  consent_nonce: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scopes: string[];
  actor: string;
  approve_endpoint?: string;
}

export interface OAuthAuthorizeRedirect {
  redirect_to: string;
}

const SCOPE_DESCRIPTIONS: Record<string, TranslationKey> = {
  "incidents:read": "oauth.scopeIncidentsRead",
  "incidents:write": "oauth.scopeIncidentsWrite",
  "devices:write": "oauth.scopeDevicesWrite",
  "config:read": "oauth.scopeConfigRead",
  "config:write": "oauth.scopeConfigWrite",
  "simulator:write": "oauth.scopeSimulatorWrite",
  admin: "oauth.scopeAdmin",
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_NATIVE_SCHEMES = new Set(["triage:", "opencode:", "cursor:"]);

/**
 * Extracts the raw query string when `window.location.hash` points to `#/oauth/authorize`.
 * Returns `null` for any other route.
 */
export function extractOAuthAuthorizeQuery(hash: string): string | null {
  const normalized = hash.replace(/^#/, "");
  const qIndex = normalized.indexOf("?");
  const rawPath = (qIndex >= 0 ? normalized.slice(0, qIndex) : normalized).replace(/\/+$/, "");
  if (rawPath !== "/oauth/authorize" && rawPath !== "oauth/authorize") return null;
  return qIndex >= 0 ? normalized.slice(qIndex + 1) : "";
}

/**
 * Mirrors server-side OAuth 2.1 callback policy (`api/apps/triage-server/oauth.blood`):
 * permits `https://`, exact loopback `http://`, and allowlisted native schemes (`triage://`,
 * `opencode://`, `cursor://`), rejecting control characters, fragments, and userinfo.
 * When `expectedBase` is supplied, also verifies the destination matches the registered callback.
 */
export function isSafeOAuthRedirect(rawUrl: string, expectedBase?: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u0020\u007f]/.test(trimmed) || trimmed.includes("#") || trimmed.includes("@")) {
    return false;
  }
  if (expectedBase !== undefined) {
    const base = expectedBase.trim();
    const sep = base.includes("?") ? "&" : "?";
    if (trimmed !== base && !trimmed.startsWith(`${base}${sep}`)) {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    return ALLOWED_NATIVE_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function describeCallbackOrigin(redirectUri: string): string {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
    return `${parsed.protocol}//${parsed.host || parsed.pathname.replace(/^\/+/, "")}`;
  } catch {
    return redirectUri;
  }
}

export function OAuthAuthorizePage({
  rawQuery,
  onRedirect = (url: string) => window.location.assign(url),
}: {
  rawQuery: string;
  onRedirect?: (url: string) => void;
}) {
  const { state, signOut } = useSession();
  const { t } = useI18n();
  const [challenge, setChallenge] = useState<OAuthConsentChallenge | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const client = state.phase === "ready" ? state.client : null;
  const me = state.phase === "ready" ? state.me : null;

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setChallenge(null);

    const path = rawQuery ? `/oauth/authorize?${rawQuery}` : "/oauth/authorize";
    client
      .query<OAuthConsentChallenge>(path)
      .then((res) => {
        if (cancelled) return;
        if (!isSafeOAuthRedirect(res.redirect_uri)) {
          setLoadError(t("oauth.invalidRedirect"));
          setLoading(false);
          return;
        }
        setChallenge(res);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const msg = error instanceof ApiError ? error.message : (error as Error).message || t("oauth.loadFailed");
          setLoadError(msg);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, rawQuery, t]);

  async function submit(decision: "approve" | "deny") {
    if (!client || !challenge || submitting) return;
    setSubmitting(decision);
    setSubmitError(null);
    try {
      const res = await client.probe<OAuthAuthorizeRedirect>(challenge.approve_endpoint || "/oauth/authorize", {
        consent_nonce: challenge.consent_nonce,
        decision,
      });
      if (!res?.redirect_to || !isSafeOAuthRedirect(res.redirect_to, challenge.redirect_uri)) {
        setSubmitError(t("oauth.invalidRedirect"));
        setSubmitting(null);
        return;
      }
      onRedirect(res.redirect_to);
    } catch (error: unknown) {
      const msg = error instanceof ApiError ? error.message : (error as Error).message || t("oauth.submitFailed");
      setSubmitError(msg);
      setSubmitting(null);
    }
  }

  const displayName = me?.profile?.display_name?.trim() || me?.actor || "";

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-6 rounded-xl border bg-card p-6 shadow-sm sm:p-8">
        <div className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-2.5 text-base font-semibold tracking-[-0.02em]">
            <Logo />
            Triage
          </span>
          {me && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <UserAvatar name={displayName} avatarUrl={me.profile?.avatar_data_url} size="sm" />
              <span className="max-w-[14ch] truncate font-medium text-foreground">{displayName}</span>
            </div>
          )}
        </div>

        {loading && (
          <div className="flex flex-col items-center gap-3 py-10 text-sm text-muted-foreground" role="status">
            <Spinner className="size-5" />
            <span>{t("oauth.loading")}</span>
          </div>
        )}

        {!loading && loadError && (
          <div className="flex flex-col gap-5">
            <Alert variant="destructive">
              <AlertTitle>{t("oauth.errorTitle")}</AlertTitle>
              <AlertDescription>{loadError}</AlertDescription>
            </Alert>
            <div className="flex items-center justify-between gap-3">
              <Button
                variant="outline"
                onClick={() => {
                  window.location.hash = "#/incidents";
                }}
              >
                <ArrowLeftIcon data-icon="inline-start" />
                {t("oauth.backToTriage")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => signOut()}>
                {t("oauth.switchAccount")}
              </Button>
            </div>
          </div>
        )}

        {!loading && challenge && (
          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <ShieldCheckIcon className="size-4 text-primary" aria-hidden="true" />
                <span>{t("oauth.eyebrow")}</span>
              </div>
              <h1 className="text-xl font-semibold tracking-[-0.02em] break-words">
                {t("oauth.heading", { client: challenge.client_name || challenge.client_id })}
              </h1>
              <p className="font-mono text-[11px] break-all text-muted-foreground">{challenge.client_id}</p>
              <p className="text-sm text-muted-foreground">
                {t("oauth.subtitle", { actor: displayName || challenge.actor })}
              </p>
            </div>

            <div className="flex flex-col gap-2 rounded-lg border bg-muted/35 p-3.5">
              <span className="text-xs font-medium text-muted-foreground">{t("oauth.permissionsHeading")}</span>
              <ul className="flex flex-col gap-2 text-sm">
                {challenge.scopes.map((scope) => {
                  const key = SCOPE_DESCRIPTIONS[scope];
                  return (
                    <li key={scope} className="flex items-start gap-2">
                      <CheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                      <div className="flex min-w-0 flex-col">
                        <span className="font-medium text-foreground">{key ? t(key) : scope}</span>
                        {key && <span className="font-mono text-[11px] text-muted-foreground">{scope}</span>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              <span>
                {t("oauth.redirectNotice")}{" "}
                <strong className="font-semibold text-foreground">{describeCallbackOrigin(challenge.redirect_uri)}</strong>
              </span>
              <code className="rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] break-all text-foreground">
                {challenge.redirect_uri}
              </code>
            </div>

            {submitError && (
              <Alert variant="destructive">
                <AlertTitle>{t("oauth.errorTitle")}</AlertTitle>
                <AlertDescription>{submitError}</AlertDescription>
              </Alert>
            )}

            <div className="flex flex-col-reverse gap-2.5 pt-1 sm:flex-row sm:justify-end">
              <Button variant="outline" disabled={submitting !== null} onClick={() => void submit("deny")}>
                {submitting === "deny" ? <Spinner className="size-4" /> : <XIcon data-icon="inline-start" />}
                {t("oauth.deny")}
              </Button>
              <Button disabled={submitting !== null} onClick={() => void submit("approve")}>
                {submitting === "approve" ? <Spinner className="size-4" /> : <CheckIcon data-icon="inline-start" />}
                {t("oauth.approve")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
