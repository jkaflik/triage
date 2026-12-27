import { cn } from "cn";
import { CheckIcon, MinusIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { CHANNEL_ICON } from "@/components/incident-badges";
import { Badge } from "@/components/ui/badge";
import { resolveStepTargets, scaledDelayMs } from "@/lib/domain";
import { CHANNEL_LABEL, clock, DELIVERY_LABEL, duration, listOf, time } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { useDirectory } from "@/lib/queries";
import type { DeliveryAttempt, EscalationPath, EscalationStep, IncidentDetail } from "@/lib/types";

/** Where an escalation stands. `next` is the step that runs when the countdown reaches zero. */
export function escalationState(detail: IncidentDetail | undefined, paths: EscalationPath[]) {
  const run = detail?.escalation_run;
  if (!detail || !run) return null;
  const path = paths.find((p) => p.id === run.escalation_path_id);
  const pending = detail.incident.status === "New" && (run.status === "Active" || run.status === "PendingGrace");
  const next = pending ? path?.steps[run.current_step_index] : undefined;
  const repeating = Boolean(
    next && detail.delivery_attempts.some((a) => a.escalation_run_id === run.id && a.step_index === next.step_index && !a.is_cancel),
  );
  return { run, path, pending, next, repeating, dueMs: pending ? (run.next_step_due_at_ms ?? null) : null };
}

export function Countdown({ dueMs, className }: { dueMs: number; className?: string }) {
  const left = dueMs - useNow(1000);
  if (left <= 0) return <span className={cn("font-semibold", className)}>now</span>;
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
  return (step: EscalationStep) => {
    const names = [...step.target_group_ids.map(groupName), ...step.target_contact_ids.map(contactName)];
    return { channel: CHANNEL_LABEL[step.channel], names: listOf(names) || "nobody" };
  };
}

const offsetLabel = (step: EscalationStep, timeScale: number) => {
  if (step.delay_sec === 0) return "Straight away";
  const nominal = duration(step.delay_sec * 1000);
  return timeScale > 1 ? `After ${nominal} (${duration(scaledDelayMs(step.delay_sec, timeScale))} at ${timeScale}× speed)` : `After ${nominal}`;
};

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
  const failed = attempt.status === "Failed";
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span>{name}</span>
        <span className={cn("text-xs", failed ? "font-medium text-critical" : "text-muted-foreground")}>
          {DELIVERY_LABEL[attempt.status]} {time(attempt.created_at_ms)}
        </span>
      </div>
      {failed && attempt.error_message && <span className="text-xs text-critical">{attempt.error_message}</span>}
    </li>
  );
}

export function EscalationLadder({ detail }: { detail: IncidentDetail }) {
  const { paths, groups, contactName } = useDirectory();
  const summarize = useStepSummary();
  const state = escalationState(detail, paths);
  const { incident, delivery_attempts: attempts } = detail;
  if (!state) return <p className="text-sm text-muted-foreground">No routing rule matched, so nobody is being paged for this incident.</p>;

  const { run, path, next, dueMs } = state;
  const cancels = attempts.filter((a) => a.is_cancel);
  const earlier = attempts.filter((a) => !a.is_cancel && a.escalation_run_id !== run.id);

  return (
    <div className="flex flex-col gap-4 text-sm">
      {!path && <p className="text-muted-foreground">The path “{run.escalation_path_id}” no longer exists.</p>}
      <ol className="flex flex-col">
        {path?.steps.map((step, i) => {
          const sent = attempts.filter((a) => !a.is_cancel && a.escalation_run_id === run.id && a.step_index === step.step_index);
          const ran = i < run.current_step_index || sent.length > 0;
          const failed = sent.length > 0 && sent.every((a) => a.status === "Failed");
          const isNext = step === next;
          const tone: NodeTone = isNext ? "next" : failed ? "failed" : ran ? "done" : state.pending ? "waiting" : "skipped";
          const { channel, names } = summarize(step);
          const Icon = CHANNEL_ICON[step.channel];
          return (
            <li key={step.step_index} className="group relative flex gap-3 pb-5 last:pb-0">
              <span aria-hidden="true" className={cn("absolute top-6 bottom-0 left-[11.25px] w-[1.5px] group-last:hidden", ran && !isNext ? "bg-foreground" : "bg-border")} />
              <RailNode tone={tone}>
                {tone === "done" ? <CheckIcon /> : tone === "failed" ? <XIcon /> : tone === "skipped" ? <MinusIcon /> : i + 1}
              </RailNode>
              <div className={cn("flex min-w-0 flex-1 flex-col gap-1.5", tone === "skipped" && "text-muted-foreground")}>
                <div className="flex items-start justify-between gap-3">
                  <span className="flex items-center gap-1.5 leading-6 font-medium">
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>
                      {channel} to {names}
                    </span>
                  </span>
                  {isNext && dueMs !== null && <Countdown dueMs={dueMs} className="leading-6 text-critical" />}
                </div>
                <span className="text-xs text-muted-foreground">
                  {tone === "skipped" ? "Not needed" : offsetLabel(step, incident.time_scale)}
                  {step.repeat_every_sec && i === path.steps.length - 1 ? `, then every ${duration(step.repeat_every_sec * 1000)}` : ""}
                </span>
                {sent.length > 0 && (
                  <ul className="mt-0.5 flex flex-col gap-1.5 border-t pt-2">
                    {sent.map((a) => (
                      <Delivery key={a.id} attempt={a} name={contactName(a.contact_id)} />
                    ))}
                  </ul>
                )}
                {ran && !isNext && sent.length === 0 && resolveStepTargets(step, groups).length > 0 && (
                  <span className="text-xs text-warning">Nothing was sent: this channel is off for everyone here.</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {cancels.length > 0 && (
        <div className="flex flex-col gap-2 border-t pt-4">
          <span className="flex items-center gap-2 font-medium">
            False alarm notices <Badge variant="secondary">CANCEL</Badge>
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
          <span className="font-medium">Before the incident moved to this path</span>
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
