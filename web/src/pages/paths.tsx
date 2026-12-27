import { cn } from "cn";
import { ArrowDownIcon, ArrowLeftIcon, ArrowUpIcon, CopyIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { RailNode, useStepSummary } from "@/components/escalation";
import { DurationInput, PeoplePicker, saveRecord, SwitchField, TextField } from "@/components/forms";
import { CHANNEL_ICON } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CHANNELS, checkPath, resolveStepTargets, type PathIssue } from "@/lib/domain";
import { CHANNEL_LABEL, duration, listOf, plural, slugify } from "@/lib/format";
import { useDraft } from "@/lib/hooks";
import { useCommand, useDevices, useDirectory, usePaths, useRules } from "@/lib/queries";
import type { EscalationPath, EscalationStep } from "@/lib/types";

const offset = (sec: number) => (sec === 0 ? "Straight away" : `After ${duration(sec * 1000)}`);

/** Longer waits get taller gaps, on a log scale, so the rhythm of a path is visible at a glance. */
const gapHeight = (sec: number) => (sec <= 0 ? 8 : Math.min(64, 8 + Math.log2(1 + sec / 15) * 8));

function PathCard({ path }: { path: EscalationPath }) {
  const summarize = useStepSummary();
  const { groups, contacts, templates } = useDirectory();
  const rules = useRules().data?.filter((r) => r.escalation_path_id === path.id) ?? [];
  const errors = checkPath(path, { groups, contacts, templates }).filter((i) => i.level === "error").length;
  return (
    <li>
      <Link href={`/paths/${path.id}`} className="flex flex-col gap-4 px-5 py-5 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <span className="text-lg font-semibold tracking-[-0.012em]">{path.name}</span>
          <span className="text-sm text-muted-foreground">
            {errors > 0 && <span className="mr-3 font-medium text-critical">{plural(errors, "problem")}</span>}
            {rules.length ? `Used by ${listOf(rules.map((r) => r.name))}` : "Not used by any rule"}
          </span>
        </div>
        <ol className="flex flex-col gap-3 sm:flex-row sm:gap-0">
          {path.steps.map((step, i) => {
            const Icon = CHANNEL_ICON[step.channel];
            const { channel, names } = summarize(step);
            return (
              <li key={i} className="relative flex min-w-0 flex-1 gap-3 sm:flex-col sm:gap-2 sm:pr-4">
                {i < path.steps.length - 1 && <span aria-hidden="true" className="absolute top-3 right-0 left-7 hidden h-px bg-border sm:block" />}
                <span className="relative grid size-6 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground">
                  <Icon className="size-3.5" aria-hidden="true" />
                </span>
                <span className="flex min-w-0 flex-col text-sm">
                  <span className="text-xs text-muted-foreground">{offset(step.delay_sec)}</span>
                  <span className="font-medium">{channel}</span>
                  <span className="truncate text-muted-foreground">{names}</span>
                </span>
              </li>
            );
          })}
        </ol>
      </Link>
    </li>
  );
}

export function PathsPage() {
  const query = usePaths();
  return (
    <Page>
      <PageHeader title="Escalation paths" description="Who is paged, in what order, until somebody acknowledges.">
        <Button asChild>
          <Link href="/paths/new">
            <PlusIcon data-icon="inline-start" />
            New path
          </Link>
        </Button>
      </PageHeader>
      <Loaded query={query} rows={3}>
        {(paths) => (
          <Panel className="overflow-hidden">
            {paths.length === 0 && <EmptyState title="No escalation paths yet">Until one exists, incidents are recorded but nobody is paged.</EmptyState>}
            <ul className="divide-y">
              {paths.map((p) => (
                <PathCard key={p.id} path={p} />
              ))}
            </ul>
          </Panel>
        )}
      </Loaded>
    </Page>
  );
}

const newStep = (previous?: EscalationStep): EscalationStep => ({
  step_index: 0,
  delay_sec: previous ? previous.delay_sec + 300 : 0,
  channel: previous?.channel === "IosPush" ? "IosCritical" : previous ? "HardwareSms" : "IosPush",
  target_contact_ids: previous?.target_contact_ids ?? [],
  target_group_ids: previous?.target_group_ids ?? [],
  template_id: "",
  on_delivery_error: "AdvanceImmediately",
});

