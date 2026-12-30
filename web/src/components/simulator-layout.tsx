import { cn } from "cn";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { Page } from "@/components/kit";
import { useI18n } from "@/lib/i18n";
import { useIsAdmin } from "@/lib/session";
import { DRILLS, REPLAY } from "@/lib/simulator";

export function SimulatorLayout({ mode, children }: { mode: "drills" | "replay"; children: ReactNode }) {
  const { t } = useI18n();
  const admin = useIsAdmin();
  const tabs = [
    { href: DRILLS, label: t("simulator.drills"), active: mode === "drills" },
    { href: REPLAY, label: t("replay.title"), active: mode === "replay" },
  ];
  return (
    <Page className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
      <h1 className="flex min-h-9 items-center text-[1.75rem]/8 font-semibold tracking-[-0.022em]">{t("simulator.title")}</h1>
      {admin ? (
        <nav aria-label={t("simulator.title")} className="col-span-full flex gap-5 border-b">
          {tabs.map(({ href, label, active }) => (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "-mb-px flex min-h-11 items-center border-b-2 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </Link>
          ))}
        </nav>
      ) : (
        <h2 className="col-span-full font-semibold">{t("replay.title")}</h2>
      )}
      {children}
    </Page>
  );
}

export function SimulatorPanel({ description, actions, children }: { description: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 sm:col-start-2 sm:row-start-1">
          {actions}
        </div>
      )}
      <div className="col-span-full flex min-w-0 flex-col gap-6">
        <p className="text-muted-foreground">{description}</p>
        {children}
      </div>
    </>
  );
}
