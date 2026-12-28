/**
 * In-browser stand-in for the Triage server, so every screen works without a backend. It follows the
 * same engine rules (routing, grace, escalation, exact-once cancels, idempotency, audit), holds
 * everything in memory and sends nothing anywhere.
 */
import { isSafeAvatarUrl } from "@/lib/avatar";
import { pathsReferencingDestination } from "@/lib/destinations";
import { evaluateRouting, isClosed, minuteOfDayUtc, planCancels, renderTemplate, resolveStepTargets, sanitizePlainText, scaledDelayMs, severityRank, snake } from "@/lib/domain";
import { ApiError, type ApiRequest, type StreamHandlers, type Transport } from "@/lib/http";
import { tStatic } from "@/lib/i18n";
import type {
  AuditEntry,
  ChannelKind,
  Contact,
  ContactGroup,
  DeliveryAttempt,
  DeliveryStatus,
  Destination,
  DispatchedNotification,
  EscalationPath,
  EscalationRun,
  Incident,
  IncidentEvent,
  MessageTemplate,
  MqttDiscoverResult,
  OperationSpec,
  RoutingRule,
  Severity,
  SignalKind,
  SmsDestinationConfigInput,
  SmsDestinationConfigView,
  SmsDispatchPlan,
  SmsGatewayMode,
  SourceConfig,
  UserProfile,
} from "@/lib/types";
import * as fixtures from "./fixtures";
import catalog from "./operations.json";

const ACTOR = "demo-operator";
const REDIRECT_PHONE = "+15550199";
const CORRELATION_WINDOW_MS = 900_000;

interface Signal {
  source_type: string;
  source_id?: string;
  correlation_key: string;
  kind: SignalKind;
  severity: Severity;
  title: string;
  summary?: string;
  attributes?: Record<string, string>;
  evidence_refs?: Incident["evidence_refs"];
  is_test?: boolean;
}

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const ok = (body: unknown, status = 200): Answer => ({ status, body });
const fail = (status: number, error: string, message: string): Answer => ({ status, body: { error, message } });

const operations: OperationSpec[] = catalog;

class DemoServer {
  private seq = 0;
  private incidents = new Map<string, Incident>();
  private runs = new Map<string, EscalationRun>();
  private events: IncidentEvent[] = [];
  private attempts: DeliveryAttempt[] = [];
  private audit: AuditEntry[] = [];
  private replies = new Map<string, { fingerprint: string; answer: Answer }>();
  private dispatches: DispatchedNotification[] = [];
  private contacts = new Map(fixtures.contacts.map((c) => [c.id, c]));
  private groups = new Map(fixtures.groups.map((g) => [g.id, g]));
  private templates = new Map(fixtures.templates.map((t) => [t.id, t]));
  private paths = new Map(fixtures.paths.map((p) => [p.id, p]));
  private rules = new Map(fixtures.rules.map((r) => [r.id, r]));
  private devices = new Map(fixtures.devices(Date.now()).map((d) => [d.id, d]));
  private profiles = new Map(fixtures.profiles(Date.now()).map((p) => [p.owner_key, p]));
  private destinations = new Map(fixtures.destinations(Date.now()).map((d) => [d.id, d]));
  private sources: SourceConfig[];
  private listeners = new Set<StreamHandlers>();

  constructor() {
    const now = Date.now();
    this.sources = [
      {
        source_type: "alertmanager",
        source_id: "default",
        enabled: true,
        config_json: JSON.stringify({
          alertmanager_url: "http://alertmanager.example.com:9093",
          troubleshoot_url: "https://runbooks.example.com",
        }),
        updated_at_ms: now - 20 * 86_400_000,
      },
      {
        source_type: "frigate",
        source_id: "default",
        enabled: true,
        config_json: JSON.stringify({
          base_url: "https://nvr.example.com",
          go2rtc_url: "https://nvr.example.com:1984",
          mqtt_broker: "mqtt://mosquitto.example.local:1883",
          mqtt_topic_prefix: "frigate",
          correlation_scope: "camera",
          min_score: 0.75,
          tracked_labels: ["person", "car"],
          required_zones: [],
          known_sub_labels: ["delivery-driver"],
          disarmed_profiles: ["disarmed"],
          require_alarm_armed: false,
          alarm_cache_max_stale_ms: 300_000,
        }),
        updated_at_ms: now - 9 * 86_400_000,
      },
      {
        source_type: "frigate",
        source_id: "annex",
        enabled: false,
        config_json: JSON.stringify({
          base_url: "https://annex-nvr.example.com",
          go2rtc_url: "https://annex-nvr.example.com:1984",
          correlation_scope: "camera",
          min_score: 0.8,
          tracked_labels: ["person"],
          known_sub_labels: [],
          require_alarm_armed: true,
          alarm_cache_max_stale_ms: 120_000,
        }),
        updated_at_ms: now - 2 * 86_400_000,
      },
    ];
    this.seed(now);
    setInterval(() => this.runDue(Date.now()), 500);
  }

  subscribe(handlers: StreamHandlers) {
    this.listeners.add(handlers);
    handlers.onState("demo");
    return () => void this.listeners.delete(handlers);
  }

  private emit(name: string, payload: unknown) {
    const data = JSON.stringify(payload);
    for (const l of this.listeners) l.onEvent(name, data);
  }

  private id(prefix: string, now: number) {
    return `${prefix}_${now}_${++this.seq}`;
  }

  private record(incidentId: string, type: string, actor: string, message: string, now: number, payload: unknown = {}) {
    const event: IncidentEvent = {
      id: this.id("ev", now),
      incident_id: incidentId,
      event_type: type,
      actor,
      message,
      payload_json: JSON.stringify(payload),
      created_at_ms: now,
    };
    this.events.push(event);
    return event;
  }