function StepForm({ step, index, isLast, onChange }: { step: EscalationStep; index: number; isLast: boolean; onChange: (step: EscalationStep) => void }) {
  const { contacts, groups, templates } = useDirectory();
  const patch = (p: Partial<EscalationStep>) => onChange({ ...step, ...p });
  const id = (name: string) => `step-${index}-${name}`;
  const fits = (sms: boolean) => templates.filter((t) => (t.channel === "HardwareSms") === sms).map((t) => ({ value: t.id, label: t.name }));
  const sms = step.channel === "HardwareSms";
  return (
    <FieldGroup className="border-t p-5">
      <div className="grid gap-5 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={id("delay")}>Runs after</FieldLabel>
          <DurationInput id={id("delay")} seconds={step.delay_sec} onChange={(delay_sec) => patch({ delay_sec })} />
          <FieldDescription>Counted from the start of the incident.</FieldDescription>
        </Field>
        <Field>
          <FieldLabel>Channel</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={step.channel}
            aria-label="Channel"
            onValueChange={(v) => {
              if (!v) return;
              const channel = v as EscalationStep["channel"];
              const keep = (channel === "HardwareSms") === sms;
              patch({ channel, ...(keep ? {} : { template_id: "", cancel_template_id: null }) });
            }}
          >
            {CHANNELS.map((c) => (
              <ToggleGroupItem key={c} value={c}>
                {CHANNEL_LABEL[c]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FieldDescription>{{ IosPush: "A time-sensitive notification.", IosCritical: "Sounds even when the phone is silent.", HardwareSms: "Works without internet." }[step.channel]}</FieldDescription>
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor={id("people")}>Notify</FieldLabel>
        <PeoplePicker id={id("people")} contacts={contacts} groups={groups} contactIds={step.target_contact_ids} groupIds={step.target_group_ids} onChange={({ contactIds, groupIds }) => patch({ target_contact_ids: contactIds, target_group_ids: groupIds })} />
      </Field>
      <div className="grid gap-5 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={id("template")}>Message</FieldLabel>
          <Picker id={id("template")} value={step.template_id} placeholder="Choose a template" options={fits(sms)} onChange={(template_id) => patch({ template_id })} />
        </Field>
        <Field>
          <FieldLabel htmlFor={id("cancel")}>If it was a false alarm</FieldLabel>
          <Picker id={id("cancel")} value={step.cancel_template_id ?? ""} none="Send nothing" options={fits(sms)} onChange={(v) => patch({ cancel_template_id: v || null })} />
          <FieldDescription>Sent once to each person this step reached.</FieldDescription>
        </Field>
      </div>
      <SwitchField
        id={id("skip")}
        label="Skip ahead when nothing gets through"
        description="Runs the next step at once if every delivery here fails."
        checked={step.on_delivery_error === "AdvanceImmediately"}
        onChange={(on) => patch({ on_delivery_error: on ? "AdvanceImmediately" : "WaitNormal" })}
      />
      {(isLast || Boolean(step.repeat_every_sec)) && (
        <div className="flex flex-col gap-3">
          <SwitchField id={id("repeat")} label="Repeat until acknowledged" description="Only the last step can repeat." checked={Boolean(step.repeat_every_sec)} onChange={(on) => patch({ repeat_every_sec: on ? 900 : null })} />
          {Boolean(step.repeat_every_sec) && <DurationInput id={id("repeat-every")} aria-label="Repeat every" seconds={step.repeat_every_sec ?? 0} onChange={(s) => patch({ repeat_every_sec: Math.max(1, s) })} />}
        </div>
      )}
    </FieldGroup>
  );
}

function IssueList({ issues }: { issues: PathIssue[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {issues.map((i, n) => (
        <li key={n} className={cn("flex gap-2 text-sm", i.level === "error" ? "text-critical" : "text-warning")}>
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-label={i.level === "error" ? "Problem" : "Warning"} />
          {i.message}
        </li>
      ))}
    </ul>
  );
}

function PathEditor({ saved, isNew }: { saved: EscalationPath; isNew: boolean }) {
  const [, navigate] = useLocation();
  const { value: draft, dirty, set, clear } = useDraft(`path:${isNew ? "new" : saved.id}`, saved);
  const [openStep, setOpenStep] = useState<number | null>(isNew ? 0 : null);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups, templates, paths } = useDirectory();
  const devices = useDevices().data;
  const rules = useRules().data?.filter((r) => r.escalation_path_id === saved.id) ?? [];
  const summarize = useStepSummary();

  const id = isNew ? slugify(draft.name) : draft.id;
  const nameError = !id ? "Enter a name." : isNew && paths.some((p) => p.id === id) ? "Another path already uses this name." : undefined;
  const issues = checkPath(draft, { contacts, groups, templates, devices });
  const blocked = issues.some((i) => i.level === "error");
  const { steps } = draft;
  const last = steps[steps.length - 1];
  const reached = new Set(steps.flatMap((s) => resolveStepTargets(s, groups)));

  const setSteps = (next: EscalationStep[]) => set({ ...draft, steps: next.map((s, i) => ({ ...s, step_index: i })) });
  /** Swaps who is paged but keeps both times, so the path stays in order. */
  const move = (from: number, to: number) => {
    const a = steps[from];
    const b = steps[to];
    if (!a || !b) return;
    const next = [...steps];
    next[from] = { ...b, delay_sec: a.delay_sec, repeat_every_sec: a.repeat_every_sec };
    next[to] = { ...a, delay_sec: b.delay_sec, repeat_every_sec: b.repeat_every_sec };
    setSteps(next);
    if (openStep === from) setOpenStep(to);
  };

  const save = useCommand((c, p: EscalationPath) => saveRecord(c, "/api/escalation-paths", p, isNew), {
    success: "Escalation path saved.",
    refresh: ["escalation-paths"],
    onDone: (_, p) => {
      clear();
      if (isNew) navigate(`/paths/${p.id}`);
    },
  });
  const remove = useCommand((c) => c.command("DELETE", `/api/escalation-paths/${encodeURIComponent(saved.id)}`), {
    success: "Escalation path deleted.",
    refresh: ["escalation-paths"],
    onDone: () => {
      clear();
      navigate("/paths");
    },
  });
  const submit = () => {
    setSubmitted(true);
    if (nameError || blocked) return;
    // Absent optional fields are left out: the server reads a missing key as "not set".
    const clean = steps.map(({ repeat_every_sec, cancel_template_id, ...s }) => ({
      ...s,
      ...(repeat_every_sec ? { repeat_every_sec } : {}),
      ...(cancel_template_id ? { cancel_template_id } : {}),
    }));
    save.mutate({ ...draft, id, name: draft.name.trim(), steps: clean });
  };

  return (
    <>
      <PageHeader
        title={isNew ? "New escalation path" : saved.name}
        description={last && (reached.size ? `Reaches ${plural(reached.size, "person", "people")}. The last step runs ${last.delay_sec ? `${duration(last.delay_sec * 1000)} in` : "straight away"}${last.repeat_every_sec ? ` and repeats every ${duration(last.repeat_every_sec * 1000)}` : ""}.` : "Reaches nobody yet.")}
      >
        {!isNew && (
          <ConfirmButton
            scope="config:write"
            variant="ghost"
            className="text-destructive"
            icon={Trash2Icon}
            label="Delete"
            title={`Delete ${saved.name}?`}
            description={<p>{rules.length ? `${listOf(rules.map((r) => r.name))} will match incidents but page nobody.` : "No routing rule uses this path."}</p>}
            confirm="Delete path"
            pending={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        )}
      </PageHeader>
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField id="path-name" label="Name" value={draft.name} autoFocus={isNew} onChange={(name) => set({ ...draft, name })} error={submitted ? nameError : undefined} />
        <TextField id="path-description" label="Description" value={draft.description} onChange={(description) => set({ ...draft, description })} />
      </div>
      <div className="flex flex-col">
        <ol className="flex flex-col">
          {steps.map((step, i) => {
            const Icon = CHANNEL_ICON[step.channel];
            const { channel, names } = summarize(step);
            const own = issues.filter((x) => x.step === i);
            const open = openStep === i;
            const wait = step.delay_sec - (steps[i - 1]?.delay_sec ?? 0);
            const failed = own.some((x) => x.level === "error");
            return (
              <li key={i} className="relative grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-4">
                {i > 0 && (
                  <div className="col-span-2 grid grid-cols-subgrid" style={{ height: gapHeight(wait) }}>
                    <span aria-hidden="true" className="justify-self-center border-l-[1.5px] border-input" />
                  </div>
                )}
                <div className="flex flex-col items-center pt-4.5">
                  <RailNode tone={failed ? "failed" : "waiting"}>{i + 1}</RailNode>
                  <span aria-hidden="true" className={cn("flex-1 border-l-[1.5px]", i < steps.length - 1 ? "border-input" : "border-dashed border-input")} />
                </div>
                <Panel className={cn("overflow-hidden transition-shadow", open && "shadow-md")}>
                  <div className="flex items-center gap-1 pr-2">
                    <button type="button" aria-expanded={open} onClick={() => setOpenStep(open ? null : i)} className="flex min-w-0 flex-1 items-center gap-4 py-3.5 pl-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                      <span className="flex min-w-0 flex-col">
                        <span className="text-sm text-muted-foreground">{offset(step.delay_sec)}{step.repeat_every_sec && i === steps.length - 1 ? `, then every ${duration(step.repeat_every_sec * 1000)}` : ""}</span>
                        <span className="flex items-center gap-2 font-medium">
                          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate">{channel} to {names}</span>
                        </span>
                      </span>
                    </button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move step ${i + 1} up`} title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)} className="hidden sm:inline-flex">
                      <ArrowUpIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move step ${i + 1} down`} title="Move down" disabled={i === steps.length - 1} onClick={() => move(i, i + 1)} className="hidden sm:inline-flex">
                      <ArrowDownIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Duplicate step ${i + 1}`} title="Duplicate" onClick={() => { setSteps([...steps.slice(0, i + 1), { ...step }, ...steps.slice(i + 1)]); setOpenStep(i + 1); }} className="hidden sm:inline-flex">
                      <CopyIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove step ${i + 1}`} title="Remove" onClick={() => { setSteps(steps.filter((_, n) => n !== i)); setOpenStep(null); }}>
                      <Trash2Icon />
                    </Button>
                  </div>
                  {own.length > 0 && (submitted || !isNew || dirty) && <div className="px-5 pb-4"><IssueList issues={own} /></div>}
                  {open && <StepForm key={i} step={step} index={i} isLast={i === steps.length - 1} onChange={(next) => setSteps(steps.map((s, n) => (n === i ? next : s)))} />}
                </Panel>
              </li>
            );
          })}
        </ol>
        <div className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-center gap-x-4">
          <span aria-hidden="true" className={cn("h-full justify-self-center border-l-[1.5px] border-dashed border-input", !steps.length && "invisible")} />
          <Button type="button" variant="outline" className="mt-4 w-fit" onClick={() => { setSteps([...steps, newStep(last)]); setOpenStep(steps.length); }}>
            <PlusIcon data-icon="inline-start" />
            Add step
          </Button>
        </div>
      </div>
      {submitted && <IssueList issues={issues.filter((i) => i.step === null)} />}
      <div className="sticky bottom-0 flex items-center gap-2 border-t bg-background py-4">
        <CommandButton scope="config:write" pending={save.isPending} disabled={!dirty && !isNew} onClick={submit}>
          Save path
        </CommandButton>
        {dirty && (
          <Button variant="ghost" onClick={() => { clear(); setOpenStep(null); }}>
            Discard changes
          </Button>
        )}
        <span role="status" className={cn("ml-auto text-sm", submitted && blocked ? "text-critical" : "text-muted-foreground")}>
          {submitted && blocked ? "Fix the problems above to save." : dirty && !isNew ? "Unsaved changes. Running escalations use the new version as soon as you save." : ""}
        </span>
      </div>
    </>
  );
}

const BLANK: EscalationPath = { id: "", name: "", description: "", steps: [newStep()] };

export function PathPage({ id }: { id: string }) {
  const query = usePaths();
  const isNew = id === "new";
  return (
    <Page narrow className="gap-6 pb-0">
      <Link href="/paths" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        Escalation paths
      </Link>
      <Loaded query={query}>
        {(paths) => {
          const saved = isNew ? BLANK : paths.find((p) => p.id === id);
          return saved ? <PathEditor key={id} saved={saved} isNew={isNew} /> : <Panel><EmptyState title="This path does not exist" /></Panel>;
        }}
      </Loaded>
    </Page>
  );
}
