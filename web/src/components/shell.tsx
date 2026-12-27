import { cn } from "cn";
import {
  ActivityIcon,
  BlocksIcon,
  FlaskConicalIcon,
  ListOrderedIcon,
  MenuIcon,
  MessageSquareTextIcon,
  PlugIcon,
  RouteIcon,
  ScrollTextIcon,
  SearchIcon,
  Settings2Icon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { SeverityMeter } from "@/components/incident-badges";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { STATUS_LABEL } from "@/lib/format";
import type { ConnectionState } from "@/lib/http";
import { useCappedIncidents, useIncidents, useLiveUpdates } from "@/lib/queries";
import { ConnectionContext, useApi, useConnection, useSession } from "@/lib/session";

const NAV: { heading?: string; items: { href: string; label: string; icon: LucideIcon }[] }[] = [
  {
    items: [
      { href: "/incidents", label: "Incidents", icon: ActivityIcon },
      { href: "/simulator", label: "Simulator", icon: FlaskConicalIcon },
    ],
  },
  {
    heading: "Who gets paged",
    items: [
      { href: "/routing", label: "Routing rules", icon: RouteIcon },
      { href: "/paths", label: "Escalation paths", icon: ListOrderedIcon },
      { href: "/contacts", label: "Contacts", icon: UsersIcon },
      { href: "/templates", label: "Templates", icon: MessageSquareTextIcon },
    ],
  },
  {
    heading: "System",
    items: [
      { href: "/sources", label: "Sources and channels", icon: PlugIcon },
      { href: "/audit", label: "Audit log", icon: ScrollTextIcon },
      { href: "/operations", label: "Operations", icon: BlocksIcon },
      { href: "/settings", label: "Settings", icon: Settings2Icon },
    ],
  },
];

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 18 16" className={cn("h-4 w-[1.125rem]", className)} fill="currentColor" aria-hidden="true">
      <rect width="18" height="3.6" rx="1.8" />
      <rect x="3" y="6.2" width="12" height="3.6" rx="1.8" opacity=".72" />
      <rect x="6" y="12.4" width="6" height="3.6" rx="1.8" opacity=".48" />
    </svg>
  );
}

