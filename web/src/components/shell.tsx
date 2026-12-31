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
  SendIcon,
  Settings2Icon,
  UserIcon,
  UsersIcon,
  WaypointsIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { SeverityMeter } from "@/components/incident-badges";
import { UserAvatar } from "@/components/user-avatar";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { statusLabel } from "@/lib/format";
import type { ConnectionState } from "@/lib/http";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import { resolveActorProfile, useCappedIncidents, useIncidents, useLiveUpdates, useProfiles } from "@/lib/queries";
import { ConnectionContext, useApi, useConnection, useIsAdmin, useSession } from "@/lib/session";
import { DRILLS, REPLAY, SIMULATOR } from "@/lib/simulator";

interface NavItem {
  href: string;
  labelKey: TranslationKey;
  icon: LucideIcon;
  adminOnly?: boolean;
}

interface NavGroup {
  headingKey?: TranslationKey;
  items: NavItem[];
}

const NAV: NavGroup[] = [
  {
    items: [
      { href: "/incidents", labelKey: "nav.incidents", icon: ActivityIcon },
    ],
  },
  {
    headingKey: "nav.headingPaging",
    items: [
      { href: "/routing", labelKey: "nav.routing", icon: RouteIcon, adminOnly: true },
      { href: "/paths", labelKey: "nav.paths", icon: ListOrderedIcon, adminOnly: true },
      { href: "/contacts", labelKey: "nav.contacts", icon: UsersIcon, adminOnly: true },
      { href: "/templates", labelKey: "nav.templates", icon: MessageSquareTextIcon, adminOnly: true },
    ],
  },
  {
    headingKey: "nav.headingSystem",
    items: [
      { href: "/sources", labelKey: "nav.sources", icon: PlugIcon, adminOnly: true },
      { href: "/destinations", labelKey: "nav.destinations", icon: SendIcon, adminOnly: true },
      { href: SIMULATOR, labelKey: "nav.simulator", icon: FlaskConicalIcon },
      { href: "/audit", labelKey: "nav.audit", icon: ScrollTextIcon, adminOnly: true },
      { href: "/operations", labelKey: "nav.operations", icon: BlocksIcon, adminOnly: true },
      { href: "/settings", labelKey: "nav.settings", icon: Settings2Icon, adminOnly: true },
    ],
  },
];

export function visibleNav(admin: boolean): NavGroup[] {
  if (admin) return NAV;
  return NAV.map((g) => ({ ...g, items: g.items.filter((item) => !item.adminOnly) })).filter((g) => g.items.length);
}

