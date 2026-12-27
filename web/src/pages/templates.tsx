import { cn } from "cn";
import { ImageOffIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { saveRecord, TextField } from "@/components/forms";
import { CHANNEL_ICON } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Logo } from "@/components/shell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { byteLength, CHANNELS, fillTemplate, MAX_MESSAGE_BYTES, renderTemplate, smsSegments, snake, TEMPLATE_VARIABLES, unresolvedPlaceholders } from "@/lib/domain";
import { channelLabel, listOf, slugify } from "@/lib/format";
import { useDraft } from "@/lib/hooks";
import { useI18n } from "@/lib/i18n";
import { useCommand, useDirectory, useIncidents, useTemplates } from "@/lib/queries";
import type { Incident, MessageTemplate } from "@/lib/types";

const BLANK: MessageTemplate = { id: "", name: "", channel: "IosPush", title_template: "[{{severity}}] {{title}}", body_template: "{{summary}}", max_length: 240 };

function Preview({ template, incident }: { template: MessageTemplate; incident: Incident }) {
  const { t } = useI18n();
  const sms = template.channel === "HardwareSms";
  const body = renderTemplate(template.body_template, incident, template.max_length);
  // Without a title template the server falls back to "[severity] title".
  const title = renderTemplate(template.title_template || `[${snake(incident.severity)}] {{title}}`, incident, 120);
  if (sms) {
    return (
      <div className="flex min-h-40 flex-col justify-end rounded-lg bg-muted p-5">
        <p className="max-w-[85%] rounded-2xl rounded-bl-sm bg-card px-3.5 py-2.5 text-[0.9375rem]/5.5 break-words shadow-sm">
          {body || <span className="text-muted-foreground">{t("templates.emptyMessage")}</span>}
        </p>
      </div>
    );
  }
  return (
    <div className="flex min-h-40 items-center rounded-lg bg-sidebar p-5">
      <div className="flex w-full gap-3 rounded-2xl bg-card/95 p-3.5 text-[0.9375rem]/5 text-foreground shadow-lg">
        <span className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-primary text-primary-foreground">
          <Logo />
        </span>
        <div className="min-w-0 break-words">
          <p className="font-semibold">{title}</p>
          <p>{body || <span className="text-muted-foreground">{t("templates.emptyMessage")}</span>}</p>
        </div>
      </div>
    </div>
  );
}

