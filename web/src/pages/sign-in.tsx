import { KeyRoundIcon, LogInIcon, PlayIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { SwitchField, TextField } from "@/components/forms";
import { Logo } from "@/components/shell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { useSession, type SignInProblem } from "@/lib/session";
import type { AuthConfig } from "@/lib/types";

const PROBLEMS: Record<SignInProblem, { title: string; text: string }> = {
  unreachable: { title: "Cannot reach the Triage server", text: "Check that it is running and that the address is right." },
  expired: { title: "You have been signed out", text: "Your session ended. Sign in again to continue." },
  rejected: { title: "The server did not accept that sign-in", text: "Check the token, or ask whoever runs this server for access." },
  sso: { title: "Single sign-on did not finish", text: "Try again, or use an API token." },
};

export function SignInPage({ config, problem, detail }: { config: AuthConfig | null; problem?: SignInProblem; detail?: string }) {
  const { baseUrl, setBaseUrl, signInWithToken, signInWithSso, startDemo, retry } = useSession();
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<"token" | "sso" | null>(null);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [url, setUrl] = useState(baseUrl);
  const notice = ssoError ? { ...PROBLEMS.sso, text: ssoError } : problem && { ...PROBLEMS[problem], text: problem === "sso" && detail ? detail : PROBLEMS[problem].text };

  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="flex flex-col justify-between gap-12 bg-sidebar p-8 text-sidebar-strong lg:p-12">
        <span className="flex items-center gap-2.5 text-lg font-semibold tracking-[-0.02em]">
          <Logo />
          Triage
        </span>
        <p className="max-w-[18ch] text-3xl/9 font-semibold tracking-[-0.028em] text-balance lg:text-[2.75rem]/12">Know who has been told, and who is next.</p>
        <p className="hidden max-w-[42ch] text-sm text-sidebar-foreground lg:block">Self-hosted incident response. Your alerts, contacts and cameras stay on your own network.</p>
      </div>
      <main className="flex items-center justify-center px-6 py-12">
        <div className="flex w-full max-w-sm flex-col gap-7">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">{config ? "Sign in" : "Connect to your server"}</h1>
          {notice && (
            <Alert variant={problem === "expired" && !ssoError ? "default" : "destructive"}>
              <AlertTitle>{notice.title}</AlertTitle>
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          {config?.enabled && (
            <Button
              size="lg"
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
              Continue with single sign-on
            </Button>
          )}
          {config && !config.enabled && config.proxy_auth_enabled && <p className="text-sm text-muted-foreground">This server signs people in through your proxy. Reload the page to go through it again, or use an API token.</p>}
          {config && (
            <form
              className="flex flex-col gap-5"
              onSubmit={(e) => {
                e.preventDefault();
                setBusy("token");
                void signInWithToken(token.trim(), remember).finally(() => setBusy(null));
              }}
            >
              <FieldGroup>
                <TextField id="token" label="API token" type="password" autoComplete="current-password" autoFocus={!config.enabled} value={token} onChange={setToken} />
                <SwitchField id="remember" label="Stay signed in on this device" checked={remember} onChange={setRemember} />
              </FieldGroup>
              <Button type="submit" size="lg" variant={config.enabled ? "outline" : "default"} disabled={!token.trim() || busy !== null}>
                {busy === "token" ? <Spinner data-icon="inline-start" /> : <KeyRoundIcon data-icon="inline-start" />}
                Sign in with token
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
              <TextField id="server" label="Server address" type="url" inputMode="url" placeholder={window.location.origin} value={url} onChange={setUrl} description="Leave empty if the server hosts this page." />
              <Button type="submit" size="lg" variant="outline">
                <RefreshCwIcon data-icon="inline-start" />
                Try again
              </Button>
            </form>
          )}
          <div className="flex flex-col items-start gap-2 border-t pt-6">
            <Button variant={config ? "ghost" : "default"} size={config ? "default" : "lg"} className={config ? "-ml-3" : "w-full"} onClick={startDemo}>
              <PlayIcon data-icon="inline-start" />
              Explore the demo
            </Button>
            <p className="text-sm text-muted-foreground">Runs in your browser with invented data. Nobody is paged.</p>
          </div>
        </div>
      </main>
    </div>
  );
}
