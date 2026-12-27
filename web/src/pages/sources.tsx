import { cn } from "cn";
import { BellRingIcon, PlusIcon, SendIcon, ShieldCheckIcon, SmartphoneIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { EditSheet, SwitchField, TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, EmptyState, Facts, Loaded, Page, PageHeader, Panel, Section } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { sentence, slugify, sourceLabel } from "@/lib/format";
import type { ApiClient } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { useCommand, useDevices, useDirectory, useSmsStatus, useSourceHealth, useSources } from "@/lib/queries";
import type { Device, SmsDispatchPlan, SourceConfig } from "@/lib/types";

/** Always sends the whole config: the server replaces a missing `config_json` with an empty one. */
const saveSource = (c: ApiClient, s: SourceConfig) =>
  c.command<SourceConfig>("PUT", `/api/sources/${encodeURIComponent(s.source_type)}/${encodeURIComponent(s.source_id)}/config`, { enabled: s.enabled, config_json: s.config_json });

function pretty(json: string) {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}

function SourceSheet({ initial, existing, onClose }: { initial: SourceConfig; existing: SourceConfig[]; onClose: () => void }) {
  const isNew = !initial.source_type;
  const { locale, t } = useI18n();
  const [type, setType] = useState(initial.source_type);
  const [id, setId] = useState(initial.source_id);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [config, setConfig] = useState(() => pretty(initial.config_json));
  const [submitted, setSubmitted] = useState(false);
  const save = useCommand(saveSource, { success: () => t("sources.savedToast"), refresh: ["sources", "source-health"], onDone: onClose });
  const source_type = isNew ? slugify(type) : type;
  const source_id = isNew ? slugify(id) || "default" : id;
  const typeError = !source_type
    ? t("sources.typeRequired")
    : isNew && existing.some((s) => s.source_type === source_type && s.source_id === source_id)
      ? t("sources.existsError")
      : undefined;

  let configError: string | undefined;
  try {
    const value = JSON.parse(config) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      configError = t("sources.jsonObjectError");
    }
  } catch (error) {
    configError = t("sources.jsonInvalidError", { detail: (error as Error).message });
  }

  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? t("sources.addSourceTitle") : `${sourceLabel(type, locale)} (${id})`}
      onSubmit={() => {
        setSubmitted(true);
        if (!typeError && !configError) save.mutate({ source_type, source_id, enabled, config_json: JSON.stringify(JSON.parse(config)), updated_at_ms: 0 });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("sources.saveSource")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </>
      }
    >
      <FieldGroup>
        {isNew && (
          <>
            <TextField id="source-type" label={t("sources.typeLabel")} placeholder="alertmanager" value={type} onChange={setType} error={submitted ? typeError : undefined} />
            <TextField id="source-id" label={t("common.name")} placeholder="default" value={id} onChange={setId} description={t("sources.nameDesc")} />
          </>
        )}
        <SwitchField id="source-enabled" label={t("sources.acceptSignals")} checked={enabled} onChange={setEnabled} />
        <TextField id="source-config" label={t("sources.configLabel")} multiline={14} mono value={config} onChange={setConfig} error={submitted ? configError : undefined} description={t("sources.configDesc")} />
      </FieldGroup>
    </EditSheet>
  );
}