  // --- Engine ----------------------------------------------------------------------------------

  private startRun(inc: Incident, path: EscalationPath, now: number) {
    const start = inc.grace_until_ms && now < inc.grace_until_ms ? inc.grace_until_ms : now;
    const first = path.steps[0];
    this.runs.set(inc.id, {
      id: this.id("run", now),
      incident_id: inc.id,
      escalation_path_id: path.id,
      status: !first ? "Completed" : start > now ? "PendingGrace" : "Active",
      current_step_index: 0,
      next_step_due_at_ms: first ? start + scaledDelayMs(first.delay_sec, inc.time_scale) : null,
      started_at_ms: start,
      updated_at_ms: now,
    });
  }

  private stopRun(incidentId: string, status: "Acked" | "Cancelled", now: number) {
    const run = this.runs.get(incidentId);
    if (run) this.runs.set(incidentId, { ...run, status, next_step_due_at_ms: null, updated_at_ms: now });
  }

  ingest(sig: Signal, now: number, dryRun = false, timeScale = 1): Incident {
    const rules = [...this.rules.values()];
    const attributes = sig.attributes ?? {};
    const route = (severity: Severity, attrs: Record<string, string>) =>
      evaluateRouting(rules, { source_type: sig.source_type, severity, attributes: attrs, minute: minuteOfDayUtc(now) });

    const existing = [...this.incidents.values()].find(
      (i) =>
        !isClosed(i.status) &&
        i.source_type === sig.source_type &&
        i.correlation_key === sig.correlation_key &&
        i.is_test === Boolean(sig.is_test) &&
        now - i.last_signal_at_ms <= CORRELATION_WINDOW_MS,
    );
    if (existing) return this.applySignal(existing, sig, now, route);

    const rule = route(sig.severity, attributes);
    const scale = Math.max(1, timeScale);
    const suppressed = sig.kind === "Suppress";
    const inc: Incident = {
      id: this.id("inc", now),
      source_type: sig.source_type,
      source_id: sig.source_id ?? "default",
      correlation_key: sig.correlation_key,
      title: sig.title,
      summary: sig.summary ?? "",
      severity: sig.severity,
      status: suppressed ? "AutoSuppressed" : "New",
      activity_state: suppressed || sig.kind === "Clear" ? "Quiet" : "Live",
      requires_ack: rule?.requires_ack ?? true,
      is_test: Boolean(sig.is_test),
      dry_run: dryRun,
      time_scale: scale,
      escalation_path_id: rule?.escalation_path_id,
      routing_rule_id: rule?.id,
      grace_until_ms: rule?.grace_window_sec ? now + scaledDelayMs(rule.grace_window_sec, scale) : null,
      attributes,
      evidence_refs: sig.evidence_refs ?? [],
      signal_count: 1,
      created_at_ms: now,
      updated_at_ms: now,
      last_signal_at_ms: now,
      closed_at_ms: suppressed ? now : null,
    };
    this.incidents.set(inc.id, inc);
    const path = rule && this.paths.get(rule.escalation_path_id);
    if (path && !suppressed) this.startRun(inc, path, now);
    this.record(inc.id, "incident_created", `source:${sig.source_type}`, inc.title, now, sig);
    this.emit("incident.created", inc);
    return inc;
  }

  private applySignal(
    inc: Incident,
    sig: Signal,
    now: number,
    route: (severity: Severity, attrs: Record<string, string>) => RoutingRule | undefined,
  ): Incident {
    const next: Incident = {
      ...inc,
      attributes: { ...inc.attributes, ...sig.attributes },
      signal_count: inc.signal_count + 1,
      updated_at_ms: now,
      last_signal_at_ms: now,
    };
    let type: string;
    let message: string;
    if (sig.kind === "Trigger" || sig.kind === "Update") {
      type = sig.kind === "Trigger" ? "signal_trigger" : "signal_update";
      message = sig.title;
      next.activity_state = "Live";
      next.summary = sig.summary || inc.summary;
      if (severityRank(sig.severity) > severityRank(inc.severity)) next.severity = sig.severity;
      const upgrade = route(next.severity, next.attributes);
      const current = inc.routing_rule_id ? this.rules.get(inc.routing_rule_id) : undefined;
      if (
        upgrade &&
        upgrade.escalation_path_id !== inc.escalation_path_id &&
        (!current || upgrade.priority < current.priority)
      ) {
        next.routing_rule_id = upgrade.id;
        next.escalation_path_id = upgrade.escalation_path_id;
        const path = this.paths.get(upgrade.escalation_path_id);
        if (path) this.startRun(next, path, now);
      }
    } else if (sig.kind === "Clear") {
      next.activity_state = "Quiet";
      type = "signal_clear_quiet";
      message = "Source cleared; incident stays open";
      if (inc.status === "New" && !inc.requires_ack) {
        type = "signal_clear_resolved";
        message = "Source cleared and auto-resolved non-ACK incident";
        Object.assign(next, { status: "Resolved", closed_at_ms: now, closed_by: "source:clear" });
      }
    } else if (inc.status === "New" && inc.grace_until_ms && now <= inc.grace_until_ms) {
      type = "auto_suppressed";
      message = "Suppressed within grace window";
      Object.assign(next, { status: "AutoSuppressed", activity_state: "Quiet", closed_at_ms: now, closed_by: "source:suppress" });
    } else {
      type = "signal_suppress_late";
      message = "Suppression arrived outside grace window; incident stays open";
    }
    this.incidents.set(inc.id, next);
    if (isClosed(next.status)) this.stopRun(inc.id, "Cancelled", now);
    this.record(inc.id, type, `source:${sig.source_type}`, message, now, sig);
    this.emit("incident.updated", next);
    return next;
  }

