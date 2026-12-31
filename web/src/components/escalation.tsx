import { cn } from "cn";
import { CheckIcon, MinusIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { CHANNEL_ICON } from "@/components/incident-badges";
import { Badge } from "@/components/ui/badge";
import { resolveStepTargets, scaledDelayMs } from "@/lib/domain";
import { groupInfo, hasRecovered } from "@/lib/groups";
import { channelLabel, clock, deliveryLabel, duration, listOf, time } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { useI18n, type Locale } from "@/lib/i18n";
import { useDestinations, useDirectory } from "@/lib/queries";
import { useCan } from "@/lib/session";
import type { DeliveryAttempt, EscalationPath, EscalationStep, IncidentDetail } from "@/lib/types";

export interface EscalationStateOptions {
  /** Whether the signed-in user is allowed to read escalation path definitions (`config:read`). */
  canReadConfig?: boolean;
}

/** Where an escalation stands. `canEscalate` and `dueMs` derive from `escalation_run` even without `config:read`. */
export function escalationState(
  detail: IncidentDetail | undefined,
  paths: EscalationPath[],
  options?: EscalationStateOptions,
) {
  const run = detail?.escalation_run;
  if (!detail || !run) return null;
  const canReadConfig = options?.canReadConfig ?? true;
  const path = canReadConfig ? paths.find((p) => p.id === run.escalation_path_id) : undefined;
  // The server ends the run at its next step. Until then it still looks active.
  const recovered = detail.incident.status === "New" && hasRecovered(detail.incident);
  const pending = !recovered && detail.incident.status === "New" && (run.status === "Active" || run.status === "PendingGrace");
  const next = pending ? path?.steps[run.current_step_index] : undefined;
  const stepIndex = next?.step_index ?? run.current_step_index;
  const repeating = Boolean(
    pending && detail.delivery_attempts.some((a) => a.escalation_run_id === run.id && a.step_index === stepIndex && !a.is_cancel),
  );
  return {
    run,
    path,
    pathRestricted: !canReadConfig,
    pending,
    recovered,
    canEscalate: pending,
    next,
    repeating,
    dueMs: pending ? (run.next_step_due_at_ms ?? null) : null,
  };
}

export function Countdown({ dueMs, className }: { dueMs: number; className?: string }) {
  const left = dueMs - useNow(1000);
  const { t } = useI18n();
  if (left <= 0) return <span className={cn("font-semibold", className)}>{t("common.now")}</span>;
  return (
    <span className={cn("font-semibold whitespace-nowrap", className)}>
      {clock(left)
        .split(":")
        .map((digits, i) => (
          // Only the digits are fixed-width: this typeface's tabular colon leaves wide gaps.
          <span key={i}>
            {i > 0 && ":"}
            <span className="tabular-nums">{digits}</span>
          </span>
        ))}
    </span>
  );
}

/** "Critical alert to Responders and Security desk" */
export function useStepSummary() {
  const { contactName, groupName } = useDirectory();
  const destinations = useDestinations().data ?? [];
  const { locale, t } = useI18n();
  return (step: EscalationStep) => {
    const names = [...step.target_group_ids.map(groupName), ...step.target_contact_ids.map(contactName)];
    const destinationName = step.destination_id
      ? (destinations.find((d) => d.id === step.destination_id)?.name ?? step.destination_id)
      : undefined;
    return {
      channelKind: step.channel,
      channel: channelLabel(step.channel, locale),
      names: listOf(names, locale) || t("common.nobody"),
      destinationName,
    };
  };
}

function offsetLabel(step: EscalationStep, timeScale: number, locale: Locale, t: ReturnType<typeof useI18n>["t"]) {
  if (step.delay_sec === 0) return t("escalation.straightAway");
  const nominal = duration(step.delay_sec * 1000, locale);
  return timeScale > 1
    ? t("escalation.afterScaled", {
        nominal,
        scaled: duration(scaledDelayMs(step.delay_sec, timeScale), locale),
        scale: timeScale,
      })
    : t("escalation.after", { duration: nominal });
}

type NodeTone = "done" | "failed" | "next" | "waiting" | "skipped";

export function RailNode({ tone, children }: { tone: NodeTone; children?: ReactNode }) {
  return (
    <span
      className={cn(
        "relative z-10 grid size-6 place-items-center rounded-full border-[1.5px] bg-card text-xs font-semibold [&_svg]:size-3.5",
        tone === "done" && "border-foreground bg-foreground text-background",
        tone === "failed" && "border-critical text-critical",
        tone === "next" && "beacon border-critical text-critical",
        tone === "waiting" && "border-input text-muted-foreground",
        tone === "skipped" && "border-dashed border-input text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

function Delivery({ attempt, name }: { attempt: DeliveryAttempt; name: string }) {
  const { locale } = useI18n();
  const failed = attempt.status === "Failed";
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span>{name}</span>
        <span className={cn("text-xs", failed ? "font-medium text-critical" : "text-muted-foreground")}>
          {deliveryLabel(attempt.status, locale)} {time(attempt.created_at_ms, locale)}
        </span>
      </div>
      {failed && attempt.error_message && <span className="text-xs text-critical">{attempt.error_message}</span>}
    </li>
  );
}

export function EscalationLadder({ detail }: { detail: IncidentDetail }) {
  const { paths, groups, contactName } = useDirectory();
  const canReadConfig = useCan("config:read");
  const summarize = useStepSummary();
  const { locale, t } = useI18n();
  const state = escalationState(detail, paths, { canReadConfig });
  const { incident, delivery_attempts: attempts } = detail;
  if (groupInfo(incident).isSilent) return <p className="text-sm text-muted-foreground">{t("escalation.covered")}</p>;
  if (!state) return <p className="text-sm text-muted-foreground">{t("escalation.noRule")}</p>;

  const { run, path, pathRestricted, next, dueMs } = state;
  const cancels = attempts.filter((a) => a.is_cancel);
  const currentRunDeliveries = attempts.filter((a) => !a.is_cancel && a.escalation_run_id === run.id);
  const earlier = attempts.filter((a) => !a.is_cancel && a.escalation_run_id !== run.id);

  if (pathRestricted) {
    const stepNumber = run.current_step_index + 1;
    const statusText =
      run.status === "PendingGrace"
        ? t("escalation.graceSummary", { step: stepNumber })
        : run.status === "Active"
          ? t("escalation.activeSummary", { step: stepNumber })
          : run.status === "Completed"
            ? t("escalation.completedSummary")
            : run.status === "Acked"
              ? t("escalation.ackedSummary")
              : t("escalation.cancelledSummary");
    return (
      <div className="flex flex-col gap-4 text-sm">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <span className="font-medium">{t("escalation.stepHeading", { step: stepNumber })}</span>
            <p className="text-muted-foreground">{statusText}</p>
          </div>
          {dueMs !== null && <Countdown dueMs={dueMs} className="leading-6 text-critical" />}
        </div>
        {currentRunDeliveries.length > 0 && (
          <div className="flex flex-col gap-2 border-t pt-4">
            <span className="font-medium">{t("escalation.deliveriesHeading")}</span>
            <ul className="flex flex-col gap-1.5">
              {currentRunDeliveries.map((a) => (
                <Delivery key={a.id} attempt={a} name={`${channelLabel(a.channel, locale)} · ${contactName(a.contact_id)}`} />
              ))}
            </ul>
          </div>
        )}
        {cancels.length > 0 && (
          <div className="flex flex-col gap-2 border-t pt-4">
            <span className="flex items-center gap-2 font-medium">
              {t("escalation.falseAlarmNotices")} <Badge variant="secondary">{t("common.cancelBadge")}</Badge>
            </span>
            <ul className="flex flex-col gap-1.5">
              {cancels.map((a) => (
                <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
              ))}
            </ul>
          </div>
        )}
        {earlier.length > 0 && (
          <div className="flex flex-col gap-2 border-t pt-4">
            <span className="font-medium">{t("escalation.beforeMoved")}</span>
            <ul className="flex flex-col gap-1.5">
              {earlier.map((a) => (
                <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      {!path && <p className="text-muted-foreground">{t("escalation.missingPath", { id: run.escalation_path_id })}</p>}
      <ol className="flex flex-col">
        {path?.steps.map((step, i) => {
          const sent = attempts.filter((a) => !a.is_cancel && a.escalation_run_id === run.id && a.step_index === step.step_index);
          const ran = i < run.current_step_index || sent.length > 0;
          const failed = sent.length > 0 && sent.every((a) => a.status === "Failed");
          const isNext = step === next;
          const tone: NodeTone = isNext ? "next" : failed ? "failed" : ran ? "done" : state.pending ? "waiting" : "skipped";
          const { channel, names, destinationName } = summarize(step);
          const Icon = CHANNEL_ICON[step.channel];
          return (
            <li key={step.step_index} className="group relative flex gap-3 pb-5 last:pb-0">
              <span aria-hidden="true" className={cn("absolute top-6 bottom-0 left-[11.25px] w-[1.5px] group-last:hidden", ran && !isNext ? "bg-foreground" : "bg-border")} />
              <RailNode tone={tone}>
                {tone === "done" ? <CheckIcon /> : tone === "failed" ? <XIcon /> : tone === "skipped" ? <MinusIcon /> : i + 1}
              </RailNode>
              <div className={cn("flex min-w-0 flex-1 flex-col gap-1.5", tone === "skipped" && "text-muted-foreground")}>
                <div className="flex items-start justify-between gap-3">
                  <span className="flex flex-wrap items-center gap-x-1.5 leading-6 font-medium">
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>
                      {t("channel.to", { channel, names })}
                      {destinationName && (
                        <span className="font-normal text-muted-foreground">
                          {" · "}
                          {t("escalation.viaDestination", { name: destinationName })}
                        </span>
                      )}
                    </span>
                  </span>
                  {isNext && dueMs !== null && <Countdown dueMs={dueMs} className="leading-6 text-critical" />}
                </div>
                <span className="text-xs text-muted-foreground">
                  {tone === "skipped" ? t("escalation.notNeeded") : offsetLabel(step, incident.time_scale, locale, t)}
                  {step.repeat_every_sec && i === path.steps.length - 1
                    ? t("escalation.thenEvery", { duration: duration(step.repeat_every_sec * 1000, locale) })
                    : ""}
                </span>
                {sent.length > 0 && (
                  <ul className="mt-0.5 flex flex-col gap-1.5 border-t pt-2">
                    {sent.map((a) => (
                      <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
                    ))}
                  </ul>
                )}
                {ran && !isNext && sent.length === 0 && resolveStepTargets(step, groups).length > 0 && (
                  <span className="text-xs text-warning">{t("escalation.nothingSentChannelOff")}</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {cancels.length > 0 && (
        <div className="flex flex-col gap-2 border-t pt-4">
          <span className="flex items-center gap-2 font-medium">
            {t("escalation.falseAlarmNotices")} <Badge variant="secondary">{t("common.cancelBadge")}</Badge>
          </span>
          <ul className="flex flex-col gap-1.5">
            {cancels.map((a) => (
              <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
            ))}
          </ul>
        </div>
      )}
      {earlier.length > 0 && (
        <div className="flex flex-col gap-2 border-t pt-4">
          <span className="font-medium">{t("escalation.beforeMoved")}</span>
          <ul className="flex flex-col gap-1.5">
            {earlier.map((a) => (
              <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