function Editor({ saved, isNew }: { saved: MessageTemplate; isNew: boolean }) {
  const [, navigate] = useLocation();
  const { value: draft, dirty, set, clear } = useDraft(`template:${saved.id}`, saved);
  const [submitted, setSubmitted] = useState(false);
  const [sampleId, setSampleId] = useState("");
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const incidents = useIncidents().data ?? [];
  const { templates, paths } = useDirectory();
  const { locale, t, tp } = useI18n();
  const patch = (p: Partial<MessageTemplate>) => set({ ...draft, ...p });

  const sampleIncident = useMemo<Incident>(
    () => ({
      id: "inc_1700000000000_42",
      source_type: "frigate",
      source_id: "default",
      correlation_key: "front-entrance",
      title: t("simulator.scenarioDoorTitle"),
      summary: t("simulator.scenarioDoorSummary"),
      severity: "Critical",
      status: "New",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      time_scale: 1,
      attributes: { camera: "front-entrance", zones: "front-entrance", label: "person" },
      evidence_refs: [],
      signal_count: 1,
      created_at_ms: 0,
      updated_at_ms: 0,
      last_signal_at_ms: 0,
    }),
    [t],
  );

  const incident = incidents.find((i) => i.id === sampleId) ?? sampleIncident;
  const id = isNew ? slugify(draft.name) : draft.id;
  const sms = draft.channel === "HardwareSms";
  const full = fillTemplate(draft.body_template, incident).replace(/\s+/g, " ").trim();
  const used = byteLength(full);
  const limit = Math.min(draft.max_length, MAX_MESSAGE_BYTES);
  const over = used > limit;
  const segments = smsSegments(renderTemplate(draft.body_template, incident, draft.max_length));
  const unresolved = unresolvedPlaceholders(`${full} ${fillTemplate(draft.title_template, incident)}`);
  const usedBy = paths.filter((p) => p.steps.some((s) => s.template_id === draft.id || s.cancel_template_id === draft.id)).map((p) => p.name);

  const errors = {
    name: !id ? t("common.enterName") : isNew && templates.some((tpl) => tpl.id === id) ? t("templates.nameTaken") : undefined,
    body: !draft.body_template.trim() ? t("templates.bodyRequired") : undefined,
  };
  const save = useCommand((c, tpl: MessageTemplate) => saveRecord(c, "/api/templates", tpl, isNew), {
    success: () => t("templates.savedToast"),
    refresh: ["templates"],
    onDone: (_, tpl) => {
      clear();
      if (isNew) navigate(`/templates/${tpl.id}`);
    },
  });
  const remove = useCommand((c) => c.command("DELETE", `/api/templates/${encodeURIComponent(draft.id)}`), {
    success: () => t("templates.deletedToast"),
    refresh: ["templates"],
    onDone: () => {
      clear();
      navigate("/templates");
    },
  });

  const insert = (name: string) => {
    const field = bodyRef.current;
    const text = `{{${name}}}`;
    const [start, end] = field ? [field.selectionStart, field.selectionEnd] : [draft.body_template.length, draft.body_template.length];
    patch({ body_template: draft.body_template.slice(0, start) + text + draft.body_template.slice(end) });
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(start + text.length, start + text.length);
    });
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (!errors.name && !errors.body) save.mutate({ ...draft, id, name: draft.name.trim() });
      }}
      className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_21rem]"
    >
      <FieldGroup>
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField id="template-name" label={t("common.name")} value={draft.name} onChange={(name) => patch({ name })} error={submitted ? errors.name : undefined} />
          <Field>
            <FieldLabel htmlFor="template-channel">{t("common.channel")}</FieldLabel>
            <Picker id="template-channel" value={draft.channel} onChange={(channel) => patch({ channel })} options={CHANNELS.map((c) => ({ value: c, label: channelLabel(c, locale) }))} />
          </Field>
        </div>
        {!sms && <TextField id="template-title" label={t("common.title")} value={draft.title_template} onChange={(title_template) => patch({ title_template })} placeholder="[{{severity}}] {{title}}" description={t("templates.titleDesc")} />}
        <Field data-invalid={submitted && Boolean(errors.body)}>
          <FieldLabel htmlFor="template-body">{t("common.message")}</FieldLabel>
          <Textarea ref={bodyRef} id="template-body" rows={5} className="bg-card" value={draft.body_template} aria-invalid={submitted && Boolean(errors.body)} onChange={(e) => patch({ body_template: e.target.value })} />
          <div className="flex flex-wrap gap-1.5">
            {[...TEMPLATE_VARIABLES, ...Object.keys(incident.attributes).map((k) => `attr.${k}`)].map((name) => (
              <Button key={name} type="button" variant="secondary" size="xs" className="font-mono font-normal" onClick={() => insert(name)}>
                {name}
              </Button>
            ))}
          </div>
          <FieldDescription>{t("templates.insertHint")}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="template-max">{t("templates.maxBytesLabel")}</FieldLabel>
          <Input id="template-max" type="number" min={1} max={MAX_MESSAGE_BYTES} className="max-w-28 bg-card tabular-nums" value={draft.max_length} onChange={(e) => patch({ max_length: Math.min(MAX_MESSAGE_BYTES, Math.max(1, Math.round(Number(e.target.value) || 1))) })} />
          <FieldDescription>{t("templates.maxBytesDesc", { max: MAX_MESSAGE_BYTES })}</FieldDescription>
        </Field>
        <div className="flex flex-wrap items-center gap-2 border-t pt-5">
          <CommandButton scope="config:write" type="submit" pending={save.isPending} disabled={!dirty && !isNew}>
            {t("templates.saveTemplate")}
          </CommandButton>
          {dirty && (
            <Button type="button" variant="ghost" onClick={clear}>
              {t("common.discardChanges")}
            </Button>
          )}
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("templates.deleteTitle", { name: saved.name })}
              description={
                <p>
                  {usedBy.length
                    ? tp(
                        usedBy.length,
                        {
                          one: "templates.deleteUsedOne",
                          few: "templates.deleteUsedFew",
                          many: "templates.deleteUsedMany",
                        },
                        { paths: listOf(usedBy, locale) },
                      )
                    : t("templates.deleteUnusedDesc")}
                </p>
              }
              confirm={t("templates.deleteConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </div>
      </FieldGroup>

      <div className="flex flex-col gap-4 xl:sticky xl:top-8">
        <Preview template={draft} incident={incident} />
        <div className="flex flex-col gap-1.5">
          <div className="flex justify-between text-sm">
            <span className={cn("font-medium", over && "text-critical")}>
              {t("templates.bytesUsed", { used, limit })}
            </span>
            {sms && (
              <span className="text-muted-foreground">
                {tp(segments.segments, { one: "templates.smsCountOne", few: "templates.smsCountFew", many: "templates.smsCountMany" })}
                {segments.unicode && t("templates.specialChars")}
              </span>
            )}
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-secondary">
            <div className={cn("h-full rounded-full", over ? "bg-critical" : "bg-foreground/70")} style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
          </div>
          {over && <p className="text-sm text-critical">{t("templates.cutOff")}</p>}
        </div>
        {unresolved.length > 0 && (
          <Alert>
            <AlertTitle>{t("templates.missingValuesTitle")}</AlertTitle>
            <AlertDescription>
              {unresolved.length === 1
                ? t("templates.missingValuesOne", { list: listOf(unresolved, locale) })
                : t("templates.missingValuesMany", { list: listOf(unresolved, locale) })}
            </AlertDescription>
          </Alert>
        )}
        <Field>
          <FieldLabel htmlFor="template-sample">{t("templates.previewWith")}</FieldLabel>
          <Picker id="template-sample" value={sampleId} onChange={setSampleId} none={t("templates.sampleIncident")} options={incidents.slice(0, 20).map((i) => ({ value: i.id, label: <span className="truncate">{i.title}</span> }))} />
        </Field>
        <p className="flex gap-2 text-sm text-muted-foreground">
          <ImageOffIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {t("templates.privacyNote")}
        </p>
      </div>
    </form>
  );
}