  runDue(now: number, drillsOnly = false): number {
    let executed = 0;
    const due = [...this.runs.values()].filter(
      (r) => (r.status === "Active" || r.status === "PendingGrace") && r.next_step_due_at_ms != null && r.next_step_due_at_ms <= now,
    );
    for (const run of due) {
      const inc = this.incidents.get(run.incident_id);
      const path = this.paths.get(run.escalation_path_id);
      const step = path?.steps[run.current_step_index];
      if (!inc || !path || inc.status !== "New" || (drillsOnly && !inc.is_test)) continue;
      if (!step) {
        this.runs.set(inc.id, { ...run, status: "Completed", next_step_due_at_ms: null, updated_at_ms: now });
        continue;
      }
      const template = this.templates.get(step.template_id);
      const title = template?.title_template
        ? renderTemplate(template.title_template, inc, 120)
        : sanitizePlainText(`[${snake(inc.severity)}] ${inc.title}`, 120);
      const body = template
        ? renderTemplate(template.body_template, inc, template.max_length)
        : sanitizePlainText(`Incident ${inc.id}: ${inc.title}`, 320);

      const results = resolveStepTargets(step, [...this.groups.values()])
        .flatMap((id) => this.contacts.get(id) ?? [])
        .map((contact) => this.deliver(inc, run, step.channel, contact, { title, body, step, now }));
      const failed = results.length > 0 && results.every((r) => !r);

      const following = path.steps[run.current_step_index + 1];
      const next: EscalationRun = { ...run, status: "Active", updated_at_ms: now };
      if (following) {
        next.current_step_index += 1;
        const scheduled = run.started_at_ms + scaledDelayMs(following.delay_sec, inc.time_scale);
        next.next_step_due_at_ms = failed && step.on_delivery_error === "AdvanceImmediately" ? now : Math.max(scheduled, now);
      } else if (step.repeat_every_sec) {
        next.next_step_due_at_ms = now + scaledDelayMs(step.repeat_every_sec, inc.time_scale);
      } else {
        Object.assign(next, { status: "Completed", current_step_index: path.steps.length, next_step_due_at_ms: null });
      }
      this.runs.set(inc.id, next);
      const event = this.record(
        inc.id,
        "escalation_step_executed",
        "system:escalation",
        `Executed step ${step.step_index} (${snake(step.channel)})`,
        now,
        { step_index: step.step_index, channel: snake(step.channel), failed },
      );
      this.emit("escalation.step", event);
      executed++;
    }
    return executed;
  }

  private deliver(
    inc: Incident,
    run: EscalationRun,
    channel: ChannelKind,
    contact: Contact,
    { title, body, step, now }: { title: string; body: string; step: EscalationPath["steps"][number]; now: number },
  ): boolean {
    const attempt = (destination: string, text: string, error = "", redirectTo?: string) => {
      const status = error ? "Failed" : inc.dry_run ? "SkippedDryRun" : "Sent";
      this.attempts.push({
        id: this.id("del", now),
        incident_id: inc.id,
        escalation_run_id: run.id,
        step_index: step.step_index,
        channel,
        contact_id: contact.id,
        destination,
        template_id: step.template_id,
        cancel_template_id: step.cancel_template_id,
        is_cancel: false,
        status,
        rendered_text: text,
        error_message: error,
        created_at_ms: now,
      });
      if (error) return;
      const redirected = channel === "HardwareSms" && inc.is_test;
      this.dispatches.push({
        channel,
        destination: redirected ? (redirectTo || REDIRECT_PHONE) : destination,
        original_destination: destination,
        title: channel === "HardwareSms" ? "" : title,
        body: text,
        is_test: inc.is_test,
        is_cancel: false,
        dry_run: inc.dry_run,
        redirected,
        status,
      });
    };
    if (channel === "HardwareSms") {
      if (!contact.sms_enabled) return false;
      const selected =
        (step.destination_id ? this.destinations.get(step.destination_id) : undefined) ??
        [...this.destinations.values()].find((d) => d.kind === "hardware_sms" && d.enabled) ??
        [...this.destinations.values()][0];
      const prefix = selected?.sms.test_prefix || "[TEST] ";
      const text = inc.is_test && !body.startsWith(prefix) ? `${prefix}${body}` : body;
      const reachable = Boolean(contact.phone.trim());
      attempt(
        contact.phone,
        text,
        reachable ? "" : tStatic("demo.errEmptyPhone"),
        inc.is_test ? selected?.sms.test_redirect_phone.trim() || REDIRECT_PHONE : undefined,
      );
      return reachable;
    }
    if (!contact.push_enabled) return false;
    const devices = [...this.devices.values()].filter((d) => d.contact_id === contact.id);
    if (!devices.length) attempt("no-device", body, tStatic("demo.errNoDevicesForContact"));
    for (const d of devices) attempt(d.id, body);
    return devices.length > 0;
  }

