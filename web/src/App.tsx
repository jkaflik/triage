import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { Link, Redirect, Route, Router, Switch } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { EmptyState, Page, Panel } from "@/components/kit";
import { Shell } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/http";
import { SessionProvider, useSession } from "@/lib/session";
import { ContactsPage } from "@/pages/contacts";
import { IncidentPage } from "@/pages/incident";
import { IncidentsPage } from "@/pages/incidents";
import { PathPage, PathsPage } from "@/pages/paths";
import { RoutingPage } from "@/pages/routing";
import { SignInPage } from "@/pages/sign-in";
import { SimulatorPage } from "@/pages/simulator";
import { SourcesPage } from "@/pages/sources";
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

function Screens() {
  const { state } = useSession();
  if (state.phase === "boot") {
    return (
      <div className="grid min-h-dvh place-items-center" role="status" aria-label="Loading">
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    );
  }
  if (state.phase === "signin") return <SignInPage config={state.config} problem={state.problem} detail={state.detail} />;
  return (
    <Shell>
      <Switch>
        <Route path="/">
          <Redirect to="/incidents" replace />
        </Route>
        <Route path="/incidents" component={IncidentsPage} />
        <Route path="/incidents/:id">{({ id }) => <IncidentPage key={id} id={id} />}</Route>
        <Route path="/simulator/:id?">{({ id }) => <SimulatorPage id={id} />}</Route>
        <Route path="/routing" component={RoutingPage} />
        <Route path="/paths" component={PathsPage} />
        <Route path="/paths/:id">{({ id }) => <PathPage key={id} id={id} />}</Route>
        <Route path="/contacts" component={ContactsPage} />
        <Route path="/templates/:id?">{({ id }) => <TemplatesPage id={id} />}</Route>
        <Route path="/sources" component={SourcesPage} />
        <Route path="/audit" component={AuditPage} />
        <Route path="/operations" component={OperationsPage} />
        <Route path="/settings" component={SettingsPage} />
        <Route>
          <Page>
            <Panel>
              <EmptyState
                title="There is nothing at this address"
                action={
                  <Button variant="outline" asChild>
                    <Link href="/incidents">Go to incidents</Link>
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

/** Hash routes, so any static host can serve the console and a sign-in redirect always finds it. */
export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <Router hook={useHashLocation}>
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
  );
}