export function TemplatesPage({ id }: { id?: string }) {
  const query = useTemplates();
  const { locale, t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("templates.title")} description={t("templates.description")}>
        <Button variant="outline" asChild>
          <Link href="/templates/new">
            <PlusIcon data-icon="inline-start" />
            {t("templates.newTemplate")}
          </Link>
        </Button>
      </PageHeader>
      <Loaded query={query}>
        {(templates) => {
          const isNew = id === "new";
          const current = isNew ? BLANK : (templates.find((tpl) => tpl.id === id) ?? (id ? undefined : templates[0]));
          return (
            <div className="grid items-start gap-8 lg:grid-cols-[13.5rem_minmax(0,1fr)]">
              <nav aria-label={t("templates.navAria")} className="flex flex-col gap-px">
                {templates.map((tpl) => {
                  const Icon = CHANNEL_ICON[tpl.channel];
                  const active = tpl.id === current?.id;
                  return (
                    <Link key={tpl.id} href={`/templates/${tpl.id}`} aria-current={active ? "page" : undefined} className={cn("flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium", active ? "bg-secondary" : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground")}>
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-label={channelLabel(tpl.channel, locale)} />
                      <span className="truncate">{tpl.name}</span>
                    </Link>
                  );
                })}
              </nav>
              {current ? (
                <Editor key={isNew ? "new" : current.id} saved={current} isNew={isNew} />
              ) : (
                <Panel>
                  <EmptyState title={id ? t("templates.notFound") : t("templates.emptyTitle")}>{t("templates.emptyDesc")}</EmptyState>
                </Panel>
              )}
            </div>
          );
        }}
      </Loaded>
    </Page>
  );
}