  private act(inc: Incident, kind: "ack" | "resolve" | "false-alarm", actor: string, note: string, now: number): Answer {
    const target = kind === "ack" ? "Acked" : kind === "resolve" ? "Resolved" : "FalseAlarm";
    if (inc.status !== target) {
      if (isClosed(inc.status)) return fail(409, "already_terminal", tStatic("demo.errAlreadyClosed"));
      const next: Incident = { ...inc, status: target, updated_at_ms: now };
      if (kind === "ack") Object.assign(next, { acked_at_ms: now, acked_by: actor });
      else Object.assign(next, { activity_state: "Quiet", closed_at_ms: now, closed_by: actor });
      this.incidents.set(inc.id, next);
      this.stopRun(inc.id, kind === "ack" ? "Acked" : "Cancelled", now);
      const [type, verb] = {
        ack: ["incident_acked", "Incident acknowledged by"],
        resolve: ["incident_resolved", "Resolved by"],
        "false-alarm": ["incident_false_alarm", "Marked as false alarm by"],
      }[kind] as [string, string];
      const suffix = note.trim() && kind !== "ack" ? `: ${note}` : "";
      this.record(inc.id, type, actor, `${verb} ${actor}${suffix}`, now);
      this.emit(`incident.${kind === "ack" ? "acked" : kind === "resolve" ? "resolved" : "false_alarm"}`, next);
      inc = next;
    }
    return kind === "false-alarm" ? ok({ incident: inc, cancels_dispatched: this.cancel(inc, now) }) : ok(inc);
  }

  private cancel(inc: Incident, now: number): number {
    const plans = planCancels(this.attempts.filter((a) => a.incident_id === inc.id));
    for (const plan of plans) {
      const template = this.templates.get(plan.cancel_template_id ?? "");
      const text = template
        ? renderTemplate(template.body_template, inc, template.max_length)
        : `FALSE ALARM: Incident ${inc.id} (${inc.title}) has been cancelled.`;
      this.attempts.push({
        ...plan,
        id: this.id("can", now),
        escalation_run_id: "cancel",
        step_index: 0,
        template_id: plan.cancel_template_id ?? "",
        cancel_template_id: null,
        is_cancel: true,
        status: inc.dry_run ? "SkippedDryRun" : "Sent",
        rendered_text: inc.is_test && plan.channel === "HardwareSms" ? `[TEST] ${text}` : text,
        created_at_ms: now,
      });
    }
    if (plans.length) {
      const event = this.record(
        inc.id,
        "false_alarm_cancels_dispatched",
        "system:escalation",
        `Dispatched ${plans.length} false-alarm cancellation notice(s)`,
        now,
      );
      this.emit("incident.cancel_dispatched", event);
    }
    return plans.length;
  }

  // --- Seed history ----------------------------------------------------------------------------

  /** Replays a believable week through the engine, so timelines and deliveries agree with each other. */
  private seed(now: number) {
    const min = 60_000;
    const hour = 60 * min;
    const script: [number, (t: number) => void][] = [];
    const at = (ago: number, run: (t: number) => void) => script.push([now - ago, run]);
    let last: Record<string, string> = {};
    const open = (key: string, ago: number, sig: Omit<Signal, "correlation_key" | "kind">, dryRun = false, scale = 1) =>
      at(ago, (t) => {
        last = { ...last, [key]: this.ingest({ ...sig, correlation_key: key, kind: "Trigger" }, t, dryRun, scale).id };
      });
    const signal = (key: string, ago: number, kind: SignalKind, title = "", extra: Partial<Signal> = {}) =>
      at(ago, (t) => {
        const inc = this.incidents.get(last[key] ?? "");
        if (inc) {
          this.ingest({ source_type: inc.source_type, correlation_key: key, kind, severity: inc.severity, title, is_test: inc.is_test, ...extra }, t);
        }
      });
    const act = (key: string, ago: number, kind: "ack" | "resolve" | "false-alarm" | "note", actor: string, note = "") =>
      at(ago, (t) => {
        const inc = this.incidents.get(last[key] ?? "");
        if (!inc) return;
        if (kind === "note") this.record(inc.id, "operator_note", actor, note, t);
        else this.act(inc, kind, actor, note, t);
        const op = { ack: "incidents_ack", resolve: "incidents_resolve", "false-alarm": "incidents_mark_false_alarm", note: "incidents_add_note" }[kind];
        this.log(op, actor, inc.id, "ok", t);
      });

    open("cert-expiry", 150 * hour, { source_type: "alertmanager", severity: "Warning", title: "Certificate expires in 6 days", summary: "status.example.com renews manually.", attributes: { alertname: "CertificateExpiry", instance: "status.example.com" } });
    act("cert-expiry", 149.8 * hour, "ack", "primary-on-call");
    act("cert-expiry", 146 * hour, "resolve", "primary-on-call", "Renewed and deployed.");

    open("dock-person", 98 * hour, { source_type: "frigate", severity: "Critical", title: "Person at loading dock", summary: "Seen for 40 seconds after closing.", attributes: { camera: "loading-dock", label: "person", zones: "loading-dock", score: "0.93" } });
    signal("dock-person", 98 * hour - 5 * min, "Update", "Person still at loading dock", { severity: "Critical" });
    act("dock-person", 98 * hour - 10 * min, "note", "secondary-on-call", "Late delivery driver, confirmed by phone.");
    act("dock-person", 98 * hour - 11 * min, "false-alarm", "secondary-on-call", "Late delivery");

    open("yard-motion", 74 * hour, { source_type: "frigate", severity: "Info", title: "Vehicle in yard", summary: "Parked for two minutes.", attributes: { camera: "yard", label: "car", zones: "yard" } });
    signal("yard-motion", 74 * hour - 20_000, "Suppress", "Known vehicle");

    open("queue-depth", 51 * hour, { source_type: "alertmanager", severity: "High", title: "Job queue is not draining", summary: "12,400 jobs waiting, normally under 200.", attributes: { alertname: "QueueBacklog", service: "worker", queue: "email" } });
    act("queue-depth", 51 * hour - 4 * min, "ack", "secondary-on-call");
    signal("queue-depth", 51 * hour - 12 * min, "Clear", "Queue drained");
    act("queue-depth", 51 * hour - 30 * min, "resolve", "secondary-on-call", "Restarted two stuck workers.");

    open("yard-motion-2", 27 * hour, { source_type: "frigate", severity: "Info", title: "Movement by the side gate", summary: "Short motion, no person seen.", attributes: { camera: "side-gate", label: "cat", zones: "side-gate" } });
    signal("yard-motion-2", 27 * hour - 3 * min, "Clear", "Movement stopped");

    open("drill-weekly", 5 * hour, { source_type: "simulator", severity: "Critical", title: "Weekly paging drill", summary: "Scheduled drill.", attributes: { drill: "weekly" }, is_test: true }, true, 10);
    act("drill-weekly", 5 * hour - 40_000, "ack", "primary-on-call");
    act("drill-weekly", 5 * hour - 2 * min, "resolve", "primary-on-call", "Drill complete.");

    open("disk-node-b", 96 * min, { source_type: "alertmanager", severity: "Warning", title: "Disk 91% full on node-b", summary: "Full in about 9 hours at the current rate.", attributes: { alertname: "DiskWillFill", instance: "node-b.example.com", mountpoint: "/var/lib/data", troubleshoot_url: "https://dashboards.example.com/d/disk" } });
    act("disk-node-b", 90 * min, "ack", "secondary-on-call");
    act("disk-node-b", 84 * min, "note", "secondary-on-call", "Old build artefacts. Pruning them now and watching the trend.");
    signal("disk-node-b", 83 * min, "Update", "Disk 88% full on node-b", { summary: "Falling: 88% now, was 91%." });

    open("cooling", 14 * min, { source_type: "alertmanager", severity: "High", title: "Server room at 31 °C", summary: "Cooling unit 2 stopped reporting.", attributes: { alertname: "RoomTemperatureHigh", room: "server-room", sensor: "temp-2", severity: "high" } });
    signal("cooling", 5 * min, "Clear", "Temperature back under 28 °C");

    open("front-person", 2.1 * min, { source_type: "frigate", severity: "Critical", title: "Person at front entrance", summary: "Someone has been at the door for over a minute.", attributes: { camera: "front-entrance", label: "person", zones: "front-entrance", score: "0.94" }, evidence_refs: [{ kind: "clip", id: "evt-20417", label: "Front entrance, 38 s clip" }, { kind: "snapshot", id: "evt-20417-s", label: "Best frame" }] });
    signal("front-person", 1.2 * min, "Update", "Person still at front entrance", { severity: "Critical" });

    script.sort((a, b) => a[0] - b[0]);
    for (const [t, run] of script) {
      this.advanceTo(t);
      run(t);
      this.runDue(t);
    }
    this.advanceTo(now);
    this.dispatches = [];
  }

