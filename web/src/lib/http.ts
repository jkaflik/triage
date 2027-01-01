import { tStatic } from "./i18n";
import { SseParser } from "./sse";
import type { PrometheusTestResult, PromqlIncidentResponse, PromqlRange } from "./types";

export type ConnectionState = "live" | "reconnecting" | "demo";

export interface ApiRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
  idempotencyKey?: string;
  /** Optional request timeout in milliseconds; defaults to 15 seconds. */
  timeoutMs?: number;
}

export interface StreamHandlers {
  onEvent: (name: string, data: string) => void;
  onState: (state: ConnectionState) => void;
  /** The server refused the stream with 401 or 403. It is not retried. */
  onDenied: (status: number) => void;
}

export interface RawRequestInit {
  accept?: string;
  signal?: AbortSignal;
}

/** Anything that can answer API requests: the real server over HTTP, or the in-browser demo. */
export interface Transport {
  mode: "live" | "demo";
  send: (req: ApiRequest) => Promise<{ status: number; body: unknown }>;
  fetchRaw?: (path: string, init?: RawRequestInit) => Promise<Response>;
  subscribe: (handlers: StreamHandlers) => () => void;
}

export class ApiError extends Error {
  constructor(
    /** HTTP status, or 0 when no answer arrived. */
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** `crypto.randomUUID` only exists on HTTPS and localhost; self-hosted consoles are often plain HTTP. */
export function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let clockOffsetMs = 0;
/** Current time on the server's clock, so countdowns stay right when the browser's clock is off. */
export const serverNow = () => Date.now() + clockOffsetMs;

function readServerClock(res: Response) {
  const date = Date.parse(res.headers.get("Date") ?? "");
  if (Number.isNaN(date)) return;
  // The header has one-second resolution, so ignore differences it cannot measure.
  const offset = date + 500 - Date.now();
  clockOffsetMs = Math.abs(offset) > 2000 ? offset : 0;
}

/**
 * Send cookies on same-origin calls and for a known browser session.
 * Cross-origin bearer deployments may use `Access-Control-Allow-Origin: *`, which forbids credentials.
 */
export function requestCredentials(baseUrl: string): RequestCredentials {
  if (typeof window === "undefined") return "same-origin";
  try {
    const api = new URL(baseUrl || "/", window.location.origin);
    if (api.origin === window.location.origin) return "include";
  } catch {
    return "same-origin";
  }
  return localStorage.getItem("triage.webSession") ? "include" : "same-origin";
}

export class HttpTransport implements Transport {
  readonly mode = "live" as const;

  constructor(
    private readonly baseUrl: string,
    private readonly getToken: () => Promise<string | null>,
    private readonly refreshRejectedToken?: (rejectedToken: string) => Promise<string | null>,
  ) {}

  private async authContext(): Promise<{ headers: Record<string, string>; token: string | null }> {
    const token = await this.getToken();
    return {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      token,
    };
  }

  private async sendOnce(req: ApiRequest, headers: Record<string, string>) {
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.baseUrl + req.path, {
        method: req.method,
        headers,
        credentials: requestCredentials(this.baseUrl),
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(req.timeoutMs ?? 15_000),
      });
      text = await res.text();
    } catch {
      throw new ApiError(0, "unreachable", tStatic("http.unreachable"));
    }
    readServerClock(res);
    return { res, text };
  }

  async send(req: ApiRequest) {
    const { headers, token } = await this.authContext();
    headers.Accept = "application/json";
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
    if (req.idempotencyKey) headers["Idempotency-Key"] = req.idempotencyKey;
    let { res, text } = await this.sendOnce(req, headers);
    if (res.status === 401 && token && this.refreshRejectedToken) {
      const nextToken = await this.refreshRejectedToken(token);
      if (nextToken && nextToken !== token) {
        const retryHeaders = { ...headers, Authorization: `Bearer ${nextToken}` };
        ({ res, text } = await this.sendOnce(req, retryHeaders));
      }
    }
    try {
      return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
    } catch {
      // A proxy error page, a login page or a static host's fallback: not the Triage API.
      throw new ApiError(res.ok ? 0 : res.status, "not_triage", tStatic("http.notTriage"));
    }
  }

  /**
   * Fetches a proxied media asset directly. The bearer token always travels in the Authorization
   * header, never in the URL, and no browser cache is shared between camera views.
   */
  async fetchRaw(path: string, init?: RawRequestInit): Promise<Response> {
    const { headers, token } = await this.authContext();
    if (init?.accept) headers.Accept = init.accept;
    const res = await fetch(this.baseUrl + path, {
      headers,
      credentials: requestCredentials(this.baseUrl),
      cache: "no-store",
      redirect: "error",
      signal: init?.signal,
    });
    if (res.status === 401 && token && this.refreshRejectedToken && !init?.signal?.aborted) {
      const nextToken = await this.refreshRejectedToken(token);
      if (nextToken && nextToken !== token) {
        return fetch(this.baseUrl + path, {
          headers: { ...headers, Authorization: `Bearer ${nextToken}` },
          credentials: requestCredentials(this.baseUrl),
          cache: "no-store",
          redirect: "error",
          signal: init?.signal,
        });
      }
    }
    return res;
  }

