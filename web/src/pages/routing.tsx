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
import { duration, listOf, localMinuteLabel, minuteLabel, severityLabel, slugify, sourceLabel } from "@/lib/format";
import type { ApiClient } from "@/lib/http";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import { useCommand, useDirectory, useRules, useSources } from "@/lib/queries";
import type { AttributeCondition, MatchOp, RoutingRule, Severity } from "@/lib/types";

const OP_KEYS: { value: MatchOp; key: TranslationKey }[] = [
  { value: "Equals", key: "routing.opEquals" },
  { value: "InList", key: "routing.opInList" },
  { value: "Prefix", key: "routing.opPrefix" },
  { value: "Contains", key: "routing.opContains" },
];

/** Unset optional fields are left out: the server reads a missing key as "not set". */
function wire({ min_severity, time_window, auto_resolve_on_clear, requires_ack, ...rule }: RoutingRule): RoutingRule {
  return {
    ...rule,
    requires_ack,
    ...(min_severity ? { min_severity } : {}),
    ...(time_window ? { time_window } : {}),
    ...(requires_ack && auto_resolve_on_clear ? { auto_resolve_on_clear: true } : {}),
  };
}
const saveRule = (client: ApiClient, rule: RoutingRule, isNew = false) => saveRecord(client, "/api/routing-rules", wire(rule), isNew);

const Value = ({ children }: { children: ReactNode }) => <span className="font-medium text-foreground">{children}</span>;

/** Reads a rule out as a sentence, so nobody has to decode a grid of fields. */
function RuleSentence({ rule }: { rule: RoutingRule }) {
  const { locale, t } = useI18n();
  const { time_window: w } = rule;
  const opLabel = (op: MatchOp) => {
    const found = OP_KEYS.find((o) => o.value === op);
    return found ? t(found.key) : op;
  };
  return (
    <p className="text-sm/6 text-muted-foreground">
      <Value>{rule.source_type ? sourceLabel(rule.source_type, locale) : t("routing.anySource")}</Value>
      {rule.min_severity && rule.min_severity !== "Info" ? (
        <>
          , <Value>{severityLabel(rule.min_severity, locale)}</Value>
          {rule.min_severity === "Critical" ? "" : t("routing.orWorse")}
        </>
      ) : (
        `, ${t("routing.anySeverity")}`
      )}
      {rule.conditions.map((c, i) => (
        <span key={i}>
          , {c.key} {opLabel(c.op)} <Value>{c.op === "InList" ? c.values.join(" / ") : c.value}</Value>
        </span>
      ))}
      {w && w.start_minute !== w.end_minute && (
        <>
          {t("routing.windowFrom")}
          <Value>{minuteLabel(w.start_minute)}</Value>
          {t("routing.windowTo")}
          <Value>{minuteLabel(w.end_minute)} UTC</Value>
        </>
      )}
    </p>
  );
}

