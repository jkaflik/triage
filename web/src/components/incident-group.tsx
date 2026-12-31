import { useQueryClient } from "@tanstack/react-query";
import { SplitIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { IncidentStatusBadge, SeverityMeter } from "@/components/incident-badges";
import { CommandButton, Loaded, Panel } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { groupInfo } from "@/lib/groups";
import { useI18n } from "@/lib/i18n";
import { refreshIncident, storeIncident, useCommand, useIncident, useIncidentGroup } from "@/lib/queries";
import type { Incident } from "@/lib/types";

const FIRST = 6;
/** Labels that tell apart alerts with the same name, most specific first. */
const NAMES = ["deployment", "daemonset", "statefulset", "pod", "job", "node", "instance"];

function subject(incident: Incident): string {
  const { attributes } = incident;
  // On workload alerts the pod label is the metrics exporter, so the workload comes first.
  const name = NAMES.map((key) => attributes[key]?.trim()).find(Boolean);
  return [attributes.namespace, name].filter(Boolean).join("/");
}

/** Alerts behind the main incident. Those that page on their own come first and say so. */
export function RelatedAlerts({ incident }: { incident: Incident }) {
  const { t, tp } = useI18n();
  const [isExpanded, setExpanded] = useState(false);
  const { total, active } = groupInfo(incident);
  const hasRole = incident.attributes["triage.group_role"] === "cause";
  const query = useIncidentGroup(incident.id, hasRole);
  if (!hasRole || (!total && !query.data?.length)) return null;
  return (
    <Panel className="flex flex-col gap-4 p-5">
      <div className="flex flex-col gap-1">
        <h2 className="font-semibold">{t("group.title")}</h2>
        <p className="text-sm text-muted-foreground">
          {tp(total, { one: "group.coveredOne", few: "group.coveredFew", many: "group.coveredMany" })}{" "}
          {active ? t("group.stillActive", { count: active }) : t("group.noneActive")}
        </p>
      </div>
      <Loaded query={query}>
        {(all) => {
          const rows = [...all].sort((a, b) => Number(groupInfo(a).isSilent) - Number(groupInfo(b).isSilent));
          const shown = isExpanded ? rows : rows.slice(0, FIRST);
          return (
            <div className="flex flex-col gap-3">
              <ul className="-mx-2 flex flex-col">
                {shown.map((member) => (
                  <li key={member.id} className="relative flex items-center gap-3 rounded-md px-2 py-2 hover:bg-muted/50">
                    <SeverityMeter severity={member.severity} />
                    <div className="min-w-0 flex-1 text-sm">
                      <Link href={`/incidents/${member.id}`} className="font-medium outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring">
                        {member.title}
                      </Link>
                      <p className="truncate text-muted-foreground" title={subject(member)}>{subject(member)}</p>
                      {!groupInfo(member).isSilent && <p className="font-medium text-critical">{t("group.pagesItself")}</p>}
                    </div>
                    <IncidentStatusBadge incident={member} />
                  </li>
                ))}
              </ul>
              {rows.length > FIRST && (
                <Button variant="outline" size="sm" className="self-start max-sm:h-10" aria-expanded={isExpanded} onClick={() => setExpanded((v) => !v)}>
                  {isExpanded ? t("group.showLess") : t("group.showAll", { count: rows.length })}
                </Button>
              )}
            </div>
          );
        }}
      </Loaded>
    </Panel>
  );
}

/** Which incident this alert belongs to, and a way out if that is wrong. */
export function GroupMembership({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [isOpen, setOpen] = useState(false);
  const { rootId, isSilent } = groupInfo(incident);
  const root = useIncident(rootId ?? incident.id).data?.incident;
  const split = useCommand((c, _: void) => c.command<Incident>("POST", "/api/ops/incidents_ungroup", { incident_id: incident.id }), {
    success: () => t("group.splitToast"),
    onDone: (next) => {
      storeIncident(queryClient, next);
      refreshIncident(queryClient, next.id);
      setOpen(false);
    },
  });
  if (!rootId) return null;
  const isClosed = incident.status !== "New" && incident.status !== "Acked";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-lg border bg-card p-5">
      <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1">
        <p>
          {t("group.partOf")}{" "}
          <Link href={`/incidents/${rootId}`} className="font-medium underline underline-offset-4">{root?.title ?? rootId}</Link>
        </p>
        <p className="text-sm text-muted-foreground">{t(isSilent ? "group.silentHelp" : "group.linkedHelp")}</p>
      </div>
      {!isClosed && (
        <Dialog open={isOpen} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <CommandButton scope="incidents:write" variant="outline" className="max-sm:h-10">
              <SplitIcon data-icon="inline-start" />
              {t("group.split")}
            </CommandButton>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("group.splitTitle")}</DialogTitle>
              <DialogDescription>{t(isSilent && incident.status === "New" ? "group.splitDescPages" : "group.splitDesc")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
              <CommandButton scope="incidents:write" pending={split.isPending} onClick={() => split.mutate()}>{t("group.split")}</CommandButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
