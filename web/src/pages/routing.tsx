import { cn } from "cn";
import { ArrowDownIcon, ArrowRightIcon, ArrowUpIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { DurationInput, EditSheet, saveRecord, SwitchField, TextField } from "@/components/forms";
import { SeverityLabel } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { byPriority, evaluateRouting, minuteOfDayUtc, ruleMismatch, SEVERITIES, type RoutingInput } from "@/lib/domain";
import { duration, listOf, localMinuteLabel, minuteLabel, slugify, sourceLabel } from "@/lib/format";
import type { ApiClient } from "@/lib/http";
import { useCommand, useDirectory, useRules, useSources } from "@/lib/queries";
import type { AttributeCondition, MatchOp, RoutingRule, Severity } from "@/lib/types";

const OPS: { value: MatchOp; label: string }[] = [
  { value: "Equals", label: "is" },
  { value: "InList", label: "is one of" },
  { value: "Prefix", label: "starts with" },
  { value: "Contains", label: "contains" },
];
const opLabel = (op: MatchOp) => OPS.find((o) => o.value === op)?.label ?? op;

/** Unset optional fields are left out: the server reads a missing key as "not set". */
function wire({ min_severity, time_window, ...rule }: RoutingRule): RoutingRule {
  return { ...rule, ...(min_severity ? { min_severity } : {}), ...(time_window ? { time_window } : {}) };
}
const saveRule = (client: ApiClient, rule: RoutingRule, isNew = false) => saveRecord(client, "/api/routing-rules", wire(rule), isNew);

const Value = ({ children }: { children: ReactNode }) => <span className="font-medium text-foreground">{children}</span>;

/** Reads a rule out as a sentence, so nobody has to decode a grid of fields. */
function RuleSentence({ rule }: { rule: RoutingRule }) {
  const { time_window: w } = rule;
  return (
    <p className="text-sm/6 text-muted-foreground">
      <Value>{rule.source_type ? sourceLabel(rule.source_type) : "Any source"}</Value>
      {rule.min_severity && rule.min_severity !== "Info" ? <>, <Value>{rule.min_severity}</Value>{rule.min_severity === "Critical" ? "" : " or worse"}</> : ", any severity"}
      {rule.conditions.map((c, i) => (
        <span key={i}>
          , {c.key} {opLabel(c.op)} <Value>{c.op === "InList" ? c.values.join(" / ") : c.value}</Value>
        </span>
      ))}
      {w && w.start_minute !== w.end_minute && (
        <>
          , from <Value>{minuteLabel(w.start_minute)}</Value> to <Value>{minuteLabel(w.end_minute)} UTC</Value>
        </>
      )}
    </p>
  );
}

function ConditionRow({ condition, index, onChange, onRemove }: { condition: AttributeCondition; index: number; onChange: (c: AttributeCondition) => void; onRemove: () => void }) {
  const list = condition.op === "InList";
  // The raw text is kept while typing, so a trailing comma is not swallowed.
  const [text, setText] = useState(list ? condition.values.join(", ") : condition.value);
  const apply = (raw: string, op: MatchOp) => {
    setText(raw);
    const values = op === "InList" ? raw.split(",").map((v) => v.trim()).filter(Boolean) : [];
    onChange({ ...condition, op, value: op === "InList" ? "" : raw, values });
  };
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7.5rem_minmax(0,1.2fr)_auto] items-center gap-2">
      <Input aria-label={`Attribute ${index + 1}`} placeholder="camera" className="bg-card font-mono text-[0.8125rem]" value={condition.key} onChange={(e) => onChange({ ...condition, key: e.target.value.trim() })} />
      <Picker aria-label={`Comparison ${index + 1}`} value={condition.op} options={OPS} onChange={(op) => apply(text, op)} />
      <Input aria-label={`Value ${index + 1}`} placeholder={list ? "front-entrance, loading-dock" : "front-entrance"} className="bg-card font-mono text-[0.8125rem]" value={text} onChange={(e) => apply(e.target.value, condition.op)} />
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove condition ${index + 1}`} onClick={onRemove}>
        <XIcon />
      </Button>
    </div>
  );
}

const toMinute = (value: string) => {
  const [h = 0, m = 0] = value.split(":").map(Number);
  return h * 60 + m;
};

function RuleSheet({ initial, rules, onClose }: { initial: RoutingRule; rules: RoutingRule[]; onClose: () => void }) {
  const isNew = !initial.id;
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const { paths } = useDirectory();
  const sources = useSources().data ?? [];
  const patch = (p: Partial<RoutingRule>) => setDraft({ ...draft, ...p });
  const id = isNew ? slugify(draft.name) : draft.id;
  const sourceTypes = [...new Set(["alertmanager", "frigate", "simulator", ...sources.map((s) => s.source_type), draft.source_type])].filter(Boolean);
  const window = draft.time_window;

  const errors = {
    name: !id ? "Enter a name." : isNew && rules.some((r) => r.id === id) ? "Another rule already uses this name." : undefined,
    path: !draft.escalation_path_id ? "Choose an escalation path." : undefined,
    conditions: draft.conditions.some((c) => !c.key || (c.op === "InList" ? !c.values.length : !c.value)) ? "Fill in or remove the empty conditions." : undefined,
  };
  const save = useCommand((c, rule: RoutingRule) => saveRule(c, rule, isNew), { success: "Rule saved.", refresh: ["routing-rules"], onDone: onClose });
  const remove = useCommand((c) => c.command("DELETE", `/api/routing-rules/${encodeURIComponent(draft.id)}`), { success: "Rule deleted.", refresh: ["routing-rules"], onDone: onClose });

  return (
    <EditSheet
      open
      wide
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? "New routing rule" : initial.name}
      onSubmit={() => {
        setSubmitted(true);
        if (!errors.name && !errors.path && !errors.conditions) save.mutate({ ...draft, id, name: draft.name.trim() });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            Save rule
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {!isNew && (
            <ConfirmButton scope="config:write" type="button" variant="ghost" className="ml-auto text-destructive" icon={Trash2Icon} label="Delete" title={`Delete ${initial.name}?`} description={<p>Signals it matched will fall through to the rules below it.</p>} confirm="Delete rule" pending={remove.isPending} onConfirm={() => remove.mutate()} />
          )}
        </>
      }
    >
      <FieldGroup>
        <TextField id="rule-name" label="Name" autoFocus={isNew} value={draft.name} onChange={(name) => patch({ name })} error={submitted ? errors.name : undefined} />
        <div className="grid gap-5 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="rule-source">Source</FieldLabel>
            <Picker id="rule-source" value={draft.source_type} none="Any source" options={sourceTypes.map((s) => ({ value: s, label: sourceLabel(s) }))} onChange={(source_type) => patch({ source_type })} />
          </Field>
          <Field>
            <FieldLabel htmlFor="rule-severity">Lowest severity</FieldLabel>
            <Picker id="rule-severity" value={draft.min_severity ?? ""} none="Any severity" options={SEVERITIES.map((s) => ({ value: s, label: <SeverityLabel severity={s} /> }))} onChange={(s) => patch({ min_severity: s || null })} />
          </Field>
        </div>
        <Field data-invalid={submitted && Boolean(errors.conditions)}>
          <FieldLabel>Attributes, all must match</FieldLabel>
          {draft.conditions.map((c, i) => (
            <ConditionRow key={i} index={i} condition={c} onChange={(next) => patch({ conditions: draft.conditions.map((x, n) => (n === i ? next : x)) })} onRemove={() => patch({ conditions: draft.conditions.filter((_, n) => n !== i) })} />
          ))}
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => patch({ conditions: [...draft.conditions, { key: "", op: "Equals", value: "", values: [] }] })}>
              <PlusIcon data-icon="inline-start" />
              Add condition
            </Button>
          </div>
          {submitted && errors.conditions && <FieldError>{errors.conditions}</FieldError>}
        </Field>
        <SwitchField id="rule-window" label="Only at certain hours" checked={Boolean(window)} onChange={(on) => patch({ time_window: on ? { start_minute: 1320, end_minute: 360 } : null })} />
        {window && (
          <Field>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Input type="time" aria-label="From, UTC" className="w-32 bg-card" value={minuteLabel(window.start_minute)} onChange={(e) => e.target.value && patch({ time_window: { ...window, start_minute: toMinute(e.target.value) } })} />
              to
              <Input type="time" aria-label="To, UTC" className="w-32 bg-card" value={minuteLabel(window.end_minute)} onChange={(e) => e.target.value && patch({ time_window: { ...window, end_minute: toMinute(e.target.value) } })} />
              UTC
            </div>
            <FieldDescription>
              {window.start_minute === window.end_minute
                ? "Equal times mean all day."
                : `The server works in UTC. For you today that is ${localMinuteLabel(window.start_minute)} to ${localMinuteLabel(window.end_minute)}${window.start_minute > window.end_minute ? ", overnight" : ""}. Clock changes will shift it.`}
            </FieldDescription>
          </Field>
        )}
        <Field data-invalid={submitted && Boolean(errors.path)} className="border-t pt-5">
          <FieldLabel htmlFor="rule-path">Then page through</FieldLabel>
          <Picker id="rule-path" value={draft.escalation_path_id} placeholder="Choose an escalation path" options={paths.map((p) => ({ value: p.id, label: p.name }))} onChange={(escalation_path_id) => patch({ escalation_path_id })} />
          {submitted && errors.path && <FieldError>{errors.path}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-grace">Grace period</FieldLabel>
          <DurationInput id="rule-grace" seconds={draft.grace_window_sec} onChange={(grace_window_sec) => patch({ grace_window_sec })} />
          <FieldDescription>Paging waits this long, so the source can still call it off, for example when someone disarms the alarm.</FieldDescription>
        </Field>
        <SwitchField id="rule-ack" label="A person must acknowledge" description={draft.requires_ack ? "The incident stays open even if the source clears." : "The incident resolves itself when the source clears."} checked={draft.requires_ack} onChange={(requires_ack) => patch({ requires_ack })} />
        <Field>
          <FieldLabel htmlFor="rule-priority">Priority</FieldLabel>
          <Input id="rule-priority" type="number" className="w-28 bg-card tabular-nums" value={draft.priority} onChange={(e) => patch({ priority: Math.round(Number(e.target.value) || 0) })} />
          <FieldDescription>The lowest number is checked first.</FieldDescription>
        </Field>
      </FieldGroup>
    </EditSheet>
  );
}

function parseAttributes(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split("\n").flatMap((line) => {
      const at = line.indexOf("=");
      return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : [];
    }),
  );
}

export function RoutingPage() {
  const query = useRules();
  const { paths } = useDirectory();
  const [editing, setEditing] = useState<RoutingRule | null>(null);
  const [testing, setTesting] = useState(false);
  const [sample, setSample] = useState({ source_type: "frigate", severity: "High" as Severity, attributes: "label=person\ncamera=front-entrance", minute: minuteOfDayUtc(Date.now()) });
  const input: RoutingInput = { ...sample, attributes: parseAttributes(sample.attributes) };
  const pathName = (id: string) => paths.find((p) => p.id === id)?.name;

  const toggle = useCommand((c, rule: RoutingRule) => saveRule(c, rule), { success: (_, r) => (r.enabled ? `${r.name} is on.` : `${r.name} is off.`), refresh: ["routing-rules"] });
  const reorder = useCommand(
    async (c, changed: RoutingRule[]) => {
      for (const rule of changed) await saveRule(c, rule);
    },
    { success: "Order saved.", refresh: ["routing-rules"] },
  );

  return (
    <Page>
      <PageHeader title="Routing rules" description="Every new signal is checked from the top. The first rule that matches decides who gets paged.">
        <Button variant="outline" aria-pressed={testing} onClick={() => setTesting(!testing)}>
          {testing ? "Close test" : "Test a signal"}
        </Button>
        <CommandButton
          scope="config:write"
          onClick={() => {
            const highest = Math.max(0, ...(query.data ?? []).map((r) => r.priority));
            setEditing({ id: "", name: "", priority: highest + 10, enabled: true, source_type: "", conditions: [], escalation_path_id: "", grace_window_sec: 0, requires_ack: true });
          }}
        >
          <PlusIcon data-icon="inline-start" />
          New rule
        </CommandButton>
      </PageHeader>
      <Loaded query={query}>
        {(data) => {
          const rules = [...data].sort(byPriority);
          const winner = testing ? evaluateRouting(rules, input) : undefined;
          const move = (from: number, to: number) => {
            const next = [...rules];
            const [rule] = next.splice(from, 1);
            if (!rule) return;
            next.splice(to, 0, rule);
            // Reuse the existing numbers so only the two swapped rules change; renumber when they collide.
            const numbers = rules.map((r) => r.priority);
            const distinct = new Set(numbers).size === numbers.length;
            const placed = next.map((r, i) => ({ ...r, priority: distinct ? (numbers[i] ?? 0) : (i + 1) * 10 }));
            reorder.mutate(placed.filter((r) => rules.find((o) => o.id === r.id)?.priority !== r.priority));
          };
          return (
            <>
              {testing && (
                <Panel className="grid gap-5 p-5 md:grid-cols-[12rem_12rem_minmax(0,1fr)]">
                  <Field>
                    <FieldLabel htmlFor="test-source">Source</FieldLabel>
                    <Input id="test-source" className="bg-card" value={sample.source_type} onChange={(e) => setSample({ ...sample, source_type: e.target.value })} />
                    <FieldLabel htmlFor="test-severity">Severity</FieldLabel>
                    <Picker id="test-severity" value={sample.severity} options={SEVERITIES.map((s) => ({ value: s, label: s }))} onChange={(severity) => setSample({ ...sample, severity })} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="test-time">Time, UTC</FieldLabel>
                    <Input id="test-time" type="time" className="bg-card" value={minuteLabel(sample.minute)} onChange={(e) => e.target.value && setSample({ ...sample, minute: toMinute(e.target.value) })} />
                    <FieldDescription>{localMinuteLabel(sample.minute)} where you are</FieldDescription>
                  </Field>
                  <TextField id="test-attributes" label="Attributes, one per line" multiline={4} mono value={sample.attributes} onChange={(attributes) => setSample({ ...sample, attributes })} />
                  <p role="status" className="border-t pt-4 font-medium md:col-span-3">
                    {winner ? (
                      <>
                        “{winner.name}” matches and pages through {pathName(winner.escalation_path_id) ?? "a path that no longer exists"}.
                      </>
                    ) : (
                      <span className="text-critical">No rule matches. The incident would be recorded, but nobody would be paged.</span>
                    )}
                  </p>
                </Panel>
              )}
              <Panel className="overflow-hidden">
                {rules.length === 0 && <EmptyState title="No routing rules yet">Until one matches, incidents are recorded but nobody is paged.</EmptyState>}
                <ol className="divide-y">
                  {rules.map((rule, i) => {
                    const mismatch = testing ? ruleMismatch(rule, input) : null;
                    const won = rule === winner;
                    const path = pathName(rule.escalation_path_id);
                    return (
                      <li key={rule.id} className={cn("grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-4 px-5 py-4 transition-opacity", testing && !won && "opacity-55", won && "bg-ok/8")}>
                        <div className="flex flex-col items-center">
                          <Button variant="ghost" size="icon-xs" aria-label={`Check ${rule.name} earlier`} disabled={i === 0 || reorder.isPending} onClick={() => move(i, i - 1)}>
                            <ArrowUpIcon />
                          </Button>
                          <span className="text-sm font-semibold tabular-nums" title={`Priority ${rule.priority}`}>{i + 1}</span>
                          <Button variant="ghost" size="icon-xs" aria-label={`Check ${rule.name} later`} disabled={i === rules.length - 1 || reorder.isPending} onClick={() => move(i, i + 1)}>
                            <ArrowDownIcon />
                          </Button>
                        </div>
                        <button type="button" onClick={() => setEditing(rule)} className="flex min-w-0 flex-col items-start gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <span className={cn("font-medium underline-offset-4 hover:underline", !rule.enabled && "text-muted-foreground")}>{rule.name}</span>
                          <RuleSentence rule={rule} />
                          <span className="flex flex-wrap items-center gap-x-2 text-sm">
                            <ArrowRightIcon className="size-3.5 text-muted-foreground" aria-label="Pages through" />
                            <span className={cn("font-medium", !path && "text-critical")}>{path ?? "Path no longer exists"}</span>
                            <span className="text-muted-foreground">
                              {listOf([rule.grace_window_sec ? `after ${duration(rule.grace_window_sec * 1000)} grace` : "", rule.requires_ack ? "" : "resolves itself when clear"].filter(Boolean))}
                            </span>
                          </span>
                          {testing && <span className={cn("text-sm font-medium", won ? "text-ok" : "text-muted-foreground")}>{won ? "Matches first" : (mismatch ?? "Also matches, but a rule above wins")}</span>}
                        </button>
                        <Switch aria-label={`${rule.name} is on`} checked={rule.enabled} disabled={toggle.isPending} onCheckedChange={(enabled) => toggle.mutate({ ...rule, enabled })} className="mt-1" />
                      </li>
                    );
                  })}
                </ol>
              </Panel>
              {rules.length > 0 && (
                <p className="max-w-[65ch] text-sm text-muted-foreground">
                  When nothing matches, the incident is still recorded, but nobody is paged. A last rule with any source and any severity catches everything.
                </p>
              )}
              {editing && <RuleSheet key={editing.id || "new"} initial={editing} rules={rules} onClose={() => setEditing(null)} />}
            </>
          );
        }}
      </Loaded>
    </Page>
  );
}
