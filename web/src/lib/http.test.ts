import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoTransport } from "@/demo/server";
import { ApiClient, ApiError, HttpTransport, type ApiRequest, type Transport } from "./http";
import { loadIncidents } from "./queries";
import { SseParser } from "./sse";
import type { FalseAlarmResult, Incident, IncidentDetail, TickResult } from "./types";

describe("SseParser", () => {
  it("survives any chunking, CRLF, comments and multi-line data", () => {
    const stream = ": hello\r\nevent: incident.created\r\nid: 1\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\nevent: escalation.step\ndata: x\n\n";
    for (const size of [1, 2, 3, 7, stream.length]) {
      const seen: [string, string][] = [];
      const parser = new SseParser((name, data) => seen.push([name, data]));
      for (let i = 0; i < stream.length; i += size) parser.push(stream.slice(i, i + size));
      expect(seen).toEqual([["incident.created", '{"a":\n1}'], ["escalation.step", "x"]]);
    }
  });
});

describe("ApiClient", () => {
  const client = (answers: (() => { status: number; body: unknown })[]) => {
    const requests: ApiRequest[] = [];
    const expired = vi.fn();
    const transport: Transport = {
      mode: "live",
      subscribe: () => () => {},
      send: async (req) => {
        requests.push(req);
        return answers[requests.length - 1]!();
      },
    };
    return { api: new ApiClient(transport, expired), requests, expired };
  };
  const lost = () => {
    throw new ApiError(0, "unreachable", "lost");
  };

  it("retries a lost command with the same idempotency key", async () => {
    const { api, requests } = client([lost, () => ({ status: 200, body: "ok" })]);
    await expect(api.command("POST", "/x")).resolves.toBe("ok");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(requests[1]!.idempotencyKey).toBe(requests[0]!.idempotencyKey);
  });
  it("forwards timeoutMs and skips retrying on unreachable when retryOnUnreachable is false", async () => {
    const { api, requests } = client([lost, () => ({ status: 200, body: "ok" })]);
    await expect(
      api.command("POST", "/ai/prompt", { prompt: "hi" }, { timeoutMs: 135_000, retryOnUnreachable: false }),
    ).rejects.toMatchObject({ status: 0, code: "unreachable" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.timeoutMs).toBe(135_000);
    expect(requests[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("forwards timeoutMs on single-shot probes without an idempotency key", async () => {
    const { api, requests } = client([() => ({ status: 200, body: { ok: true } })]);
    await api.probe("/api/incidents/ai/correlate", {}, { timeoutMs: 135_000 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.timeoutMs).toBe(135_000);
    expect(requests[0]!.idempotencyKey).toBeUndefined();
  });
  it("passes req.timeoutMs to AbortSignal.timeout in HttpTransport", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const fetched = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetched);
    try {
      const transport = new HttpTransport("", async () => null);
      await transport.send({ method: "POST", path: "/ai/prompt", body: {}, timeoutMs: 135_000 });
      expect(timeoutSpy).toHaveBeenCalledWith(135_000);
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("does not retry an answer, and reports an expired session", async () => {
    const { api, requests, expired } = client([() => ({ status: 401, body: { error: "unauthenticated", message: "no" } })]);
    await expect(api.command("POST", "/x")).rejects.toMatchObject({ status: 401, message: "no" });
    expect(requests).toHaveLength(1);
    expect(expired).toHaveBeenCalledOnce();
  });
  it("runs discovery probes single-shot without an idempotency key", async () => {
    const { api, requests } = client([lost, () => ({ status: 200, body: "ok" })]);
    await expect(api.probe("/api/sources/frigate/discover", {})).rejects.toMatchObject({ code: "unreachable" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", path: "/api/sources/frigate/discover", body: {} });
    expect(requests[0]!.idempotencyKey).toBeUndefined();
  });

  it("queries incident PromQL and probes Prometheus without idempotency keys", async () => {
    const { api, requests } = client([
      () => ({ status: 200, body: { ok: true } }),
      () => ({ status: 200, body: { ok: true, version: "2.55.1" } }),
    ]);
    await api.getIncidentPromql("inc/1", "6h");
    await api.testPrometheus("http://prometheus.example.com:9090");
    expect(requests).toEqual([
      { method: "GET", path: "/sources/alertmanager/incidents/inc%2F1/promql?range=6h" },
      {
        method: "POST",
        path: "/api/sources/alertmanager/prometheus/test",
        body: { prometheus_url: "http://prometheus.example.com:9090" },
      },
    ]);
    expect(requests[1]!.idempotencyKey).toBeUndefined();
  });

  it("returns canonical Prometheus policy failures from a 400 probe answer", async () => {
    const { api } = client([
      () => ({
        status: 400,
        body: {
          ok: false,
          prometheus_url: "",
          version: "",
          error: "Prometheus host is not allowed by TRIAGE_PROMETHEUS_ALLOWED_HOSTS",
        },
      }),
    ]);
    await expect(api.testPrometheus("http://192.0.2.10:9090")).resolves.toEqual({
      ok: false,
      prometheus_url: "",
      version: "",
      error: "Prometheus host is not allowed by TRIAGE_PROMETHEUS_ALLOWED_HOSTS",
    });
  });
});

describe("raw media transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends bearer credentials in headers, never in the URL, with no-store and accept", async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response("jpeg", { status: 200 }));
    vi.stubGlobal("fetch", fetched);
    const transport = new HttpTransport("https://triage.example.com", async () => "secret-token");
    const abort = new AbortController();
    const response = await transport.fetchRaw("/sources/frigate/events/evt-1/snapshot.jpg", {
      accept: "image/*",
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(fetched).toHaveBeenCalledTimes(1);
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe("https://triage.example.com/sources/frigate/events/evt-1/snapshot.jpg");
    expect(url).not.toContain("secret-token");
    expect(init).toMatchObject({ cache: "no-store", redirect: "error", signal: abort.signal });
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer secret-token",
      Accept: "image/*",
    });
  });

  it("refuses redirects on raw media fetches", async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response("jpeg", { status: 200 }));
    vi.stubGlobal("fetch", fetched);
    const transport = new HttpTransport("https://triage.example.com", async () => "secret-token");
    await transport.fetchRaw("/sources/frigate/cameras/front_gate/stream");
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  });

  it("ends the session on a 401 raw response and reports missing transports", async () => {
    const denied = vi.fn();
    const rawClient = new ApiClient(
      {
        mode: "live",
        send: async () => ({ status: 200, body: null }),
        fetchRaw: async () => new Response("", { status: 401 }),
        subscribe: () => () => {},
      },
      denied,
    );
    const response = await rawClient.fetchRaw("/sources/frigate/cameras/front-entrance/snapshot.jpg");
    expect(response.status).toBe(401);
    expect(denied).toHaveBeenCalledWith(401);

    const unsupported = new ApiClient(
      { mode: "live", send: async () => ({ status: 200, body: null }), subscribe: () => () => {} },
      denied,
    );
    await expect(unsupported.fetchRaw("/sources/frigate/cameras/front-entrance/stream")).rejects.toMatchObject({
      status: 0,
    });
  });
});

describe("event stream", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const open = (status: number) => {
    vi.useFakeTimers();
    const fetched = vi.fn(async () => new Response("{}", { status }));
    vi.stubGlobal("fetch", fetched);
    const onDenied = vi.fn();
    const stop = new ApiClient(new HttpTransport("", async () => "t"), onDenied).subscribe({ onEvent: () => {}, onState: () => {} });
    return { fetched, onDenied, stop };
  };
  it.each([401, 403])("stops on %i and ends the session once", async (status) => {
    const { fetched, onDenied } = open(status);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetched).toHaveBeenCalledOnce();
    expect(onDenied.mock.calls).toEqual([[status]]);
  });
  it("keeps retrying other failures", async () => {
    const { fetched, onDenied, stop } = open(502);
    await vi.advanceTimersByTimeAsync(60_000);
    stop();
    expect(fetched.mock.calls.length).toBeGreaterThan(3);
    expect(onDenied).not.toHaveBeenCalled();
  });
  it("retries send, fetchRaw, and event stream once after refreshing a 401-rejected token", async () => {
    let token = "expired-tok";
    const refresh = vi.fn(async (rejected: string) => {
      expect(rejected).toBe("expired-tok");
      token = "fresh-tok";
      return token;
    });
    const seenAuth: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      seenAuth.push(auth);
      if (auth === "Bearer expired-tok") return new Response("{\"error\":\"unauthenticated\"}", { status: 401 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const transport = new HttpTransport("https://triage.example.com", async () => token, refresh);
    const res = await transport.send({ method: "GET", path: "/api/incidents" });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(["Bearer expired-tok", "Bearer fresh-tok"]);

    // Reset for fetchRaw 401 retry
    token = "expired-tok";
    seenAuth.length = 0;
    const rawRes = await transport.fetchRaw("/sources/frigate/events/e1/snapshot.jpg");
    expect(rawRes.status).toBe(200);
    expect(seenAuth).toEqual(["Bearer expired-tok", "Bearer fresh-tok"]);

    // Reset for SSE 401 retry: first 401 refreshes and reconnects live without calling onDenied
    token = "expired-tok";
    seenAuth.length = 0;
    const onDenied = vi.fn();
    const states: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      seenAuth.push(auth);
      if (auth === "Bearer expired-tok") return new Response("{}", { status: 401 });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const stop = new ApiClient(transport, onDenied).subscribe({
      onEvent: () => {},
      onState: (s) => states.push(s),
    });
    await vi.waitFor(() => expect(states).toContain("live"));
    stop();
    expect(onDenied).not.toHaveBeenCalled();
    expect(seenAuth).toEqual(["Bearer expired-tok", "Bearer fresh-tok"]);
  });

  it("recovers SSE after a transient refresh failure without calling onDenied", async () => {
    vi.useFakeTimers();
    let token = "expired-tok";
    let refreshAttempt = 0;
    const refresh = vi.fn(async () => {
      refreshAttempt++;
      if (refreshAttempt === 1) throw new ApiError(0, "unreachable", "offline");
      token = "fresh-tok";
      return token;
    });
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      if (auth === "Bearer expired-tok") return new Response("{}", { status: 401 });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const onDenied = vi.fn();
    const states: string[] = [];
    const transport = new HttpTransport("https://triage.example.com", async () => token, refresh);
    const stop = new ApiClient(transport, onDenied).subscribe({
      onEvent: () => {},
      onState: (s) => states.push(s),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    stop();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onDenied).not.toHaveBeenCalled();
    expect(states).toContain("live");
  });
});

describe("loadIncidents", () => {
  const load = (counts: Record<string, number>) =>
    loadIncidents({
      query: async (path: string) => {
        const status = /status=(\w+)/.exec(path)?.[1] ?? "recent";
        return Array.from({ length: counts[status] ?? 0 }, (_, i) => ({ id: `${status}_${i}`, created_at_ms: i, updated_at_ms: i }));
      },
    } as unknown as ApiClient);
  it("reports which requests came back full", async () => {
    expect(await load({ new: 100, acked: 99, recent: 100 })).toMatchObject({ capped: { new: true, acked: false, recent: true } });
    expect((await load({ new: 2, acked: 1, recent: 5 })).capped).toEqual({ new: false, acked: false, recent: false });
  });
});

describe("demo server", () => {
  const api = new ApiClient(new DemoTransport(), () => {});
  const start = () => api.command<Incident>("POST", "/api/test-incidents/start", { source_type: "simulator", correlation_key: `t-${Math.random()}`, severity: "Critical", title: "Drill", dry_run: true, time_scale: 1 });
  const detail = (id: string) => api.query<IncidentDetail>(`/api/incidents/${id}`);

  it("starts with incidents in every state", async () => {
    const statuses = new Set((await api.query<Incident[]>("/api/incidents?include_test=true")).map((i) => i.status));
    expect([...statuses].sort()).toEqual(["Acked", "AutoSuppressed", "FalseAlarm", "New", "Resolved"]);
  });
  it("stops paging on acknowledgement", async () => {
    const inc = await start();
    await api.command("POST", `/api/incidents/${inc.id}/ack`, {});
    const tick = await api.command<TickResult>("POST", "/api/test-incidents/tick", { advance_ms: 3_600_000 });
    expect(tick.steps_executed).toBe(0);
    expect((await detail(inc.id)).escalation_run).toMatchObject({ status: "Acked", next_step_due_at_ms: null });
  });
  it("sends false alarm notices exactly once, and never fast-forwards real incidents", async () => {
    const real = (await api.query<Incident[]>("/api/incidents?status=new")).filter((i) => !i.is_test);
    const before = await Promise.all(real.map((i) => detail(i.id)));
    const inc = await start();
    for (const s of [61, 181]) await api.command("POST", "/api/test-incidents/tick", { advance_ms: s * 1000 });
    const first = await api.command<FalseAlarmResult>("POST", `/api/incidents/${inc.id}/false-alarm`, {});
    const second = await api.command<FalseAlarmResult>("POST", `/api/incidents/${inc.id}/false-alarm`, {});
    expect([first.cancels_dispatched, second.cancels_dispatched]).toEqual([2, 0]);
    expect((await detail(inc.id)).delivery_attempts.filter((a) => a.is_cancel).every((a) => a.rendered_text.startsWith("[TEST] "))).toBe(true);
    const after = await Promise.all(real.map((i) => detail(i.id)));
    expect(after.map((d) => d.delivery_attempts.length)).toEqual(before.map((d) => d.delivery_attempts.length));
  });
  it("returns an Incident (not IncidentDetail) from incidents_escalate_now and executes the next step", async () => {
    const inc = await start();
    const beforeAttempts = (await detail(inc.id)).delivery_attempts.length;
    const escalated = await api.command<Incident>("POST", `/api/incidents/${inc.id}/escalate`, { note: "Escalate now" });
    expect(escalated.id).toBe(inc.id);
    expect(escalated.status).toBe("New");
    expect("incident" in escalated).toBe(false);
    expect((await detail(inc.id)).delivery_attempts.length).toBeGreaterThan(beforeAttempts);
  });
});