function SourcesSection() {
  const query = useSources();
  const health = useSourceHealth().data ?? [];
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<SourceConfig | null>(null);
  const toggle = useCommand(saveSource, {
    success: (s) =>
      s.enabled
        ? t("sources.toggledOn", { source: sourceLabel(s.source_type, locale) })
        : t("sources.toggledOff", { source: sourceLabel(s.source_type, locale) }),
    refresh: ["sources", "source-health"],
  });
  return (
    <Section
      title={t("sources.sectionTitle")}
      description={t("sources.sectionDesc")}
      actions={
        <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setEditing({ source_type: "", source_id: "", enabled: true, config_json: "{}", updated_at_ms: 0 })}>
          <PlusIcon data-icon="inline-start" />
          {t("sources.addSource")}
        </CommandButton>
      }
    >
      <Loaded query={query} rows={2}>
        {(sources) => (
          <Panel className="overflow-hidden">
            {sources.length === 0 && <EmptyState title={t("sources.emptyTitle")}>{t("sources.emptyDesc")}</EmptyState>}
            <ul className="divide-y">
              {sources.map((s) => {
                const h = health.find((x) => x.source_type === s.source_type && x.source_id === s.source_id);
                const problem = s.enabled && h && !h.healthy;
                return (
                  <li key={`${s.source_type}:${s.source_id}`} className="flex items-center gap-4 px-5 py-3.5">
                    <button type="button" onClick={() => setEditing(s)} className="flex min-w-0 flex-1 flex-col items-start text-left">
                      <span className="font-medium underline-offset-4 hover:underline">
                        {sourceLabel(s.source_type, locale)} <span className="font-normal text-muted-foreground">{s.source_id}</span>
                      </span>
                      <span className={cn("text-sm", problem ? "font-medium text-critical" : "text-muted-foreground")}>
                        {!s.enabled ? t("common.off") : problem ? sentence(h.status_message) : t("common.on")}
                        {s.updated_at_ms > 0 && (
                          <>
                            {t("sources.changedPrefix")}
                            <TimeAgo ms={s.updated_at_ms} />
                          </>
                        )}
                      </span>
                    </button>
                    <Switch aria-label={t("sources.acceptSignalsAria", { source: sourceLabel(s.source_type, locale), id: s.source_id })} checked={s.enabled} disabled={toggle.isPending} onCheckedChange={(enabled) => toggle.mutate({ ...s, enabled })} />
                  </li>
                );
              })}
            </ul>
          </Panel>
        )}
      </Loaded>
      {editing && <SourceSheet initial={editing} existing={query.data ?? []} onClose={() => setEditing(null)} />}
    </Section>
  );
}

function DeviceRow({ device, owner }: { device: Device; owner: string }) {
  const { t } = useI18n();
  const test = useCommand(
    (c, critical: boolean) =>
      c.command<{ dry_run: boolean }>("POST", `/api/devices/${encodeURIComponent(device.id)}/test-push`, {
        critical,
        message: critical ? t("sources.testCriticalMsg") : t("sources.testPushMsg"),
      }),
    {
      success: (r) =>
        r.dry_run
          ? t("sources.pushDryRunToast", { name: device.name })
          : t("sources.pushSentToast", { name: device.name }),
    },
  );
  const remove = useCommand((c) => c.command("DELETE", `/api/devices/${encodeURIComponent(device.id)}`), {
    success: () => t("sources.deviceRemovedToast"),
    refresh: ["devices"],
  });
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-3.5">
      <SmartphoneIcon className="size-4 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-40 flex-1 flex-col">
        <span className="font-medium">
          {device.name} <span className="font-normal text-muted-foreground">{owner}</span>
        </span>
        <span className="text-sm text-muted-foreground">
          {t("sources.lastSeen")}
          <TimeAgo ms={device.last_seen_at_ms} />
          {device.environment !== "production" && `, ${device.environment}`}
        </span>
      </div>
      <Badge variant={device.critical_alerts_enabled ? "ok" : "warning"}>
        {device.critical_alerts_enabled ? t("sources.criticalAllowed") : t("sources.criticalNotAllowed")}
      </Badge>
      <div className="flex items-center gap-1">
        <CommandButton scope="devices:write" size="sm" variant="outline" pending={test.isPending && !test.variables} disabled={test.isPending} onClick={() => test.mutate(false)}>
          <SendIcon data-icon="inline-start" />
          {t("sources.testPush")}
        </CommandButton>
        <CommandButton
          scope="devices:write"
          size="sm"
          variant="outline"
          pending={test.isPending && test.variables}
          disabled={test.isPending || !device.critical_alerts_enabled}
          title={device.critical_alerts_enabled ? t("sources.criticalAllowedTitle") : t("sources.criticalNotAllowedTitle")}
          onClick={() => test.mutate(true)}
        >
          <BellRingIcon data-icon="inline-start" />
          {t("sources.testCritical")}
        </CommandButton>
        <ConfirmButton
          scope="devices:write"
          size="icon-sm"
          variant="ghost"
          icon={Trash2Icon}
          label={t("sources.removeDeviceLabel", { name: device.name })}
          title={t("sources.removeDeviceTitle", { name: device.name })}
          description={<p>{t("sources.removeDeviceDesc", { owner })}</p>}
          confirm={t("sources.removeDeviceConfirm")}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
        />
      </div>
    </li>
  );
}

