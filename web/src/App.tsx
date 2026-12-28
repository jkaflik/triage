import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore, type ReactNode } from "react";
import { Toaster } from "sonner";
import { Link, Redirect, Route, Router, Switch } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { EmptyState, Page, Panel } from "@/components/kit";
import { Shell } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/http";
import { LocaleProvider, useI18n } from "@/lib/i18n";
import { SessionProvider, useIsAdmin, useSession } from "@/lib/session";
import { ContactsPage } from "@/pages/contacts";
import { DestinationsPage } from "@/pages/destinations";
import { IncidentPage } from "@/pages/incident";
import { IncidentsPage } from "@/pages/incidents";
import { extractOAuthAuthorizeQuery, OAuthAuthorizePage } from "@/pages/oauth-authorize";
import { PathPage, PathsPage } from "@/pages/paths";
import { RoutingPage } from "@/pages/routing";
import { SignInPage } from "@/pages/sign-in";
import { SimulatorPage } from "@/pages/simulator";
import { SourceDetailPage, SourceMonitorPage, SourceNewPage, SourcesPage } from "@/pages/sources";
import { AuditPage, OperationsPage, SettingsPage } from "@/pages/system";
import { TemplatesPage } from "@/pages/templates";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // An answer with a status is final; only lost requests are worth repeating.
      retry: (count, error) => count < 2 && error instanceof ApiError && error.status === 0,
    },
  },
});

function RequireAdmin({ children }: { children: ReactNode }) {
  const admin = useIsAdmin();
  const { t } = useI18n();
  if (admin) return <>{children}</>;
  return (
    <Page>
      <Panel>
        <EmptyState
          title={t("app.restrictedTitle")}
          action={
            <Button variant="outline" asChild>
              <Link href="/incidents">{t("app.goToIncidents")}</Link>
            </Button>
          }
        >
          {t("app.restrictedDescription")}
        </EmptyState>
      </Panel>
    </Page>
  );
}

function subscribeHash(callback: () => void) {
  window.addEventListener("hashchange", callback);
  return () => window.removeEventListener("hashchange", callback);
}

function getHash() {
  return typeof window === "undefined" ? "" : window.location.hash;
}

function decodeRouteParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function Screens() {
  const { state } = useSession();
  const { t } = useI18n();
  const hash = useSyncExternalStore(subscribeHash, getHash, () => "");
  const oauthQuery = extractOAuthAuthorizeQuery(hash);

  if (state.phase === "boot") {
    return (
      <div className="grid min-h-dvh place-items-center" role="status" aria-label={t("common.loading")}>
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    );
  }
  if (state.phase === "signin") {
    return (
      <SignInPage
        config={state.config}
        problem={state.problem}
        detail={state.detail}
        oauthAuthorize={oauthQuery !== null && !state.manualSignOut}
      />
    );
  }
  if (oauthQuery !== null) {
    return <OAuthAuthorizePage rawQuery={oauthQuery} />;
  }
  return (
    <Shell>
      <Switch>
        <Route path="/">
          <Redirect to="/incidents" replace />
        </Route>
        <Route path="/incidents" component={IncidentsPage} />
        <Route path="/incidents/:id">{({ id }) => <IncidentPage key={id} id={id} />}</Route>
        <Route path="/simulator/:id?">
          {({ id }) => (
            <RequireAdmin>
              <SimulatorPage id={id} />
            </RequireAdmin>
          )}
        </Route>
        <Route path="/routing">
          <RequireAdmin>
            <RoutingPage />
          </RequireAdmin>
        </Route>
        <Route path="/paths">
          <RequireAdmin>
            <PathsPage />
          </RequireAdmin>
        </Route>
        <Route path="/paths/:id">
          {({ id }) => (
            <RequireAdmin>
              <PathPage key={id} id={id} />
            </RequireAdmin>
          )}
        </Route>
        <Route path="/contacts">
          <RequireAdmin>
            <ContactsPage />
          </RequireAdmin>
        </Route>
        <Route path="/templates/:id?">
          {({ id }) => (
            <RequireAdmin>
              <TemplatesPage id={id} />
            </RequireAdmin>
          )}
        </Route>
        <Route path="/sources/new">
          <RequireAdmin>
            <SourceNewPage />
          </RequireAdmin>
        </Route>
        <Route path="/sources/:sourceType/:sourceId/monitors/new">
          {({ sourceType, sourceId }) => {
            const type = decodeRouteParam(sourceType);
            const id = decodeRouteParam(sourceId);
            return (
              <RequireAdmin>
                <SourceMonitorPage key={`${type}:${id}:new`} sourceType={type} sourceId={id} />
              </RequireAdmin>
            );
          }}
        </Route>
        <Route path="/sources/:sourceType/:sourceId/monitors/:monitorId">
          {({ sourceType, sourceId, monitorId }) => {
            const type = decodeRouteParam(sourceType);
            const id = decodeRouteParam(sourceId);
            const monId = decodeRouteParam(monitorId);
            return (
              <RequireAdmin>
                <SourceMonitorPage key={`${type}:${id}:${monId}`} sourceType={type} sourceId={id} monitorId={monId} />
              </RequireAdmin>
            );
          }}
        </Route>
        <Route path="/sources/:sourceType/:sourceId">
          {({ sourceType, sourceId }) => {
            const type = decodeRouteParam(sourceType);
            const id = decodeRouteParam(sourceId);
            return (
              <RequireAdmin>
                <SourceDetailPage key={`${type}:${id}`} sourceType={type} sourceId={id} />
              </RequireAdmin>
            );
          }}
        </Route>
        <Route path="/sources">
          <RequireAdmin>
            <SourcesPage />
          </RequireAdmin>
        </Route>
        <Route path="/destinations">
          <RequireAdmin>
            <DestinationsPage />
          </RequireAdmin>
        </Route>
        <Route path="/audit">
          <RequireAdmin>
            <AuditPage />
          </RequireAdmin>
        </Route>
        <Route path="/operations">
          <RequireAdmin>
            <OperationsPage />
          </RequireAdmin>
        </Route>
        <Route path="/settings" component={SettingsPage} />
        <Route>
          <Page>
            <Panel>
              <EmptyState
                title={t("app.notFoundTitle")}
                action={
                  <Button variant="outline" asChild>
                    <Link href="/incidents">{t("app.goToIncidents")}</Link>
                  </Button>
                }
              />
            </Panel>
          </Page>
        </Route>
      </Switch>
    </Shell>
  );
}

/** Strips optional `?query` suffixes from hash locations so routes like `#/settings?ai_oauth=connected` match `/settings`. */
function useCleanHashLocation(): ReturnType<typeof useHashLocation> {
  const [location, navigate] = useHashLocation();
  const q = location.indexOf("?");
  return [q >= 0 ? location.slice(0, q) : location, navigate];
}

/** Hash routes, so any static host can serve the console and a sign-in redirect always finds it. */
export function App() {
  return (
    <LocaleProvider>
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <Router hook={useCleanHashLocation}>
            <Screens />
          </Router>
          <Toaster
            position="bottom-right"
            toastOptions={{
              classNames: {
                toast: "!bg-popover !text-popover-foreground !border-border !font-sans !shadow-lg",
                description: "!text-muted-foreground",
                actionButton: "!bg-primary !text-primary-foreground",
              },
            }}
          />
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}