function useVisibleNav(): NavGroup[] {
  const admin = useIsAdmin();
  return useMemo(() => visibleNav(admin), [admin]);
}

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
  const { t } = useI18n();
  if (connection === "demo") {
    return (
      <div className="flex flex-col items-start gap-1 rounded-md border border-dashed border-sidebar-muted/50 p-3 text-xs/4.5">
        <span className="font-semibold text-sidebar-strong">{t("shell.offlineDemo")}</span>
        <span className="text-sidebar-muted">{t("shell.offlineDemoNote")}</span>
        <button type="button" onClick={signOut} className="mt-1 font-medium text-sidebar-strong underline underline-offset-3">
          {t("shell.connectServer")}
        </button>
      </div>
    );
  }
  const live = connection === "live";
  return (
    <div role="status" className="flex items-center gap-2 px-2 text-xs text-sidebar-muted">
      <span className={cn("size-2 rounded-full", live ? "bg-[oklch(0.72_0.11_160)]" : "beacon bg-[oklch(0.78_0.12_75)]")} />
      <span className="font-medium text-sidebar-foreground">{live ? t("shell.live") : t("shell.reconnecting")}</span>
      {!live && <span>{t("shell.checkingEvery")}</span>}
    </div>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const [location] = useLocation();
  const { me } = useApi();
  const admin = useIsAdmin();
  const nav = useVisibleNav();
  const { t, tp } = useI18n();
  const profiles = useProfiles().data ?? [];
  const profile = resolveActorProfile(me.actor, profiles, me) ?? me.profile ?? undefined;
  const displayName = profile?.display_name?.trim() || me.actor;
  const waiting = useIncidents().data?.filter((i) => i.status === "New" && !i.is_test).length ?? 0;
  const more = useCappedIncidents()?.new ? "+" : "";
  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto bg-sidebar px-3 py-5 text-sidebar-foreground">
      <Link href="/incidents" onClick={onNavigate} className="flex items-center gap-2.5 px-2 text-sidebar-strong">
        <Logo />
        <span className="text-lg font-semibold tracking-[-0.02em]">Triage</span>
      </Link>
      <nav aria-label={t("nav.mainAria")} className="flex flex-col gap-5">
        {nav.map((group, i) => (
          <div key={i} className="flex flex-col gap-px">
            {group.headingKey && <div className="px-2 pb-1.5 text-xs text-sidebar-muted">{t(group.headingKey)}</div>}
            {group.items.map(({ href, labelKey, icon: Icon }) => {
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
                  {t(labelKey)}
                  {href === "/incidents" && waiting > 0 && (
                    <span
                      className="ml-auto min-w-5 rounded-full bg-sidebar-strong px-1.5 text-center text-xs/5 font-semibold text-sidebar tabular-nums"
                      aria-label={tp(
                        waiting,
                        {
                          one: "shell.waitingBadgeOne",
                          few: "shell.waitingBadgeFew",
                          many: "shell.waitingBadgeMany",
                        },
                        { count: `${waiting}${more}` },
                      )}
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
        <div className="border-t border-sidebar-border pt-3">
          <Link
            href="/profile"
            onClick={onNavigate}
            aria-current={location === "/profile" || location.startsWith("/profile/") ? "page" : undefined}
            title={t("shell.signedInAs", { actor: me.actor })}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2 py-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sidebar-muted",
              location === "/profile" || location.startsWith("/profile/")
                ? "bg-sidebar-accent text-sidebar-strong"
                : "text-sidebar-muted hover:bg-sidebar-accent/50 hover:text-sidebar-strong",
            )}
          >
            <UserAvatar name={displayName} avatarUrl={profile?.avatar_data_url} size="sm" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm leading-5 font-medium text-sidebar-strong">{displayName}</span>
              {displayName !== me.actor && <span className="truncate text-sidebar-muted">{me.actor}</span>}
            </span>
            <span
              className={cn(
                "shrink-0 rounded px-1.5 py-0.5 text-[0.6875rem]/4 font-medium tracking-[0.01em]",
                admin
                  ? "bg-sidebar-accent text-sidebar-strong ring-1 ring-inset ring-sidebar-muted/35"
                  : "bg-sidebar-accent/60 text-sidebar-foreground",
              )}
            >
              {admin ? t("role.admin") : t("role.responder")}
            </span>
          </Link>
        </div>
      </div>
    </div>
  );
}

function CommandMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [, navigate] = useLocation();
  const admin = useIsAdmin();
  const incidents = useIncidents().data ?? [];
  const nav = useVisibleNav();
  const { locale, t } = useI18n();
  const go = (href: string) => {
    onOpenChange(false);
    navigate(href);
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title={t("shell.paletteTitle")} description={t("shell.paletteDescription")} showCloseButton={false}>
      <CommandInput placeholder={t("shell.palettePlaceholder")} />
      <CommandList>
        <CommandEmpty>{t("shell.paletteEmpty")}</CommandEmpty>
        <CommandGroup heading={t("shell.paletteScreens")}>
          {nav.flatMap((g) => g.items).map(({ href, labelKey, icon: Icon }) => {
            const label = t(labelKey);
            return (
              <CommandItem key={href} value={label} onSelect={() => go(href)}>
                <Icon />
                {label}
              </CommandItem>
            );
          })}
          <CommandItem key="/profile" value={t("nav.profile")} onSelect={() => go("/profile")}>
            <UserIcon />
            {t("nav.profile")}
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading={t("simulator.title")}>
          {admin && (
            <CommandItem value={t("simulator.drills")} onSelect={() => go(DRILLS)}>
              <FlaskConicalIcon />
              {t("simulator.drills")}
            </CommandItem>
          )}
          <CommandItem value={t("replay.title")} onSelect={() => go(REPLAY)}>
            <WaypointsIcon />
            {t("replay.title")}
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading={t("shell.paletteIncidents")}>
          {incidents.slice(0, 50).map((i) => (
            <CommandItem key={i.id} value={`${i.title} ${i.id}`} onSelect={() => go(`/incidents/${i.id}`)}>
              <SeverityMeter severity={i.severity} />
              <span className="truncate">{i.title}</span>
              <span className="ml-auto text-xs text-muted-foreground">{statusLabel(i.status, locale)}</span>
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
  const { t } = useI18n();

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
        {t("shell.skipToContent")}
      </a>
      <aside className="sticky top-0 hidden h-dvh lg:block">
        <Sidebar />
        <button
          type="button"
          onClick={() => setPalette(true)}
          aria-label={t("shell.searchAria")}
          title={t("shell.searchTitle")}
          className="absolute top-4.5 right-3 grid size-8 place-items-center rounded-md text-sidebar-muted transition-colors hover:bg-sidebar-accent hover:text-sidebar-strong"
        >
          <SearchIcon className="size-4" />
        </button>
      </aside>
      <div className="sticky top-0 z-30 flex h-14 items-center gap-3 bg-sidebar px-3 text-sidebar-strong lg:hidden">
        <Sheet open={menu} onOpenChange={setMenu}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t("shell.openMenu")} className="hover:bg-sidebar-accent hover:text-sidebar-strong">
              <MenuIcon />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" showCloseButton={false} className="w-64 border-0 p-0 sm:max-w-64">
            <SheetTitle className="sr-only">{t("shell.menuTitle")}</SheetTitle>
            <SheetDescription className="sr-only">{t("shell.menuDescription")}</SheetDescription>
            <Sidebar onNavigate={() => setMenu(false)} />
          </SheetContent>
        </Sheet>
        <Logo />
        <span className="font-semibold">Triage</span>
        <span className="ml-auto text-xs text-sidebar-foreground">
          {connection === "live" ? t("shell.live") : connection === "demo" ? t("shell.offlineDemo") : t("shell.reconnecting")}
        </span>
        <Button variant="ghost" size="icon" aria-label={t("shell.searchShort")} onClick={() => setPalette(true)} className="hover:bg-sidebar-accent hover:text-sidebar-strong">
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
