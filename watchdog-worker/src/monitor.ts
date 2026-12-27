import { DurableObject } from "cloudflare:workers";
import {
  APNS_JWT_TTL_MS,
  MAX_TOTAL_APNS_RECIPIENTS,
  buildOutageApnsPayload,
  buildRecoveryApnsPayload,
  canonicalizeDeviceTokens,
  extractApnsCredentials,
  mergeDeviceTokens,
  parseStaticDeviceTokens,
  resolveApnsBaseUrl,
  sendApnsNotifications,
  sendWebhookNotification,
  signApnsJwt,
  type ApnsCredentials,
  type CachedApnsJwt,
} from "./apns";

export const DEFAULT_INSTANCE_ID = "primary";
export const DEFAULT_TIMEOUT_SEC = 120;
export const DEFAULT_REPEAT_INTERVAL_SEC = 900;

export type MonitorState = "PENDING_FIRST_HEARTBEAT" | "HEALTHY" | "ALERTING";
export type StatusLabel = "waiting" | "healthy" | "alerting";

export interface RecordHeartbeatInput {
  instanceId: string;
  sentAtUnix: number;
  activeIncidents: number;
  apnsDeviceTokens: string[];
}

export interface HeartbeatResponse {
  status: "accepted";
  instance_id: string;
  monitor_state: MonitorState;
  last_heartbeat_unix: number;
}

export interface StatusResponse {
  status: StatusLabel;
  monitor_state: MonitorState;
  instance_id: string;
  last_heartbeat_unix: number;
  seconds_since_heartbeat: number | null;
  timeout_sec: number;
}

interface MonitorStateRow {
  [key: string]: SqlStorageValue;
  instance_id: string;
  state: string;
  last_heartbeat_at_ms: number | null;
  alerted_at_ms: number | null;
  last_alert_sent_ms: number | null;
  synced_device_tokens_json: string;
  active_incidents: number;
  token_sync_gen: number;
}

interface TableInfoRow {
  [key: string]: SqlStorageValue;
  name: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

export function getTimeoutSec(env: { WATCHDOG_TIMEOUT_SEC?: string }): number {
  return parsePositiveInt(env.WATCHDOG_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC);
}

export function getRepeatIntervalSec(env: { WATCHDOG_REPEAT_INTERVAL_SEC?: string }): number {
  return parsePositiveInt(env.WATCHDOG_REPEAT_INTERVAL_SEC, DEFAULT_REPEAT_INTERVAL_SEC);
}

export function getConfiguredInstanceId(env: { WATCHDOG_INSTANCE_ID?: string }): string {
  return env.WATCHDOG_INSTANCE_ID?.trim() ?? "";
}

function parseStoredMonitorState(raw: string): MonitorState {
  if (raw === "HEALTHY" || raw === "ALERTING" || raw === "PENDING_FIRST_HEARTBEAT") {
    return raw;
  }
  return "PENDING_FIRST_HEARTBEAT";
}

function parseStoredTokens(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return canonicalizeDeviceTokens(parsed);
  } catch {
    return [];
  }
}

