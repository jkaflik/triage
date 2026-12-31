import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import { Toaster } from "sonner";
import { Link, Redirect, Route, Router, Switch } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { EmptyState, Page, Panel } from "@/components/kit";
import { Shell } from "@/components/shell";
import { SimulatorLayout } from "@/components/simulator-layout";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/http";
import { LocaleProvider, useI18n } from "@/lib/i18n";
import { extractOAuthAuthorizeQuery } from "@/lib/oauth-route";
import { SessionProvider, useIsAdmin, useSession } from "@/lib/session";
import { DRILLS, REPLAY, SIMULATOR } from "@/lib/simulator";
import { IncidentsPage } from "@/pages/incidents";
import { SignInPage } from "@/pages/sign-in";

const ContactsPage = lazy(() => import("@/pages/contacts").then((m) => ({ default: m.ContactsPage })));
const DestinationsPage = lazy(() => import("@/pages/destinations").then((m) => ({ default: m.DestinationsPage })));
const IncidentPage = lazy(() => import("@/pages/incident").then((m) => ({ default: m.IncidentPage })));
const IntelligencePage = lazy(() => import("@/pages/intelligence").then((m) => ({ default: m.IntelligencePage })));
const OAuthAuthorizePage = lazy(() => import("@/pages/oauth-authorize").then((m) => ({ default: m.OAuthAuthorizePage })));
const PathPage = lazy(() => import("@/pages/paths").then((m) => ({ default: m.PathPage })));
const PathsPage = lazy(() => import("@/pages/paths").then((m) => ({ default: m.PathsPage })));
const ProfilePage = lazy(() => import("@/pages/profile").then((m) => ({ default: m.ProfilePage })));
const RoutingPage = lazy(() => import("@/pages/routing").then((m) => ({ default: m.RoutingPage })));
const SimulatorPage = lazy(() => import("@/pages/simulator").then((m) => ({ default: m.SimulatorPage })));
const SourceDetailPage = lazy(() => import("@/pages/sources").then((m) => ({ default: m.SourceDetailPage })));
const SourceMonitorPage = lazy(() => import("@/pages/sources").then((m) => ({ default: m.SourceMonitorPage })));
const SourceNewPage = lazy(() => import("@/pages/sources").then((m) => ({ default: m.SourceNewPage })));
const SourcesPage = lazy(() => import("@/pages/sources").then((m) => ({ default: m.SourcesPage })));
const AuditPage = lazy(() => import("@/pages/system").then((m) => ({ default: m.AuditPage })));
const OperationsPage = lazy(() => import("@/pages/system").then((m) => ({ default: m.OperationsPage })));
const SettingsPage = lazy(() => import("@/pages/system").then((m) => ({ default: m.SettingsPage })));
const TemplatesPage = lazy(() => import("@/pages/templates").then((m) => ({ default: m.TemplatesPage })));

function RouteFallback() {
  const { t } = useI18n();
  return (
    <div className="grid min-h-[40vh] place-items-center" role="status" aria-label={t("common.loading")}>
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  );
}

function RouteErrorView() {
  const { t } = useI18n();
  return (
    <Page>
      <Panel>
        <EmptyState
          title={t("http.unreachable")}
          action={
            <Button variant="outline" onClick={() => window.location.reload()}>
              {t("common.tryAgain")}
            </Button>
          }
        />
      </Panel>
    </Page>
  );
}

class RouteErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    return this.state.failed ? <RouteErrorView /> : this.props.children;
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // An answer with a status is final; only lost requests are worth repeating.
      retry: (count, error) => count < 2 && error instanceof ApiError && error.status === 0,
    },
  },
});

function SimulatorIndex() {
  const admin = useIsAdmin();
  return <Redirect to={admin ? DRILLS : REPLAY} replace />;
}

function SimulatorScreen({ mode, children }: { mode: "drills" | "replay"; children: ReactNode }) {
  const admin = useIsAdmin();
  if (mode === "drills" && !admin) return <RestrictedPage />;
  return (
    <SimulatorLayout mode={mode}>
      <Suspense fallback={<RouteFallback />}>{children}</Suspense>
    </SimulatorLayout>
  );
}

function RequireAdmin({ children }: { children: ReactNode }) {
  return useIsAdmin() ? <>{children}</> : <RestrictedPage />;
}

function RestrictedPage() {
  const { t } = useI18n();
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
    return (
      <RouteErrorBoundary resetKey={hash}>
        <Suspense
          fallback={
            <div className="grid min-h-dvh place-items-center" role="status" aria-label={t("common.loading")}>
              <Spinner className="size-5 text-muted-foreground" />
            </div>
          }
        >
          <OAuthAuthorizePage rawQuery={oauthQuery} />
        </Suspense>
      </RouteErrorBoundary>
    );
  }
  return (
    <Shell>
      <RouteErrorBoundary resetKey={hash}>
        <Suspense fallback={<RouteFallback />}>
          <Switch>
        <Route path="/">
          <Redirect to="/incidents" replace />
        </Route>
        <Route path="/incidents" component={IncidentsPage} />
        <Route path="/incidents/:id">{({ id }) => <IncidentPage key={id} id={id} />}</Route>
        <Route path={SIMULATOR} component={SimulatorIndex} />
        <Route path={`${REPLAY}/:scenario?`}>
          {({ scenario }) => (
            <SimulatorScreen mode="replay">
              <IntelligencePage scenario={scenario} />
            </SimulatorScreen>
          )}
        </Route>
        <Route path={`${DRILLS}/:id?`}>
          {({ id }) => (
            <SimulatorScreen mode="drills">
              <SimulatorPage id={id && decodeRouteParam(id)} />
            </SimulatorScreen>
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
        <Route path="/settings">
          <RequireAdmin>
            <SettingsPage />
          </RequireAdmin>
        </Route>
        <Route path="/profile" component={ProfilePage} />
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
        </Suspense>
      </RouteErrorBoundary>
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