function ConditionRow({ condition, index, onChange, onRemove }: { condition: AttributeCondition; index: number; onChange: (c: AttributeCondition) => void; onRemove: () => void }) {
  const { t } = useI18n();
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
      <Input aria-label={t("routing.attributeAria", { index: index + 1 })} placeholder="camera" className="bg-card font-mono text-[0.8125rem]" value={condition.key} onChange={(e) => onChange({ ...condition, key: e.target.value.trim() })} />
      <Picker
        aria-label={t("routing.comparisonAria", { index: index + 1 })}
        value={condition.op}
        options={OP_KEYS.map((o) => ({ value: o.value, label: t(o.key) }))}
        onChange={(op) => apply(text, op)}
      />
      <Input aria-label={t("routing.valueAria", { index: index + 1 })} placeholder={list ? "front-entrance, loading-dock" : "front-entrance"} className="bg-card font-mono text-[0.8125rem]" value={text} onChange={(e) => apply(e.target.value, condition.op)} />
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t("routing.removeConditionAria", { index: index + 1 })} onClick={onRemove}>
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
  const { locale, t } = useI18n();
  const patch = (p: Partial<RoutingRule>) => setDraft({ ...draft, ...p });
  const id = isNew ? slugify(draft.name) : draft.id;
  const sourceTypes = [...new Set(["alertmanager", "frigate", "simulator", ...sources.map((s) => s.source_type), draft.source_type])].filter(Boolean);
  const window = draft.time_window;

  const errors = {
    name: !id ? t("common.enterName") : isNew && rules.some((r) => r.id === id) ? t("routing.nameTaken") : undefined,
    path: !draft.escalation_path_id ? t("routing.choosePathError") : undefined,
    conditions: draft.conditions.some((c) => !c.key || (c.op === "InList" ? !c.values.length : !c.value)) ? t("routing.emptyConditionsError") : undefined,
  };
  const save = useCommand((c, rule: RoutingRule) => saveRule(c, rule, isNew), {
    success: () => t("routing.savedToast"),
    refresh: ["routing-rules"],
    onDone: onClose,
  });
  const remove = useCommand((c) => c.command("DELETE", `/api/routing-rules/${encodeURIComponent(draft.id)}`), {
    success: () => t("routing.deletedToast"),
    refresh: ["routing-rules"],
    onDone: onClose,
  });

  return (
    <EditSheet
      open
      wide
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? t("routing.sheetNewTitle") : initial.name}
      onSubmit={() => {
        setSubmitted(true);
        if (!errors.name && !errors.path && !errors.conditions) save.mutate({ ...draft, id, name: draft.name.trim() });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("routing.saveRule")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("routing.deleteRuleTitle", { name: initial.name })}
              description={<p>{t("routing.deleteRuleDesc")}</p>}
              confirm={t("routing.deleteRuleConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </>
      }
    >
      <FieldGroup>
        <TextField id="rule-name" label={t("common.name")} autoFocus={isNew} value={draft.name} onChange={(name) => patch({ name })} error={submitted ? errors.name : undefined} />
        <div className="grid gap-5 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="rule-source">{t("common.source")}</FieldLabel>
            <Picker id="rule-source" value={draft.source_type} none={t("routing.anySource")} options={sourceTypes.map((s) => ({ value: s, label: sourceLabel(s, locale) }))} onChange={(source_type) => patch({ source_type })} />
          </Field>
          <Field>
            <FieldLabel htmlFor="rule-severity">{t("routing.lowestSeverity")}</FieldLabel>
            <Picker id="rule-severity" value={draft.min_severity ?? ""} none={t("routing.anySeverityTitle")} options={SEVERITIES.map((s) => ({ value: s, label: <SeverityLabel severity={s} /> }))} onChange={(s) => patch({ min_severity: s || null })} />
          </Field>
        </div>
        <Field data-invalid={submitted && Boolean(errors.conditions)}>
          <FieldLabel>{t("routing.attributesAllMatch")}</FieldLabel>
          {draft.conditions.map((c, i) => (
            <ConditionRow key={i} index={i} condition={c} onChange={(next) => patch({ conditions: draft.conditions.map((x, n) => (n === i ? next : x)) })} onRemove={() => patch({ conditions: draft.conditions.filter((_, n) => n !== i) })} />
          ))}
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => patch({ conditions: [...draft.conditions, { key: "", op: "Equals", value: "", values: [] }] })}>
              <PlusIcon data-icon="inline-start" />
              {t("routing.addCondition")}
            </Button>
          </div>
          {submitted && errors.conditions && <FieldError>{errors.conditions}</FieldError>}
        </Field>
        <SwitchField id="rule-window" label={t("routing.onlyCertainHours")} checked={Boolean(window)} onChange={(on) => patch({ time_window: on ? { start_minute: 1320, end_minute: 360 } : null })} />
        {window && (
          <Field>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Input type="time" aria-label={t("routing.fromUtcAria")} className="w-32 bg-card" value={minuteLabel(window.start_minute)} onChange={(e) => e.target.value && patch({ time_window: { ...window, start_minute: toMinute(e.target.value) } })} />
              {t("routing.toWord")}
              <Input type="time" aria-label={t("routing.toUtcAria")} className="w-32 bg-card" value={minuteLabel(window.end_minute)} onChange={(e) => e.target.value && patch({ time_window: { ...window, end_minute: toMinute(e.target.value) } })} />
              UTC
            </div>
            <FieldDescription>
              {window.start_minute === window.end_minute
                ? t("routing.equalTimes")
                : t("routing.utcExplain", {
                    start: localMinuteLabel(window.start_minute),
                    end: localMinuteLabel(window.end_minute),
                    overnight: window.start_minute > window.end_minute ? t("routing.overnightSuffix") : "",
                  })}
            </FieldDescription>
          </Field>
        )}
        <Field data-invalid={submitted && Boolean(errors.path)} className="border-t pt-5">
          <FieldLabel htmlFor="rule-path">{t("routing.thenPageThrough")}</FieldLabel>
          <Picker id="rule-path" value={draft.escalation_path_id} placeholder={t("routing.choosePathPlaceholder")} options={paths.map((p) => ({ value: p.id, label: p.name }))} onChange={(escalation_path_id) => patch({ escalation_path_id })} />
          {submitted && errors.path && <FieldError>{errors.path}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-grace">{t("routing.gracePeriod")}</FieldLabel>
          <DurationInput id="rule-grace" seconds={draft.grace_window_sec} onChange={(grace_window_sec) => patch({ grace_window_sec })} />
          <FieldDescription>{t("routing.gracePeriodDesc")}</FieldDescription>
        </Field>
        <SwitchField
          id="rule-ack"
          label={t("routing.requiresAck")}
          description={draft.requires_ack ? t("routing.requiresAckTrue") : t("routing.requiresAckFalse")}
          checked={draft.requires_ack}
          onChange={(requires_ack) =>
            patch(requires_ack ? { requires_ack } : { requires_ack, auto_resolve_on_clear: false })
          }
        />
        <SwitchField
          id="rule-auto-resolve"
          label={t("routing.autoResolveOnClear")}
          description={draft.requires_ack ? t("routing.autoResolveOnClearDesc") : t("routing.autoResolveOnClearDisabled")}
          checked={draft.requires_ack ? Boolean(draft.auto_resolve_on_clear) : true}
          disabled={!draft.requires_ack}
          onChange={(auto_resolve_on_clear) => patch({ auto_resolve_on_clear })}
        />
        <Field>
          <FieldLabel htmlFor="rule-priority">{t("routing.priority")}</FieldLabel>
          <Input id="rule-priority" type="number" className="w-28 bg-card tabular-nums" value={draft.priority} onChange={(e) => patch({ priority: Math.round(Number(e.target.value) || 0) })} />
          <FieldDescription>{t("routing.priorityDesc")}</FieldDescription>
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
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<RoutingRule | null>(null);
  const [testing, setTesting] = useState(false);
  const [sample, setSample] = useState({ source_type: "frigate", severity: "High" as Severity, attributes: "label=person\ncamera=front-entrance", minute: minuteOfDayUtc(Date.now()) });
  const input: RoutingInput = { ...sample, attributes: parseAttributes(sample.attributes) };
  const pathName = (id: string) => paths.find((p) => p.id === id)?.name;

  const toggle = useCommand((c, rule: RoutingRule) => saveRule(c, rule), {
    success: (_, r) => (r.enabled ? t("routing.toggledOnToast", { name: r.name }) : t("routing.toggledOffToast", { name: r.name })),
    refresh: ["routing-rules"],
  });
  const reorder = useCommand(
    async (c, changed: RoutingRule[]) => {
      for (const rule of changed) await saveRule(c, rule);
    },
    { success: () => t("routing.orderSavedToast"), refresh: ["routing-rules"] },
  );

  return (
    <Page>
      <PageHeader title={t("routing.title")} description={t("routing.description")}>
        <Button variant="outline" aria-pressed={testing} onClick={() => setTesting(!testing)}>
          {testing ? t("routing.closeTest") : t("routing.testSignal")}
        </Button>
        <CommandButton
          scope="config:write"
          onClick={() => {
            const highest = Math.max(0, ...(query.data ?? []).map((r) => r.priority));
            setEditing({ id: "", name: "", priority: highest + 10, enabled: true, source_type: "", conditions: [], escalation_path_id: "", grace_window_sec: 0, requires_ack: true, auto_resolve_on_clear: false });
          }}
        >
          <PlusIcon data-icon="inline-start" />
          {t("routing.newRule")}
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
                    <FieldLabel htmlFor="test-source">{t("common.source")}</FieldLabel>
                    <Input id="test-source" className="bg-card" value={sample.source_type} onChange={(e) => setSample({ ...sample, source_type: e.target.value })} />
                    <FieldLabel htmlFor="test-severity">{t("common.severity")}</FieldLabel>
                    <Picker id="test-severity" value={sample.severity} options={SEVERITIES.map((s) => ({ value: s, label: <SeverityLabel severity={s} /> }))} onChange={(severity) => setSample({ ...sample, severity })} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="test-time">{t("routing.timeUtc")}</FieldLabel>
                    <Input id="test-time" type="time" className="bg-card" value={minuteLabel(sample.minute)} onChange={(e) => e.target.value && setSample({ ...sample, minute: toMinute(e.target.value) })} />
                    <FieldDescription>{t("routing.localTime", { time: localMinuteLabel(sample.minute) })}</FieldDescription>
                  </Field>
                  <TextField id="test-attributes" label={t("simulator.attributesLabel")} multiline={4} mono value={sample.attributes} onChange={(attributes) => setSample({ ...sample, attributes })} />
                  <p role="status" className="border-t pt-4 font-medium md:col-span-3">
                    {winner ? (
                      t("routing.winnerMatch", {
                        name: winner.name,
                        path: pathName(winner.escalation_path_id) ?? t("routing.missingPathInline"),
                      })
                    ) : (
                      <span className="text-critical">{t("routing.noRuleMatchesTest")}</span>
                    )}
                  </p>
                </Panel>
              )}
              <Panel className="overflow-hidden">
                {rules.length === 0 && <EmptyState title={t("routing.emptyTitle")}>{t("routing.emptyDesc")}</EmptyState>}
                <ol className="divide-y">
                  {rules.map((rule, i) => {
                    const mismatch = testing ? ruleMismatch(rule, input, locale) : null;
                    const won = rule === winner;
                    const path = pathName(rule.escalation_path_id);
                    return (
                      <li key={rule.id} className={cn("grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-4 px-5 py-4 transition-opacity", testing && !won && "opacity-55", won && "bg-ok/8")}>
                        <div className="flex flex-col items-center">
                          <Button variant="ghost" size="icon-xs" aria-label={t("routing.checkEarlier", { name: rule.name })} disabled={i === 0 || reorder.isPending} onClick={() => move(i, i - 1)}>
                            <ArrowUpIcon />
                          </Button>
                          <span className="text-sm font-semibold tabular-nums" title={t("routing.priorityTitle", { priority: rule.priority })}>{i + 1}</span>
                          <Button variant="ghost" size="icon-xs" aria-label={t("routing.checkLater", { name: rule.name })} disabled={i === rules.length - 1 || reorder.isPending} onClick={() => move(i, i + 1)}>
                            <ArrowDownIcon />
                          </Button>
                        </div>
                        <button type="button" onClick={() => setEditing(rule)} className="flex min-w-0 flex-col items-start gap-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <span className={cn("font-medium underline-offset-4 hover:underline", !rule.enabled && "text-muted-foreground")}>{rule.name}</span>
                          <RuleSentence rule={rule} />
                          <span className="flex flex-wrap items-center gap-x-2 text-sm">
                            <ArrowRightIcon className="size-3.5 text-muted-foreground" aria-label={t("routing.pagesThroughAria")} />
                            <span className={cn("font-medium", !path && "text-critical")}>{path ?? t("routing.pathMissing")}</span>
                            <span className="text-muted-foreground">
                              {listOf(
                                [
                                  rule.grace_window_sec ? t("routing.afterGrace", { duration: duration(rule.grace_window_sec * 1000, locale) }) : "",
                                  rule.requires_ack
                                    ? rule.auto_resolve_on_clear
                                      ? t("routing.autoResolvesAfterAck")
                                      : ""
                                    : t("routing.resolvesWhenClear"),
                                ].filter(Boolean),
                                locale,
                              )}
                            </span>
                          </span>
                          {testing && (
                            <span className={cn("text-sm font-medium", won ? "text-ok" : "text-muted-foreground")}>
                              {won ? t("routing.matchesFirst") : (mismatch ?? t("routing.alsoMatches"))}
                            </span>
                          )}
                        </button>
                        <Switch aria-label={t("routing.toggleRuleAria", { name: rule.name })} checked={rule.enabled} disabled={toggle.isPending} onCheckedChange={(enabled) => toggle.mutate({ ...rule, enabled })} className="mt-1" />
                      </li>
                    );
                  })}
                </ol>
              </Panel>
              {rules.length > 0 && (
                <p className="max-w-[65ch] text-sm text-muted-foreground">{t("routing.footerNote")}</p>
              )}
              {editing && <RuleSheet key={editing.id || "new"} initial={editing} rules={rules} onClose={() => setEditing(null)} />}
            </>
          );
        }}
      </Loaded>
    </Page>
  );
}