export class WatchdogMonitor extends DurableObject<Env> {
  private cachedApnsJwt: CachedApnsJwt | null = null;
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS monitor_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          instance_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('PENDING_FIRST_HEARTBEAT', 'HEALTHY', 'ALERTING')),
          last_heartbeat_at_ms INTEGER,
          alerted_at_ms INTEGER,
          last_alert_sent_ms INTEGER,
          synced_device_tokens_json TEXT NOT NULL DEFAULT '[]',
          active_incidents INTEGER NOT NULL DEFAULT 0,
          token_sync_gen INTEGER NOT NULL DEFAULT 0
        )
      `);

      const columns = this.ctx.storage.sql
        .exec<TableInfoRow>("PRAGMA table_info(monitor_state)")
        .toArray();
      if (!columns.some((col) => col.name === "token_sync_gen")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE monitor_state ADD COLUMN token_sync_gen INTEGER NOT NULL DEFAULT 0",
        );
      }
    });
  }

  private readStateRow(): MonitorStateRow | null {
    const rows = this.ctx.storage.sql
      .exec<MonitorStateRow>(
        `SELECT instance_id, state, last_heartbeat_at_ms, alerted_at_ms, last_alert_sent_ms,
                synced_device_tokens_json, active_incidents, token_sync_gen
         FROM monitor_state
         WHERE id = 1`,
      )
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private enqueueNotificationDispatch(task: () => Promise<void>): Promise<void> {
    const next = this.dispatchChain.then(task, task);
    this.dispatchChain = next.catch(() => {});
    return next;
  }

  private async getOrCreateApnsJwt(creds: ApnsCredentials, nowMs: number): Promise<string> {
    const cacheKey = `${creds.keyId}:${creds.teamId}:${creds.keyPem}`;
    if (
      this.cachedApnsJwt !== null &&
      this.cachedApnsJwt.cacheKey === cacheKey &&
      nowMs - this.cachedApnsJwt.issuedAtMs < APNS_JWT_TTL_MS
    ) {
      return this.cachedApnsJwt.token;
    }

    const token = await signApnsJwt(creds, nowMs);
    this.cachedApnsJwt = {
      token,
      issuedAtMs: nowMs,
      cacheKey,
    };
    return token;
  }

  private pruneInvalidSyncedTokens(
    invalidTokens: readonly string[],
    expectedTokenSyncGen: number,
  ): void {
    if (invalidTokens.length === 0) {
      return;
    }

    const row = this.readStateRow();
    if (!row) {
      return;
    }

    // Do not prune if a newer heartbeat already replaced synced_device_tokens while APNs was in flight.
    if (row.token_sync_gen !== expectedTokenSyncGen) {
      console.log(
        JSON.stringify({
          event: "apns_prune_skipped_stale_gen",
          expected_gen: expectedTokenSyncGen,
          current_gen: row.token_sync_gen,
        }),
      );
      return;
    }

    const invalidSet = new Set(invalidTokens);
    const currentTokens = parseStoredTokens(row.synced_device_tokens_json);
    const remaining = currentTokens.filter((token) => !invalidSet.has(token));

    if (remaining.length !== currentTokens.length) {
      this.ctx.storage.sql.exec(
        "UPDATE monitor_state SET synced_device_tokens_json = ? WHERE id = 1 AND token_sync_gen = ?",
        JSON.stringify(remaining),
        expectedTokenSyncGen,
      );
      console.log(
        JSON.stringify({
          event: "apns_tokens_pruned",
          pruned_count: currentTokens.length - remaining.length,
          remaining_count: remaining.length,
        }),
      );
    }
  }

  private async dispatchNotifications(options: {
    kind: "outage" | "recovery";
    instanceId: string;
    silentForSec: number;
    nowMs: number;
  }): Promise<void> {
    const { kind, instanceId, silentForSec, nowMs } = options;
    const latestRow = this.readStateRow();
    const syncedTokens = latestRow ? parseStoredTokens(latestRow.synced_device_tokens_json) : [];
    const tokenSyncGen = latestRow?.token_sync_gen ?? 0;
    const tasks: Promise<void>[] = [];

    const creds = extractApnsCredentials(this.env);
    const staticTokens = parseStaticDeviceTokens(this.env.APNS_DEVICE_TOKENS);
    const targetTokens = mergeDeviceTokens(syncedTokens, staticTokens, MAX_TOTAL_APNS_RECIPIENTS);

    if (creds && targetTokens.length > 0) {
      tasks.push(
        (async () => {
          const baseUrl = resolveApnsBaseUrl(this.env);
          const jwt = await this.getOrCreateApnsJwt(creds, nowMs);
          const payload =
            kind === "outage"
              ? buildOutageApnsPayload(instanceId, silentForSec)
              : buildRecoveryApnsPayload(instanceId);

          const result = await sendApnsNotifications({
            baseUrl,
            jwt,
            bundleId: creds.bundleId,
            tokens: targetTokens,
            payload,
          });

          if (result.invalidTokens.length > 0) {
            this.pruneInvalidSyncedTokens(result.invalidTokens, tokenSyncGen);
          }

          console.log(
            JSON.stringify({
              event: "apns_dispatch_complete",
              watchdog_event: kind,
              instance_id: instanceId,
              sent: result.sent,
              failed: result.failed,
              pruned: result.invalidTokens.length,
            }),
          );
        })(),
      );
    }

    const webhookUrl = this.env.WEBHOOK_URL?.trim() ?? "";
    if (webhookUrl.length > 0) {
      tasks.push(
        (async () => {
          const result = await sendWebhookNotification({
            url: webhookUrl,
            kind,
            instanceId,
            silentForSec,
            nowMs,
          });
          console.log(
            JSON.stringify({
              event: "webhook_dispatch_complete",
              watchdog_event: kind,
              instance_id: instanceId,
              ok: result.ok,
              status: result.status,
            }),
          );
        })(),
      );
    }

    if (tasks.length === 0) {
      console.warn(
        JSON.stringify({
          event: "notification_skipped",
          watchdog_event: kind,
          instance_id: instanceId,
          reason: "no_apns_or_webhook_configured",
        }),
      );
      return;
    }

    const settled = await Promise.allSettled(tasks);
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        console.error(
          JSON.stringify({
            event: "notification_dispatch_error",
            watchdog_event: kind,
            instance_id: instanceId,
            message:
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          }),
        );
      }
    }
  }

  async recordHeartbeat(input: RecordHeartbeatInput): Promise<HeartbeatResponse> {
    const nowMs = Date.now();
    const existing = this.readStateRow();
    const previousState = existing
      ? parseStoredMonitorState(existing.state)
      : "PENDING_FIRST_HEARTBEAT";
    const wasAlerting = previousState === "ALERTING";
    const existingTokens = existing ? parseStoredTokens(existing.synced_device_tokens_json) : [];
    const existingGen = existing?.token_sync_gen ?? 0;

    // Guardrail: preserve previously synced device tokens when the heartbeat omits them or sends an empty list.
    const hasNewTokens = input.apnsDeviceTokens.length > 0;
    const nextTokens = hasNewTokens ? input.apnsDeviceTokens : existingTokens;
    const nextGen = hasNewTokens ? existingGen + 1 : existingGen;
    const lastAlertSentMs = existing?.last_alert_sent_ms ?? null;

    this.ctx.storage.sql.exec(
      `INSERT INTO monitor_state (
        id, instance_id, state, last_heartbeat_at_ms, alerted_at_ms, last_alert_sent_ms,
        synced_device_tokens_json, active_incidents, token_sync_gen
      ) VALUES (1, ?, 'HEALTHY', ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        instance_id = excluded.instance_id,
        state = 'HEALTHY',
        last_heartbeat_at_ms = excluded.last_heartbeat_at_ms,
        alerted_at_ms = NULL,
        last_alert_sent_ms = excluded.last_alert_sent_ms,
        synced_device_tokens_json = excluded.synced_device_tokens_json,
        active_incidents = excluded.active_incidents,
        token_sync_gen = excluded.token_sync_gen`,
      input.instanceId,
      nowMs,
      lastAlertSentMs,
      JSON.stringify(nextTokens),
      input.activeIncidents,
      nextGen,
    );

    const timeoutSec = getTimeoutSec(this.env);
    await this.ctx.storage.setAlarm(nowMs + timeoutSec * 1000);

    if (wasAlerting) {
      const silentForSec =
        existing?.last_heartbeat_at_ms != null
          ? Math.max(0, Math.floor((nowMs - existing.last_heartbeat_at_ms) / 1000))
          : 0;
      await this.enqueueNotificationDispatch(() =>
        this.dispatchNotifications({
          kind: "recovery",
          instanceId: input.instanceId,
          silentForSec,
          nowMs,
        }),
      );
    }

    return {
      status: "accepted",
      instance_id: input.instanceId,
      monitor_state: "HEALTHY",
      last_heartbeat_unix: Math.floor(nowMs / 1000),
    };
  }

  async getStatus(defaultInstanceId: string): Promise<StatusResponse> {
    const existing = this.readStateRow();
    const timeoutSec = getTimeoutSec(this.env);

    if (!existing || existing.last_heartbeat_at_ms === null) {
      return {
        status: "waiting",
        monitor_state: "PENDING_FIRST_HEARTBEAT",
        instance_id: existing?.instance_id || defaultInstanceId,
        last_heartbeat_unix: 0,
        seconds_since_heartbeat: null,
        timeout_sec: timeoutSec,
      };
    }

    const state = parseStoredMonitorState(existing.state);
    if (state === "PENDING_FIRST_HEARTBEAT") {
      return {
        status: "waiting",
        monitor_state: "PENDING_FIRST_HEARTBEAT",
        instance_id: existing.instance_id,
        last_heartbeat_unix: 0,
        seconds_since_heartbeat: null,
        timeout_sec: timeoutSec,
      };
    }

    const nowMs = Date.now();
    const secondsSince = Math.max(0, Math.floor((nowMs - existing.last_heartbeat_at_ms) / 1000));

    return {
      status: state === "ALERTING" ? "alerting" : "healthy",
      monitor_state: state,
      instance_id: existing.instance_id,
      last_heartbeat_unix: Math.floor(existing.last_heartbeat_at_ms / 1000),
      seconds_since_heartbeat: secondsSince,
      timeout_sec: timeoutSec,
    };
  }

  async alarm(): Promise<void> {
    const existing = this.readStateRow();
    if (!existing || existing.last_heartbeat_at_ms === null) {
      return;
    }

    const state = parseStoredMonitorState(existing.state);
    if (state === "PENDING_FIRST_HEARTBEAT") {
      return;
    }

    const nowMs = Date.now();
    const timeoutSec = getTimeoutSec(this.env);
    const repeatIntervalSec = getRepeatIntervalSec(this.env);
    const elapsedMs = nowMs - existing.last_heartbeat_at_ms;

    // Guard against spurious early alarms by rescheduling for the remaining timeout window.
    if (elapsedMs < timeoutSec * 1000) {
      await this.ctx.storage.setAlarm(existing.last_heartbeat_at_ms + timeoutSec * 1000);
      return;
    }

    // Idempotency guard for at-least-once Cloudflare Alarms while already ALERTING:
    // if this alarm fired early or was redelivered before repeatIntervalSec elapsed, reschedule without re-alerting.
    if (
      state === "ALERTING" &&
      existing.last_alert_sent_ms !== null &&
      existing.last_alert_sent_ms > 0
    ) {
      const nextRepeatAtMs = existing.last_alert_sent_ms + repeatIntervalSec * 1000;
      if (nowMs < nextRepeatAtMs) {
        await this.ctx.storage.setAlarm(nextRepeatAtMs);
        return;
      }
    }

    const alertedAtMs = existing.alerted_at_ms ?? nowMs;
    this.ctx.storage.sql.exec(
      `UPDATE monitor_state
       SET state = 'ALERTING',
           alerted_at_ms = ?,
           last_alert_sent_ms = ?
       WHERE id = 1`,
      alertedAtMs,
      nowMs,
    );

    // Reschedule next repeating alert BEFORE external dispatch so alerts never halt on transport failure.
    await this.ctx.storage.setAlarm(nowMs + repeatIntervalSec * 1000);

    const silentForSec = Math.floor(elapsedMs / 1000);

    await this.enqueueNotificationDispatch(() =>
      this.dispatchNotifications({
        kind: "outage",
        instanceId: existing.instance_id,
        silentForSec,
        nowMs,
      }),
    );
  }
}