  /** Runs every step due before `t` at the moment it was due. */
  private advanceTo(t: number) {
    for (;;) {
      const next = Math.min(
        ...[...this.runs.values()].flatMap((r) =>
          r.next_step_due_at_ms != null && (r.status === "Active" || r.status === "PendingGrace") && this.incidents.get(r.incident_id)?.status === "New"
            ? [r.next_step_due_at_ms]
            : [],
        ),
      );
      if (next > t) return;
      this.runDue(next);
    }
  }

  // --- API -------------------------------------------------------------------------------------

  private profileFor(actor: string, now: number): UserProfile {
    const existing = this.profiles.get(actor);
    if (existing) return existing;
    const created: UserProfile = { owner_key: actor, actor, display_name: actor, avatar_data_url: "", updated_at_ms: now };
    this.profiles.set(actor, created);
    return created;
  }

  private destinationView(destination: Destination): Destination {
    return {
      ...destination,
      effective_test_redirect_configured: Boolean(destination.sms.test_redirect_phone.trim() || REDIRECT_PHONE),
    };
  }

  private credentialContextChanged(input: Partial<SmsDestinationConfigInput>, existing: Destination): boolean {
    const mode = input.mode ?? existing.sms.mode;
    const gatewayUrl = typeof input.gateway_url === "string" ? input.gateway_url.trim() : existing.sms.gateway_url.trim();
    const authHeader =
      (typeof input.auth_header === "string" ? input.auth_header.trim() || "Authorization" : existing.sms.auth_header.trim() || "Authorization");
    const authUsername = typeof input.auth_username === "string" ? input.auth_username.trim() : existing.sms.auth_username.trim();
    return (
      mode !== existing.sms.mode ||
      gatewayUrl !== existing.sms.gateway_url.trim() ||
      authHeader !== (existing.sms.auth_header.trim() || "Authorization") ||
      authUsername !== existing.sms.auth_username.trim()
    );
  }