  /** Reads `/events` with fetch because `EventSource` cannot send an Authorization header. */
  subscribe({ onEvent, onState, onDenied }: StreamHandlers) {
    const abort = new AbortController();
    void (async () => {
      let failures = 0;
      let retriedAuth = false;
      while (!abort.signal.aborted) {
        try {
          const { headers, token } = await this.authContext();
          const res = await fetch(`${this.baseUrl}/events`, {
            headers: { ...headers, Accept: "text/event-stream" },
            credentials: requestCredentials(this.baseUrl),
            cache: "no-store",
            signal: abort.signal,
          });
          if (res.status === 401 && token && this.refreshRejectedToken && !retriedAuth) {
            const nextToken = await this.refreshRejectedToken(token);
            if (nextToken && nextToken !== token) {
              retriedAuth = true;
              continue;
            }
          }
          if (res.status === 401 || res.status === 403) {
            // Retrying cannot help until someone signs in again.
            if (!abort.signal.aborted) {
              abort.abort();
              onState("reconnecting");
              onDenied(res.status);
            }
            return;
          }
          const isStream = res.headers.get("Content-Type")?.includes("text/event-stream");
          if (!res.ok || !res.body || !isStream) throw new Error("no stream");
          failures = 0;
          retriedAuth = false;
          onState("live");
          const parser = new SseParser(onEvent);
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            parser.push(value);
          }
        } catch {
          // Fall through to the retry below.
        }
        if (abort.signal.aborted) return;
        onState("reconnecting");
        const wait = Math.min(15_000, 1000 * 2 ** failures++) * (0.75 + Math.random() / 2);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    })();
    return () => abort.abort();
  }
}

export class ApiClient {
  constructor(
    readonly transport: Transport,
    /** The session is no longer accepted: any 401, or a 401 or 403 from the event stream. */
    private readonly onDenied: (status: number) => void,
  ) {}

  subscribe(handlers: Omit<StreamHandlers, "onDenied">): () => void {
    return this.transport.subscribe({ ...handlers, onDenied: this.onDenied });
  }

  /** Fetches a local media proxy path with credentials attached in headers. */
  async fetchRaw(path: string, init?: RawRequestInit): Promise<Response> {
    if (!this.transport.fetchRaw) throw new ApiError(0, "unreachable", tStatic("http.unreachable"));
    const res = await this.transport.fetchRaw(path, init);
    if (res.status === 401) this.onDenied(401);
    return res;
  }

  async query<T>(path: string): Promise<T> {
    return this.unwrap<T>(await this.transport.send({ method: "GET", path }));
  }

  /** Runs a read-only operation that takes its input as a POST body. */
  async read<T>(operationId: string, body: unknown): Promise<T> {
    return this.unwrap<T>(await this.transport.send({ method: "POST", path: `/api/ops/${operationId}`, body }));
  }

  /** Runs a one-shot helper call with no idempotency key and no automatic retry. */
  async probe<T>(path: string, body: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    const request: ApiRequest = { method: "POST", path, body };
    if (opts?.timeoutMs !== undefined) request.timeoutMs = opts.timeoutMs;
    return this.unwrap<T>(await this.transport.send(request));
  }

  /** Scoped Alertmanager incident PromQL query for the requested time range. */
  getIncidentPromql(id: string, range: PromqlRange): Promise<PromqlIncidentResponse> {
    return this.query<PromqlIncidentResponse>(
      `/sources/alertmanager/incidents/${encodeURIComponent(id)}/promql?range=${encodeURIComponent(range)}`,
    );
  }

  /** Probes a candidate Prometheus base URL without saving it. */
  async testPrometheus(prometheusUrl: string): Promise<PrometheusTestResult> {
    const answer = await this.transport.send({
      method: "POST",
      path: "/api/sources/alertmanager/prometheus/test",
      body: { prometheus_url: prometheusUrl },
    });
    // Policy rejections answer 400 with the canonical probe result instead of an ApiError body.
    if (answer.status === 400 && answer.body && typeof answer.body === "object") {
      const candidate = answer.body as Partial<PrometheusTestResult>;
      if (candidate.ok === false && typeof candidate.error === "string") {
        return {
          ok: false,
          prometheus_url: typeof candidate.prometheus_url === "string" ? candidate.prometheus_url : "",
          version: typeof candidate.version === "string" ? candidate.version : "",
          error: candidate.error,
        };
      }
    }
    return this.unwrap<PrometheusTestResult>(answer);
  }

  /**
   * Runs one user action under one idempotency key. If the answer is lost the same key is retried,
   * so the server can replay its result instead of acting twice (unless `retryOnUnreachable` is false).
   */
  async command<T>(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; retryOnUnreachable?: boolean },
  ): Promise<T> {
    const request: ApiRequest = { method, path, body: body ?? {}, idempotencyKey: uuid() };
    if (method === "DELETE") delete request.body;
    if (opts?.timeoutMs !== undefined) request.timeoutMs = opts.timeoutMs;
    const retryOnUnreachable = opts?.retryOnUnreachable !== false;
    for (let attempt = 0; ; attempt++) {
      try {
        return this.unwrap<T>(await this.transport.send(request));
      } catch (error) {
        const lost = error instanceof ApiError && error.code === "unreachable";
        if (!lost || !retryOnUnreachable || attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
  }

  private unwrap<T>({ status, body }: { status: number; body: unknown }): T {
    if (status >= 200 && status < 300) return body as T;
    const { error, message, error_description } = (body ?? {}) as {
      error?: string;
      message?: string;
      error_description?: string;
    };
    if (status === 401) this.onDenied(status);
    throw new ApiError(
      status,
      error ?? "error",
      message ?? error_description ?? tStatic("http.statusError", { status: String(status) }),
    );
  }
}
