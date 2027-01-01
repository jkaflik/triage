import { cn } from "cn";
import { ChevronDownIcon, KeyRoundIcon, LogInIcon, PlayIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SwitchField, TextField } from "@/components/forms";
import { Logo } from "@/components/shell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { useI18n, type Locale, type TranslationKey } from "@/lib/i18n";
import { useSession, type SignInProblem } from "@/lib/session";
import type { AuthConfig } from "@/lib/types";

const PROBLEM_KEYS: Record<SignInProblem, { title: TranslationKey; text: TranslationKey }> = {
  unreachable: { title: "signIn.problemUnreachableTitle", text: "signIn.problemUnreachableText" },
  expired: { title: "signIn.problemExpiredTitle", text: "signIn.problemExpiredText" },
  rejected: { title: "signIn.problemRejectedTitle", text: "signIn.problemRejectedText" },
  sso: { title: "signIn.problemSsoTitle", text: "signIn.problemSsoText" },
  logout: { title: "signIn.problemLogoutTitle", text: "signIn.problemLogoutText" },
};

function LocaleToggle() {
  const { locale, setPreference, t } = useI18n();
  const options: { value: Locale; label: string }[] = [
    { value: "en", label: "EN" },
    { value: "pl", label: "PL" },
  ];
  return (
    <div
      role="group"
      aria-label={t("signIn.languageAria")}
      className="inline-flex items-center rounded-md border bg-card p-0.5 text-xs font-medium shadow-xs"
    >
      {options.map((opt) => {
        const active = locale === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => setPreference(opt.value)}
            className={cn(
              "rounded-[5px] px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SignInPage({
  config,
  problem,
  detail,
  oauthAuthorize = false,
}: {
  config: AuthConfig | null;
  problem?: SignInProblem;
  detail?: string;
  oauthAuthorize?: boolean;
}) {
  const { baseUrl, setBaseUrl, signInWithToken, signInWithSso, startDemo, retry } = useSession();
  const { t } = useI18n();
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<"token" | "sso" | null>(null);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [url, setUrl] = useState(baseUrl);
  const autoSsoStarted = useRef(false);

  const ssoEnabled = Boolean(config?.enabled);
  const tokenFormOpen = !ssoEnabled || showTokenForm;

  // When arriving from an MCP/OAuth `/oauth/authorize` browser redirect with OIDC enabled
  // and no prior sign-in failure, immediately continue to the identity provider so the user
  // lands straight back on the OAuth consent screen after signing in.
  useEffect(() => {
    if (!oauthAuthorize || !ssoEnabled || problem || autoSsoStarted.current) return;
    autoSsoStarted.current = true;
    setBusy("sso");
    setSsoError(null);
    void signInWithSso().catch((error: unknown) => {
      setSsoError((error as Error).message);
      setBusy(null);
    });
  }, [oauthAuthorize, ssoEnabled, problem, signInWithSso]);

  if (oauthAuthorize && ssoEnabled && !problem && !ssoError && busy === "sso") {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background px-6 text-sm text-muted-foreground" role="status">
        <Spinner className="size-5" />
        <span>{t("oauth.redirectingToSignIn")}</span>
      </main>
    );
  }
  const notice = ssoError
    ? { title: t(PROBLEM_KEYS.sso.title), text: ssoError }
    : problem && {
        title: t(PROBLEM_KEYS[problem].title),
        text: problem === "sso" && detail ? detail : t(PROBLEM_KEYS[problem].text),
      };

  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="flex flex-col justify-between gap-12 bg-sidebar p-8 text-sidebar-strong lg:p-12">
        <span className="flex items-center gap-2.5 text-lg font-semibold tracking-[-0.02em]">
          <Logo />
          Triage
        </span>
        <p className="max-w-[18ch] text-3xl/9 font-semibold tracking-[-0.028em] text-balance lg:text-[2.75rem]/12">
          {t("signIn.tagline")}
        </p>
        <p className="hidden max-w-[42ch] text-sm text-sidebar-foreground lg:block">{t("signIn.subtitle")}</p>
      </div>
      <main className="relative flex items-center justify-center px-6 py-12">
        <div className="absolute top-6 right-6">
          <LocaleToggle />
        </div>
        <div className="flex w-full max-w-sm flex-col gap-7">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">
            {config ? t("signIn.heading") : t("signIn.connectHeading")}
          </h1>
          {notice && (
            <Alert variant={problem === "expired" && !ssoError ? "default" : "destructive"}>
              <AlertTitle>{notice.title}</AlertTitle>
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          {problem === "unreachable" && config && (
            <Button variant="outline" size="lg" className="w-full" onClick={retry}>
              <RefreshCwIcon data-icon="inline-start" />
              {t("common.tryAgain")}
            </Button>
          )}
          {ssoEnabled && (
            <Button
              size="lg"
              className="w-full"
              disabled={busy !== null}
              onClick={() => {
                setBusy("sso");
                setSsoError(null);
                signInWithSso().catch((error: Error) => {
                  setSsoError(error.message);
                  setBusy(null);
                });
              }}
            >
              {busy === "sso" ? <Spinner data-icon="inline-start" /> : <LogInIcon data-icon="inline-start" />}
              {t("signIn.ssoButton")}
            </Button>
          )}
          {config && !ssoEnabled && config.proxy_auth_enabled && (
            <p className="text-sm text-muted-foreground">{t("signIn.proxyNote")}</p>
          )}
          {config && ssoEnabled && (
            <div className="flex flex-col gap-4">
              <button
                type="button"
                aria-expanded={showTokenForm}
                aria-controls="api-token-panel"
                onClick={() => setShowTokenForm((open) => !open)}
                className="flex w-fit items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
              >
                <KeyRoundIcon className="size-3.5" aria-hidden="true" />
                {showTokenForm ? t("signIn.hideApiToken") : t("signIn.useApiToken")}
                <ChevronDownIcon className={cn("size-3.5 transition-transform", showTokenForm && "rotate-180")} aria-hidden="true" />
              </button>
              {tokenFormOpen && (
                <form
                  id="api-token-panel"
                  className="flex flex-col gap-5 rounded-lg border bg-card p-5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setBusy("token");
                    void signInWithToken(token.trim(), remember).finally(() => setBusy(null));
                  }}
                >
                  <FieldGroup>
                    <TextField
                      id="token"
                      label={t("signIn.apiTokenLabel")}
                      type="password"
                      autoComplete="current-password"
                      autoFocus
                      value={token}
                      onChange={setToken}
                    />
                    <SwitchField id="remember" label={t("signIn.remember")} checked={remember} onChange={setRemember} />
                  </FieldGroup>
                  <Button type="submit" size="lg" variant="outline" disabled={!token.trim() || busy !== null}>
                    {busy === "token" ? <Spinner data-icon="inline-start" /> : <KeyRoundIcon data-icon="inline-start" />}
                    {t("signIn.signInWithToken")}
                  </Button>
                </form>
              )}
            </div>
          )}
          {config && !ssoEnabled && (
            <form
              className="flex flex-col gap-5"
              onSubmit={(e) => {
                e.preventDefault();
                setBusy("token");
                void signInWithToken(token.trim(), remember).finally(() => setBusy(null));
              }}
            >
              <FieldGroup>
                <TextField
                  id="token"
                  label={t("signIn.apiTokenLabel")}
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={token}
                  onChange={setToken}
                />
                <SwitchField id="remember" label={t("signIn.remember")} checked={remember} onChange={setRemember} />
              </FieldGroup>
              <Button type="submit" size="lg" variant="default" disabled={!token.trim() || busy !== null}>
                {busy === "token" ? <Spinner data-icon="inline-start" /> : <KeyRoundIcon data-icon="inline-start" />}
                {t("signIn.signInWithToken")}
              </Button>
            </form>
          )}
          {!config && (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (url.trim() === baseUrl) retry();
                else setBaseUrl(url);
              }}
            >
              <TextField
                id="server"
                label={t("signIn.serverAddress")}
                type="url"
                inputMode="url"
                placeholder={window.location.origin}
                value={url}
                onChange={setUrl}
                description={t("signIn.serverAddressDesc")}
              />
              <Button type="submit" size="lg" variant="outline">
                <RefreshCwIcon data-icon="inline-start" />
                {t("common.tryAgain")}
              </Button>
            </form>
          )}
          <div className="flex flex-col items-start gap-2 border-t pt-6">
            <Button variant={config ? "ghost" : "default"} size={config ? "default" : "lg"} className={config ? "-ml-3" : "w-full"} onClick={startDemo}>
              <PlayIcon data-icon="inline-start" />
              {t("signIn.exploreDemo")}
            </Button>
            <p className="text-sm text-muted-foreground">{t("signIn.demoNote")}</p>
          </div>
        </div>
      </main>
    </div>
  );
}