  private resolveSmsView(input: Partial<SmsDestinationConfigInput>, existing?: Destination): SmsDestinationConfigView | null {
    const modes: SmsGatewayMode[] = ["mock", "hilink", "android_sms_gateway", "http_json", "twilio", "at_serial"];
    const mode = (input.mode ?? existing?.sms.mode ?? "mock") as SmsGatewayMode;
    if (!modes.includes(mode)) return null;
    const previous = existing?.sms;
    let hasAuthSecret = previous?.has_auth_secret ?? false;
    if (input.clear_auth_secret === true) hasAuthSecret = false;
    else if (typeof input.auth_secret === "string" && input.auth_secret.length > 0) hasAuthSecret = true;
    return {
      mode,
      gateway_url: typeof input.gateway_url === "string" ? input.gateway_url : (previous?.gateway_url ?? ""),
      test_redirect_phone: typeof input.test_redirect_phone === "string" ? input.test_redirect_phone : (previous?.test_redirect_phone ?? ""),
      test_prefix: typeof input.test_prefix === "string" ? input.test_prefix : (previous?.test_prefix ?? "[TEST] "),
      auth_username: typeof input.auth_username === "string" ? input.auth_username : (previous?.auth_username ?? ""),
      has_auth_secret: hasAuthSecret,
      auth_header: typeof input.auth_header === "string" ? input.auth_header : (previous?.auth_header ?? "Authorization"),
      from_number: typeof input.from_number === "string" ? input.from_number : (previous?.from_number ?? ""),
      device_path: typeof input.device_path === "string" ? input.device_path : (previous?.device_path ?? "/dev/ttyUSB2"),
      baud_rate: typeof input.baud_rate === "number" && Number.isFinite(input.baud_rate) ? input.baud_rate : (previous?.baud_rate ?? 115200),
    };
  }

  private log(operation: string, actor: string, target: string, outcome: string, now: number, key?: string) {
    const spec = operations.find((o) => o.operation_id === operation);
    this.audit.unshift({
      id: this.id("aud", now),
      operation_id: operation,
      actor,
      scope: (spec?.required_scope ?? "").replace(/([a-z])([A-Z])/g, "$1:$2").toLowerCase(),
      target_id: target,
      idempotency_key: key ?? `demo-${this.seq}`,
      outcome,
      detail_json: "{}",
      created_at_ms: now,
    });
  }

  handle(req: ApiRequest): Answer {
    const now = Date.now();
    const url = new URL(req.path, "http://demo.invalid");
    if (url.pathname === "/api/operations") return ok(operations);
    if (url.pathname === "/api/audit") return ok(this.audit.slice(0, 100));
    if (url.pathname === "/api/sources/frigate/mqtt/discover") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      const body = (req.body ?? {}) as Body;
      const broker = typeof body.broker === "string" ? body.broker.trim() : "";
      if (!broker) {
        return ok({
          ok: false,
          broker: "",
          suggested_prefixes: [],
          topics: [],
          detected_profile: "",
          detected_availability: "",
          error: "MQTT broker is required.",
        } satisfies MqttDiscoverResult);
      }
      return ok({
        ok: true,
        broker,
        suggested_prefixes: ["frigate"],
        topics: [
          { topic: "frigate/profile/state", payload_preview: "disarmed", retained: true },
          { topic: "frigate/available", payload_preview: "online", retained: true },
          { topic: "frigate/front_gate/review_alerts/state", payload_preview: JSON.stringify({ state: "active" }), retained: false },
        ],
        detected_profile: "disarmed",
        detected_availability: "online",
        error: "",
      } satisfies MqttDiscoverResult);
    }
    if (url.pathname === "/api/auth/me") {
      return ok({
        actor: ACTOR,
        email: "operator@example.com",
        groups: ["triage-admins"],
        scopes: ["Admin"],
        role: "admin",
        auth_method: "demo",
        profile: this.profileFor(ACTOR, now),
      });
    }

    const parts = url.pathname.split("/");
    let params: string[] = [];
    const spec = operations.find((o) => {
      const pattern = o.http_path.split("/");
      if (o.http_method !== req.method || pattern.length !== parts.length) return false;
      params = parts.filter((_, i) => pattern[i]?.startsWith(":")).map(decodeURIComponent);
      return pattern.every((p, i) => p.startsWith(":") || p === parts[i]);
    });
    if (!spec) return fail(404, "not_found", tStatic("demo.errRouteNotFound"));

