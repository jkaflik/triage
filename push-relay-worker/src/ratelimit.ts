import { DurableObject } from "cloudflare:workers";

export const DEFAULT_RATE_LIMIT_MAX_PER_MIN = 30;
export const DEFAULT_RATE_LIMIT_IP_MAX_PER_MIN = 120;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_IDLE_CLEANUP_MS = 120_000;

const BUCKET_KEY_RE = /^(?:ip:)?[0-9a-f]{64}$/;
const textEncoder = new TextEncoder();

export interface RateLimitRequest {
  /**
   * Bucket identifier: a SHA-256 hex digest of the canonical device token, or
   * "ip:" + the SHA-256 hex digest of the client IP. Never a raw token or IP.
   */
  bucketKey: string;
  /** Maximum allowed sends for this bucket within one 60-second window. */
  maxPerMinute: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface RateLimitRow {
  [key: string]: SqlStorageValue;
  bucket_key: string;
  window_start_ms: number;
  count: number;
  last_activity_ms: number;
}

interface RateLimitSummaryRow {
  [key: string]: SqlStorageValue;
  last_activity_ms: number | null;
  window_start_ms: number | null;
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * SQLite-backed fixed-window rate limiter used for hashed per-device-token
 * buckets and (in public mode) hashed per-client-IP aggregate buckets.
 *
 * Raw device tokens and raw client IPs are never stored in DO names, RPC
 * payloads, or SQLite; only hashed bucket keys and a small fixed-window
 * counter exist. Every update schedules an alarm two minutes after the last
 * activity so inactive / bogus-token Durable Objects self-clean their SQLite
 * state and never accumulate unbounded storage. No alert, message, or
 * notification content is ever persisted.
 */
export class DeviceRateLimiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private hasSchema(): boolean {
    const rows = this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rate_limit_buckets'",
      )
      .toArray();
    return rows.length > 0;
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        bucket_key TEXT PRIMARY KEY,
        window_start_ms INTEGER NOT NULL,
        count INTEGER NOT NULL,
        last_activity_ms INTEGER NOT NULL
      )
    `);
  }

  async checkAndConsume(request: RateLimitRequest): Promise<RateLimitResult> {
    const bucketKey = request.bucketKey;
    if (!BUCKET_KEY_RE.test(bucketKey)) {
      throw new Error(
        "bucketKey must be a lowercase 64-character SHA-256 hex digest, optionally prefixed with ip:",
      );
    }

    const maxPerMinute =
      Number.isSafeInteger(request.maxPerMinute) && request.maxPerMinute >= 1
        ? request.maxPerMinute
        : DEFAULT_RATE_LIMIT_MAX_PER_MIN;

    const nowMs = Date.now();
    this.ensureSchema();

    const result = this.ctx.storage.transactionSync((): RateLimitResult => {
      const rows = this.ctx.storage.sql
        .exec<RateLimitRow>(
          `SELECT bucket_key, window_start_ms, count, last_activity_ms
           FROM rate_limit_buckets
           WHERE bucket_key = ?`,
          bucketKey,
        )
        .toArray();
      const row = rows[0];

      if (
        !row ||
        nowMs < row.window_start_ms ||
        nowMs - row.window_start_ms >= RATE_LIMIT_WINDOW_MS
      ) {
        this.ctx.storage.sql.exec(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, count, last_activity_ms)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             window_start_ms = excluded.window_start_ms,
             count = 1,
             last_activity_ms = excluded.last_activity_ms`,
          bucketKey,
          nowMs,
          nowMs,
        );
        return { allowed: true, retryAfterSeconds: 0 };
      }

      if (row.count >= maxPerMinute) {
        this.ctx.storage.sql.exec(
          "UPDATE rate_limit_buckets SET last_activity_ms = ? WHERE bucket_key = ?",
          nowMs,
          bucketKey,
        );
        const remainingMs = row.window_start_ms + RATE_LIMIT_WINDOW_MS - nowMs;
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        };
      }

      this.ctx.storage.sql.exec(
        "UPDATE rate_limit_buckets SET count = count + 1, last_activity_ms = ? WHERE bucket_key = ?",
        nowMs,
        bucketKey,
      );
      return { allowed: true, retryAfterSeconds: 0 };
    });

    // Self-cleaning guardrail: expire this DO's SQLite state two minutes after
    // its last activity (including denied attempts).
    await this.ctx.storage.setAlarm(Date.now() + RATE_LIMIT_IDLE_CLEANUP_MS);
    return result;
  }

  async alarm(): Promise<void> {
    if (this.hasSchema()) {
      const nowMs = Date.now();
      const rows = this.ctx.storage.sql
        .exec<RateLimitSummaryRow>(
          `SELECT MAX(last_activity_ms) AS last_activity_ms,
                  MAX(window_start_ms) AS window_start_ms
           FROM rate_limit_buckets`,
        )
        .toArray();
      const row = rows[0];
      const lastActivityMs = row?.last_activity_ms ?? null;
      const windowStartMs = row?.window_start_ms ?? null;

      if (lastActivityMs !== null && windowStartMs !== null) {
        const idleExpired = nowMs - lastActivityMs >= RATE_LIMIT_IDLE_CLEANUP_MS;
        const windowExpired = nowMs - windowStartMs >= RATE_LIMIT_WINDOW_MS;
        if (!idleExpired || !windowExpired) {
          const nextCleanupMs = Math.max(
            lastActivityMs + RATE_LIMIT_IDLE_CLEANUP_MS,
            windowStartMs + RATE_LIMIT_WINDOW_MS,
          );
          await this.ctx.storage.setAlarm(nextCleanupMs);
          return;
        }
      }
    }

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