function ConnectionStatus() {
  const connection = useConnection();
  const { signOut } = useSession();
  if (connection === "demo") {
    return (
      <div className="flex flex-col items-start gap-1 rounded-md border border-dashed border-sidebar-muted/50 p-3 text-xs/4.5">
        <span className="font-semibold text-sidebar-strong">Offline demo</span>
        <span className="text-sidebar-muted">Invented data. No one is being paged.</span>
        <button type="button" onClick={signOut} className="mt-1 font-medium text-sidebar-strong underline underline-offset-3">
          Connect a server
        </button>
      </div>
    );
  }
  const live = connection === "live";
  return (
    <div role="status" className="flex items-center gap-2 px-2 text-xs text-sidebar-muted">
      <span className={cn("size-2 rounded-full", live ? "bg-[oklch(0.72_0.11_160)]" : "beacon bg-[oklch(0.78_0.12_75)]")} />
      <span className="font-medium text-sidebar-foreground">{live ? "LIVE" : "Reconnecting"}</span>
      {!live && <span>checking every 5 s</span>}
    </div>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const [location] = useLocation();
  const { me } = useApi();
  const waiting = useIncidents().data?.filter((i) => i.status === "New" && !i.is_test).length ?? 0;
  const more = useCappedIncidents()?.new ? "+" : "";
  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto bg-sidebar px-3 py-5 text-sidebar-foreground">
      <Link href="/incidents" onClick={onNavigate} className="flex items-center gap-2.5 px-2 text-sidebar-strong">
        <Logo />
        <span className="text-lg font-semibold tracking-[-0.02em]">Triage</span>
      </Link>
      <nav aria-label="Main" className="flex flex-col gap-5">
        {NAV.map((group, i) => (
          <div key={i} className="flex flex-col gap-px">
            {group.heading && <div className="px-2 pb-1.5 text-xs text-sidebar-muted">{group.heading}</div>}
            {group.items.map(({ href, label, icon: Icon }) => {
              const active = location === href || location.startsWith(`${href}/`);
              return (
                <Link
                  key={href}
                  href={href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-8.5 items-center gap-2.5 rounded-md px-2 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sidebar-muted",
                    active ? "bg-sidebar-accent text-sidebar-strong" : "hover:bg-sidebar-accent/50 hover:text-sidebar-strong",
                  )}
                >
                  <Icon className={cn("size-4", !active && "text-sidebar-muted")} />
                  {label}
                  {href === "/incidents" && waiting > 0 && (
                    <span
                      className="ml-auto min-w-5 rounded-full bg-sidebar-strong px-1.5 text-center text-xs/5 font-semibold text-sidebar tabular-nums"
                      aria-label={`${waiting}${more} waiting for acknowledgement`}
                    >
                      {waiting}
                      {more}
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <div className="mt-auto flex flex-col gap-4">
        <ConnectionStatus />
        <Link href="/settings" onClick={onNavigate} className="truncate border-t border-sidebar-border px-2 pt-4 text-xs text-sidebar-muted hover:text-sidebar-strong">
          Signed in as {me.actor}
        </Link>
      </div>
    </div>
  );
}

function CommandMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [, navigate] = useLocation();
  const incidents = useIncidents().data ?? [];
  const go = (href: string) => {
    onOpenChange(false);
    navigate(href);
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Go to" description="Search incidents and screens" showCloseButton={false}>
      <CommandInput placeholder="Search incidents and screens" />
      <CommandList>
        <CommandEmpty>Nothing matches.</CommandEmpty>
        <CommandGroup heading="Screens">
          {NAV.flatMap((g) => g.items).map(({ href, label, icon: Icon }) => (
            <CommandItem key={href} value={label} onSelect={() => go(href)}>
              <Icon />
              {label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Incidents">
          {incidents.slice(0, 50).map((i) => (
            <CommandItem key={i.id} value={`${i.title} ${i.id}`} onSelect={() => go(`/incidents/${i.id}`)}>
              <SeverityMeter severity={i.severity} />
              <span className="truncate">{i.title}</span>
              <span className="ml-auto text-xs text-muted-foreground">{STATUS_LABEL[i.status]}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}

function ShellFrame({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const [location] = useLocation();
  const waiting = useIncidents().data?.filter((i) => i.status === "New" && !i.is_test).length ?? 0;
  const connection = useConnection();

  useEffect(() => {
    document.title = waiting ? `(${waiting}) Triage` : "Triage";
  }, [waiting]);
  useEffect(() => {
    // Braces matter: newer browsers return a promise here, which React would take for a cleanup.
    window.scrollTo(0, 0);
  }, [location]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPalette((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="lg:grid lg:min-h-dvh lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }} className="sr-only z-50 rounded-md bg-card px-3 py-2 focus:not-sr-only focus:fixed focus:top-3 focus:left-3">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh lg:block">
        <Sidebar />
        <button
          type="button"
          onClick={() => setPalette(true)}
          aria-label="Search incidents and screens"
          title="Search (⌘K or Ctrl K)"
          className="absolute top-4.5 right-3 grid size-8 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-sidebar-accent hover:text-sidebar-strong"
        >
          <SearchIcon className="size-4" />
        </button>
      </aside>
      <div className="sticky top-0 z-30 flex h-14 items-center gap-3 bg-sidebar px-3 text-sidebar-strong lg:hidden">
        <Sheet open={menu} onOpenChange={setMenu}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open menu" className="hover:bg-sidebar-accent hover:text-sidebar-strong">
              <MenuIcon />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" showCloseButton={false} className="w-64 border-0 p-0 sm:max-w-64">
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SheetDescription className="sr-only">Screens in the Triage console</SheetDescription>
            <Sidebar onNavigate={() => setMenu(false)} />
          </SheetContent>
        </Sheet>
        <Logo />
        <span className="font-semibold">Triage</span>
        <span className="ml-auto text-xs text-sidebar-foreground">
          {connection === "live" ? "LIVE" : connection === "demo" ? "Offline demo" : "Reconnecting"}
        </span>
        <Button variant="ghost" size="icon" aria-label="Search" onClick={() => setPalette(true)} className="hover:bg-sidebar-accent hover:text-sidebar-strong">
          <SearchIcon />
        </Button>
      </div>
      <main id="main" tabIndex={-1} className="min-w-0 outline-none">
        {children}
      </main>
      <CommandMenu open={palette} onOpenChange={setPalette} />
    </div>
  );
}

function LiveUpdates({ onState }: { onState: (state: ConnectionState) => void }) {
  useLiveUpdates(onState);
  return null;
}

export function Shell({ children }: { children: ReactNode }) {
  const [connection, setConnection] = useState<ConnectionState>("reconnecting");
  return (
    <ConnectionContext value={connection}>
      <LiveUpdates onState={setConnection} />
      <ShellFrame>{children}</ShellFrame>
    </ConnectionContext>
  );
}