    const fingerprint = `${req.path} ${JSON.stringify(req.body)}`;
    if (spec.is_command) {
      if (!req.idempotencyKey) return fail(400, "idempotency_key_required", tStatic("demo.errIdempotencyRequired"));
      const known = this.replies.get(req.idempotencyKey);
      if (known) {
        return known.fingerprint === fingerprint ? known.answer : fail(409, "idempotency_conflict", tStatic("demo.errIdempotencyConflict"));
      }
    }
    const answer = this.run(spec.operation_id, params, (req.body ?? {}) as Body, url.searchParams, now);
    if (spec.is_command && req.idempotencyKey) {
      this.replies.set(req.idempotencyKey, { fingerprint, answer });
      const target = params.join(":") || String((answer.body as Body | null)?.id ?? "");
      this.log(spec.operation_id, ACTOR, target, answer.status < 400 ? "ok" : `error_${answer.status}`, now, req.idempotencyKey);
    }
    return answer;
  }

  private detail(id: string) {
    return {
      incident: this.incidents.get(id),
      escalation_run: this.runs.get(id) ?? null,
      delivery_attempts: this.attempts.filter((a) => a.incident_id === id),
    };
  }

  private run(op: string, params: string[], body: Body, query: URLSearchParams, now: number): Answer {
    const id = params[0] ?? "";
    const upsert = <T extends { id: string }>(map: Map<string, T>) => {
      const record = { ...body, id: id || String(body.id ?? "") } as T;
      if (!record.id.trim()) return fail(400, "invalid_input", tStatic("demo.errIdRequired"));
      map.set(record.id, record);
      return ok(record);
    };
    const remove = (map: Map<string, unknown>) => ok({ deleted: map.delete(id), id });
    const byName = <T extends { name: string }>(map: Map<string, T>) =>
      ok([...map.values()].sort((a, b) => a.name.localeCompare(b.name)));

    if (op.startsWith("incidents_") && op !== "incidents_list") {
      const inc = this.incidents.get(id);
      if (!inc) return fail(404, "not_found", tStatic("demo.errIncidentNotFound"));
      const note = String(body.note ?? "");
      switch (op) {
        case "incidents_get":
          return ok(this.detail(id));
        case "incidents_timeline":
          return ok(this.events.filter((e) => e.incident_id === id));
        case "incidents_ack":
          return this.act(inc, "ack", ACTOR, note, now);
        case "incidents_resolve":
          return this.act(inc, "resolve", ACTOR, note, now);
        case "incidents_mark_false_alarm":
          return this.act(inc, "false-alarm", ACTOR, note, now);
        case "incidents_escalate_now": {
          const run = this.runs.get(id);
          if (inc.status !== "New") return fail(409, "not_escalatable", tStatic("demo.errNotEscalatable"));
          if (!run) return fail(409, "no_escalation_run", tStatic("demo.errNoEscalationRun"));
          this.runs.set(id, { ...run, status: "Active", next_step_due_at_ms: now });
          this.runDue(now);
          return ok(this.incidents.get(id) ?? inc);
        }
        case "incidents_add_note": {
          if (!note.trim()) return fail(400, "empty_note", tStatic("demo.errEmptyNote"));
          const event = this.record(id, "operator_note", ACTOR, note.trim(), now);
          this.emit("incident.note", event);
          return ok(event, 201);
        }
      }
    }

    switch (op) {
      case "incidents_list": {
        const status = query.get("status");
        return ok(
          [...this.incidents.values()]
            .filter((i) => (!status || snake(i.status) === status) && (query.get("include_test") !== "false" || !i.is_test))
            .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
            .slice(0, 100),
        );
      }
      case "profile_get":
        return ok(this.profileFor(ACTOR, now));
      case "profiles_list":
        return ok([...this.profiles.values()].sort((a, b) => a.display_name.localeCompare(b.display_name) || a.actor.localeCompare(b.actor)));
      case "profile_update": {
        const current = this.profileFor(ACTOR, now);
        let display_name = current.display_name;
        if (typeof body.display_name === "string") {
          const trimmed = body.display_name.trim();
          if ([...trimmed].length > 80) return fail(400, "invalid_input", tStatic("settings.profileNameTooLong"));
          display_name = trimmed;
        }
        let avatar_data_url = current.avatar_data_url;
        if (body.clear_avatar === true) avatar_data_url = "";
        if (typeof body.avatar_data_url === "string") {
          if (body.avatar_data_url !== "" && !isSafeAvatarUrl(body.avatar_data_url)) {
            return fail(400, "invalid_input", tStatic("demo.errProfileAvatarInvalid"));
          }
          avatar_data_url = body.avatar_data_url;
        }
        const updated: UserProfile = { ...current, display_name, avatar_data_url, updated_at_ms: now };
        this.profiles.set(ACTOR, updated);
        return ok(updated);
      }
      case "alertmanager_create_silence": {
        this.record(String(body.incident_id), "alertmanager_silence_created", ACTOR, `Created Alertmanager silence for ${String(body.duration_sec)}s`, now);
        return ok({ silence_id: this.id("sil", now), alertmanager_url: "http://alertmanager.example.com:9093", dispatched: true });
      }
      case "alertmanager_troubleshoot":
        return ok({ incident_id: body.incident_id, provider_url: `https://runbooks.example.com?incident_id=${String(body.incident_id)}`, prompt: "" });
      case "contacts_list":
        return byName(this.contacts);
      case "contacts_create":
      case "contacts_update":
        return upsert<Contact>(this.contacts);
      case "contacts_delete":
        return remove(this.contacts);
      case "contact_groups_list":
        return byName(this.groups);
      case "contact_groups_create":
        return upsert<ContactGroup>(this.groups);
      case "message_templates_list":
        return byName(this.templates);
      case "message_templates_create":
      case "message_templates_update":
        return upsert<MessageTemplate>(this.templates);
      case "message_templates_delete":
        return remove(this.templates);
      case "escalation_paths_list":
        return byName(this.paths);
      case "escalation_paths_create":
      case "escalation_paths_update":
        return upsert<EscalationPath>(this.paths);
      case "escalation_paths_delete":
        return remove(this.paths);
      case "routing_rules_list":
        return ok([...this.rules.values()].sort((a, b) => a.priority - b.priority));
      case "routing_rules_create":
      case "routing_rules_update":
        return upsert<RoutingRule>(this.rules);
      case "routing_rules_delete":
        return remove(this.rules);
      case "devices_list":
        return ok([...this.devices.values()]);
      case "devices_unregister":
        return remove(this.devices);
      case "devices_test_push":
        return this.devices.has(id) ? ok({ status: "SkippedDryRun", dry_run: true, body: `[TEST] ${String(body.message)}` }) : fail(404, "not_found", tStatic("demo.errDeviceNotFound"));
      case "sources_list":
        return ok(this.sources);
      case "sources_status":
        return ok(
          this.sources.map((s) => ({
            source_type: s.source_type,
            source_id: s.source_id,
            healthy: s.enabled,
            status_message: s.enabled ? "enabled" : "disabled",
          })),
        );
      case "sources_config_get":
        return ok(this.sources.find((s) => s.source_type === id && s.source_id === params[1]));
      case "sources_config_update": {
        const record = { source_type: id, source_id: params[1] ?? "default", enabled: true, config_json: "{}", ...body, updated_at_ms: now } as SourceConfig;
        const same = (s: SourceConfig) => s.source_type === record.source_type && s.source_id === record.source_id;
        this.sources = this.sources.some(same) ? this.sources.map((s) => (same(s) ? record : s)) : [...this.sources, record];
        return ok(record);
      }
      case "sources_config_delete": {
        const before = this.sources.length;
        const source_id = params[1] ?? "default";
        this.sources = this.sources.filter((s) => !(s.source_type === id && s.source_id === source_id));
        return ok({ deleted: this.sources.length < before, source_type: id, source_id });
      }
      case "destinations_list":
        return ok(
          [...this.destinations.values()]
            .map((destination) => this.destinationView(destination))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      case "destinations_create": {
        const destinationId = String(body.id ?? "").trim();
        const name = String(body.name ?? "").trim();
        if (!destinationId || !name) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        if (this.destinations.has(destinationId)) return fail(409, "already_exists", tStatic("demo.errDestinationExists"));
        const view = this.resolveSmsView((body.sms ?? {}) as Partial<SmsDestinationConfigInput>);
        if (!view) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const destination: Destination = {
          id: destinationId,
          kind: "hardware_sms",
          name,
          enabled: body.enabled !== false,
          sms: view,
          updated_at_ms: now,
        };
        this.destinations.set(destinationId, destination);
        return ok(this.destinationView(destination), 201);
      }
      case "destinations_update": {
        const existing = this.destinations.get(id);
        if (!existing) return fail(404, "not_found", tStatic("demo.errDestinationNotFound"));
        const name = typeof body.name === "string" ? body.name.trim() : existing.name;
        if (!name) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const smsInput = (body.sms ?? {}) as Partial<SmsDestinationConfigInput>;
        if (existing.sms.has_auth_secret) {
          const providesSecret = typeof smsInput.auth_secret === "string" && smsInput.auth_secret.trim().length > 0;
          if (this.credentialContextChanged(smsInput, existing) && smsInput.clear_auth_secret !== true && !providesSecret) {
            return fail(400, "invalid_input", tStatic("demo.errSecretContextChanged"));
          }
        }
        const view = this.resolveSmsView(smsInput, existing);
        if (!view) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const updated: Destination = {
          ...existing,
          name,
          enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled,
          sms: view,
          updated_at_ms: now,
        };
        this.destinations.set(id, updated);
        return ok(this.destinationView(updated));
      }
      case "destinations_delete": {
        if (pathsReferencingDestination(id, [...this.paths.values()]).length > 0) {
          return fail(409, "conflict", tStatic("demo.errDestinationInUse"));
        }
        return ok({ deleted: this.destinations.delete(id), id });
      }
      case "destinations_test": {
        const destination = this.destinations.get(String(body.destination_id ?? id) || id);
        if (!destination) return fail(404, "not_found", tStatic("demo.errDestinationNotFound"));
        if (!destination.enabled) return fail(400, "invalid_input", tStatic("demo.errDestinationDisabled"));
        const phone = String(body.destination_phone ?? "").trim();
        const message = String(body.message ?? "").trim();
        if (!phone) return fail(400, "invalid_input", tStatic("demo.errEmptyPhone"));
        const redirect = destination.sms.test_redirect_phone.trim() || REDIRECT_PHONE;
        const prefix = destination.sms.test_prefix || "[TEST] ";
        const plan: SmsDispatchPlan = {
          destination_phone: redirect,
          original_phone: phone,
          message: `${prefix}${message}`,
          redirected: redirect !== phone,
        };
        let status: DeliveryStatus;
        let error = "";
        if (destination.sms.mode === "mock") {
          status = "SkippedDryRun";
        } else if (destination.sms.mode === "at_serial") {
          status = "SkippedDryRun";
          error = tStatic("demo.errAtSerialUnavailable");
        } else {
          status = "Sent";
        }
        return ok({ destination_id: destination.id, mode: destination.sms.mode, plan, status, error });
      }
      case "hardware_sms_status":
        return ok({ mode: "mock", gateway_url_configured: false, test_redirect_phone_configured: true, healthy: true });
      case "hardware_sms_send_test":
        return ok({ destination_phone: REDIRECT_PHONE, original_phone: String(body.destination_phone), message: `[TEST] ${String(body.message)}`, redirected: true });
      case "test_incidents_start": {
        const inc = this.ingest(
          { ...(body as unknown as Signal), source_id: "simulator", kind: "Trigger", is_test: true },
          now,
          body.dry_run !== false,
          Number(body.time_scale ?? 10),
        );
        this.runDue(now);
        return ok(inc, 201);
      }
      case "test_incidents_inject_signal": {
        const inc = this.incidents.get(id);
        if (!inc) return fail(404, "not_found", tStatic("demo.errTestIncidentNotFound"));
        if (!inc.is_test) return fail(400, "not_a_test_incident", tStatic("demo.errNotATestIncident"));
        return ok(
          this.ingest({ ...(body as unknown as Signal), source_type: inc.source_type, correlation_key: inc.correlation_key, is_test: true }, now, inc.dry_run, inc.time_scale),
        );
      }
      case "test_incidents_tick": {
        const at = now + Number(body.advance_ms ?? 0);
        const before = this.dispatches.length;
        const steps = this.runDue(at, true);
        return ok({ now_ms: at, steps_executed: steps, dispatches: this.dispatches.slice(before) });
      }
      default:
        return fail(501, "not_in_demo", tStatic("demo.errNotInDemo"));
    }
  }
}

let server: DemoServer | null = null;

export class DemoTransport implements Transport {
  readonly mode = "demo" as const;

  async send(req: ApiRequest) {
    server ??= new DemoServer();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const answer = server.handle(structuredClone(req));
    if (!answer) throw new ApiError(500, "demo_error", tStatic("http.demoError"));
    return structuredClone(answer);
  }

  subscribe(handlers: StreamHandlers) {
    server ??= new DemoServer();
    return server.subscribe(handlers);
  }
}