function DevicesSection() {
  const query = useDevices();
  const { contactName } = useDirectory();
  const { t } = useI18n();
  return (
    <Section title={t("sources.iphonesTitle")} description={t("sources.iphonesDesc")}>
      <Loaded query={query} rows={2}>
        {(devices) => (
          <Panel className="overflow-hidden">
            {devices.length === 0 && <EmptyState title={t("sources.noIphonesTitle")}>{t("sources.noIphonesDesc")}</EmptyState>}
            <ul className="divide-y">
              {devices.map((d) => (
                <DeviceRow key={d.id} device={d} owner={contactName(d.contact_id)} />
              ))}
            </ul>
          </Panel>
        )}
      </Loaded>
    </Section>
  );
}

function SmsSection() {
  const query = useSmsStatus();
  const { t } = useI18n();
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState(() => t("sources.smsDefaultMsg"));
  const [result, setResult] = useState<SmsDispatchPlan | null>(null);
  const test = useCommand((c, body: { destination_phone: string; message: string }) => c.command<SmsDispatchPlan>("POST", "/api/channels/hardware-sms/test", body), { onDone: setResult });
  return (
    <Section title={t("sources.smsTitle")} description={t("sources.smsDesc")}>
      <Loaded query={query} rows={2}>
        {(sms) => {
          const mock = sms.mode === "mock";
          const guarded = sms.test_redirect_phone_configured;
          return (
            <Panel className="grid md:grid-cols-2 md:divide-x">
              <div className="flex flex-col gap-5 p-5">
                <Facts
                  items={[
                    [t("common.status"), <span className={cn("font-medium", !sms.healthy && "text-critical")}>{sms.healthy ? t("sources.smsHealthy") : t("sources.smsNotResponding")}</span>],
                    [t("sources.smsMode"), mock ? t("sources.smsModeMock") : sms.mode],
                    [t("sources.smsGatewayAddress"), sms.gateway_url_configured ? t("common.set") : t("common.notSet")],
                    [t("sources.smsTestPhone"), guarded ? t("common.set") : <span className="font-medium text-critical">{t("common.notSet")}</span>],
                  ]}
                />
                <p className="flex gap-2.5 border-t pt-4 text-sm text-muted-foreground">
                  {guarded ? <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" /> : <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-critical" aria-hidden="true" />}
                  {guarded ? t("sources.smsGuardedDesc") : t("sources.smsUnguardedDesc")}
                </p>
              </div>
              <form
                className="flex flex-col gap-5 border-t p-5 md:border-t-0"
                onSubmit={(e) => {
                  e.preventDefault();
                  setResult(null);
                  test.mutate({ destination_phone: phone.trim(), message });
                }}
              >
                <FieldGroup>
                  <TextField id="sms-phone" label={t("sources.smsPretendLabel")} type="tel" inputMode="tel" placeholder="+15550100" value={phone} onChange={setPhone} description={t("sources.smsPretendDesc")} />
                  <TextField id="sms-message" label={t("common.message")} value={message} onChange={setMessage} />
                </FieldGroup>
                <CommandButton scope="simulator:write" type="submit" variant="outline" className="w-fit" pending={test.isPending} disabled={!guarded || !phone.trim() || !message.trim()}>
                  {t("sources.smsSendTest")}
                </CommandButton>
                {result && (
                  <p role="status" className="text-sm">
                    {mock
                      ? t("sources.smsResultWouldSend", {
                          message: result.message,
                          dest: result.destination_phone,
                          redirected: result.redirected ? t("sources.smsResultInsteadOf", { orig: result.original_phone }) : "",
                        })
                      : t("sources.smsResultSent", {
                          message: result.message,
                          dest: result.destination_phone,
                          redirected: result.redirected ? t("sources.smsResultInsteadOf", { orig: result.original_phone }) : "",
                        })}
                  </p>
                )}
              </form>
            </Panel>
          );
        }}
      </Loaded>
    </Section>
  );
}

export function SourcesPage() {
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("sources.title")} description={t("sources.description")} />
      <SourcesSection />
      <DevicesSection />
      <SmsSection />
    </Page>
  );
}
