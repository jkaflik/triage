import { describe, expect, it } from "vitest";
import { buildAccountOptions } from "@/pages/contacts";
import { resolveActorProfile, resolveContactProfile } from "./queries";
import type { Contact, Principal, UserProfile } from "./types";

const profile = (over: Partial<UserProfile>): UserProfile => ({
  owner_key: "alice",
  actor: "alice",
  display_name: "Alice Example",
  avatar_data_url: "",
  updated_at_ms: 1_700_000_000_000,
  ...over,
});

const me = (over: Partial<Principal> = {}): Principal => ({
  actor: "demo-operator",
  scopes: ["Admin"],
  auth_method: "demo",
  ...over,
});

describe("profile resolution", () => {
  const profiles = [
    profile({ owner_key: "sub|123", actor: "alice@example.com", display_name: "Alice Example" }),
    profile({ owner_key: "bob", actor: "Bob", display_name: "Bob Builder" }),
    profile({ owner_key: "carol", actor: "carol.smith@example.com", display_name: "Carol Smith" }),
  ];

  it("matches by owner_key, exact actor, and email local-part", () => {
    expect(resolveActorProfile("sub|123", profiles)).toMatchObject({ display_name: "Alice Example" });
    expect(resolveActorProfile("alice@EXAMPLE.com", profiles)).toMatchObject({ display_name: "Alice Example" });
    expect(resolveActorProfile("alice", profiles)).toMatchObject({ display_name: "Alice Example" });
    expect(resolveActorProfile("BOB", profiles)).toMatchObject({ display_name: "Bob Builder" });
    expect(resolveActorProfile("bob@example.com", profiles)).toBeUndefined();
    expect(resolveActorProfile("carol.smith", profiles)).toMatchObject({ display_name: "Carol Smith" });
  });

  it("falls back to the signed-in principal's own profile and prefers the fresh list entry", () => {
    const own = profile({ owner_key: "demo-operator", actor: "demo-operator", display_name: "Demo Operator" });
    expect(resolveActorProfile("demo-operator", [], me({ profile: own }))).toEqual(own);
    expect(resolveActorProfile("operator@example.com", [], me({ email: "operator@example.com", profile: own }))).toEqual(own);
    const fresher = profile({ owner_key: "demo-operator", actor: "demo-operator", display_name: "Fresh Name" });
    expect(resolveActorProfile("demo-operator", [fresher], me({ profile: own }))).toEqual(fresher);
  });

  it("returns undefined for unknown or empty actors", () => {
    expect(resolveActorProfile("nobody", profiles)).toBeUndefined();
    expect(resolveActorProfile("", profiles)).toBeUndefined();
    expect(resolveActorProfile(null, profiles)).toBeUndefined();
  });

  it("prefers exact owner_key over a case-insensitive actor match", () => {
    const list = [
      profile({ owner_key: "alice@example.com", actor: "someone-else", display_name: "Owner Match" }),
      profile({ owner_key: "other-owner", actor: "ALICE@EXAMPLE.COM", display_name: "Actor Match" }),
    ];
    expect(resolveActorProfile("alice@example.com", list)).toMatchObject({ display_name: "Owner Match" });
    expect(resolveActorProfile("ALICE@example.com", list)).toMatchObject({ display_name: "Actor Match" });
  });

  it("never lets a different domain win over an exact actor match", () => {
    const list = [
      profile({ owner_key: "owner-a", actor: "alice@one.example", display_name: "Other Domain" }),
      profile({ owner_key: "owner-b", actor: "alice@two.example", display_name: "Exact Actor" }),
    ];
    expect(resolveActorProfile("alice@two.example", list)).toMatchObject({ display_name: "Exact Actor" });
  });

  it("does not guess when an email local-part is ambiguous", () => {
    const list = [
      profile({ owner_key: "a", actor: "alice@one.example", display_name: "One" }),
      profile({ owner_key: "b", actor: "alice@two.example", display_name: "Two" }),
    ];
    expect(resolveActorProfile("alice", list)).toBeUndefined();
    expect(resolveActorProfile("alice@three.example", list)).toBeUndefined();
    expect(resolveActorProfile("alice@one.example", list)).toMatchObject({ display_name: "One" });
  });

  it("matches a local-part only when actor is unqualified and uniquely matched", () => {
    const list = [
      profile({ owner_key: "c", actor: "carol@one.example", display_name: "Carol" }),
      profile({ owner_key: "b", actor: "bob@two.example", display_name: "Bob" }),
    ];
    expect(resolveActorProfile("carol", list)).toMatchObject({ display_name: "Carol" });
    expect(resolveActorProfile("carol@other.example", list)).toBeUndefined();
    expect(resolveActorProfile("unknown", list)).toBeUndefined();
  });

  it("matches contacts by explicit owner_key before falling back to id, email local-part, or display name", () => {
    const contact = (id: string, name: string, owner_key?: string): Pick<Contact, "id" | "name" | "owner_key"> => ({ id, name, owner_key });
    expect(resolveContactProfile(contact("alice", "Primary on-call"), profiles)).toMatchObject({ display_name: "Alice Example" });
    expect(resolveContactProfile(contact("primary-on-call", "Bob Builder"), profiles)).toMatchObject({ display_name: "Bob Builder" });
    expect(resolveContactProfile(contact("unknown", "carol smith"), profiles)).toMatchObject({ display_name: "Carol Smith" });
    expect(resolveContactProfile(contact("unknown", "Nobody"), profiles)).toBeUndefined();

    // Explicit owner_key links even when contact id/name do not match
    expect(resolveContactProfile(contact("oncall-backup", "Backup Desk", "sub|123"), profiles)).toMatchObject({ display_name: "Alice Example" });
    // Explicit owner_key overrides heuristic id/name match
    expect(resolveContactProfile(contact("alice", "Alice Example", "bob"), profiles)).toMatchObject({ display_name: "Bob Builder" });
    // Unknown explicit owner_key does NOT fall back to heuristic id/name match
    expect(resolveContactProfile(contact("alice", "Alice Example", "sub|other"), profiles)).toBeUndefined();
    // Explicit owner_key requires exact match (no case-insensitive actor fallback)
    expect(resolveContactProfile(contact("oncall-backup", "Backup Desk", "BOB"), profiles)).toBeUndefined();
  });

  it("builds deduplicated, sorted account options and preserves unknown current owner_key", () => {
    const currentMe = {
      profile: profile({ owner_key: "sub|123", actor: "alice@example.com", display_name: "Alice Updated" }),
    };
    const options = buildAccountOptions(profiles, currentMe, "sub|legacy");
    expect(options).toEqual([
      { value: "sub|123", label: "Alice Updated (alice@example.com)" },
      { value: "bob", label: "Bob Builder (Bob)" },
      { value: "carol", label: "Carol Smith (carol.smith@example.com)" },
      { value: "sub|legacy", label: "sub|legacy" },
    ]);
  });
});
