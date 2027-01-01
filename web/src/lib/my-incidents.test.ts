import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { keys, sortOutIncidents, storeIncident, updateIncidentList, type IncidentList } from "./queries";
import type { Incident } from "./types";

const incident = (id: string, updated = 1) => ({ id, status: "New", attributes: {}, updated_at_ms: updated, created_at_ms: 1 }) as unknown as Incident;
const list = (incidents: Incident[], more: Partial<IncidentList> = {}): IncidentList => ({ incidents, capped: { new: false, acked: false, recent: false }, ...more });
const ids = (incidents: Incident[]) => incidents.map((i) => i.id).sort();

describe("updateIncidentList", () => {
  it("notes what may have come after the question whose it is", () => {
    const first = updateIncidentList(undefined, list([incident("old"), { ...incident("new"), created_at_ms: 999_000 }]), 1_000_000, 1_000_500);
    expect(first.seen_at_ms).toEqual({ new: 1_000_500 });
    const second = updateIncidentList(first, list([incident("old"), incident("later")]), 2_000_000, 2_000_500);
    expect(second.seen_at_ms).toEqual({ later: 2_000_500 });
    expect(ids(second.incidents)).toEqual(["later", "old"]);
  });

  it("keeps an incident that arrived live while the list was on its way", () => {
    const before = list([incident("gone"), incident("live")], { seen_at_ms: { gone: 50, live: 150 } });
    const next = updateIncidentList(before, list([]), 100, 200);
    expect(ids(next.incidents)).toEqual(["live"]);
    expect(next.seen_at_ms).toEqual({ live: 150 });
  });
});

describe("sortOutIncidents", () => {
  it("leaves out only what the server was asked about after it appeared", () => {
    const everyone = list([incident("mine", 5), incident("theirs"), incident("fresh")], { seen_at_ms: { fresh: 200 } });
    const before = sortOutIncidents(list([incident("mine"), incident("beyond")], { asked_at_ms: 100 }), everyone);
    expect(ids(before.own)).toEqual(["beyond", "fresh", "mine"]);
    expect(before.own.find((i) => i.id === "mine")?.updated_at_ms).toBe(5);
    expect(ids(before.others)).toEqual(["theirs"]);
    expect(before.unasked).toEqual(["fresh"]);

    const after = sortOutIncidents(list([incident("mine")], { asked_at_ms: 200 }), everyone);
    expect(ids(after.others)).toEqual(["fresh", "theirs"]);
  });

  it("shows everything without an answer", () => {
    expect(ids(sortOutIncidents(undefined, list([incident("a"), incident("b")])).own)).toEqual(["a", "b"]);
  });

  it("keeps an incident that arrives live until the server is asked about it", () => {
    const client = new QueryClient();
    client.setQueryData(keys.incidents, list([incident("theirs")]));
    client.setQueryData(keys.myIncidents, list([], { asked_at_ms: 100 }));
    storeIncident(client, incident("theirs", 2));
    storeIncident(client, incident("fresh"));
    const sorted = sortOutIncidents(client.getQueryData(keys.myIncidents), client.getQueryData(keys.incidents));
    expect(ids(sorted.own)).toEqual(["fresh"]);
    expect(ids(sorted.others)).toEqual(["theirs"]);
    expect(client.getQueryState(keys.myIncidents)?.isInvalidated).toBe(true);
  });
});
