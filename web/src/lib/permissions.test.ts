import { describe, expect, it } from "vitest";
import { getRole, hasScope, isAdmin, scopeName } from "./permissions";
import type { Principal } from "./types";

const principal = (over: Partial<Principal> = {}): Principal => ({
  actor: "user@example.com",
  scopes: ["IncidentsRead", "IncidentsWrite"],
  auth_method: "oidc",
  ...over,
});

describe("permissions", () => {
  it("normalizes PascalCase and colon scopes consistently", () => {
    expect(scopeName("IncidentsWrite")).toBe("incidents:write");
    expect(scopeName("incidents:write")).toBe("incidents:write");
    expect(scopeName("Admin")).toBe("admin");
    expect(scopeName("ConfigRead")).toBe("config:read");
  });

  it("resolves admin role from explicit role or Admin/admin scope", () => {
    expect(getRole(principal({ role: "admin", scopes: [] }))).toBe("admin");
    expect(getRole(principal({ role: undefined, scopes: ["Admin"] }))).toBe("admin");
    expect(getRole(principal({ role: undefined, scopes: ["admin"] }))).toBe("admin");
    expect(isAdmin(principal({ role: "admin", scopes: [] }))).toBe(true);
    expect(isAdmin(principal({ scopes: ["Admin"] }))).toBe(true);
  });

  it("resolves responder role when not admin", () => {
    expect(getRole(principal({ role: "responder" }))).toBe("responder");
    expect(getRole(principal({ role: undefined, scopes: ["IncidentsRead", "IncidentsWrite"] }))).toBe("responder");
    expect(isAdmin(principal({ role: "responder" }))).toBe(false);
    expect(isAdmin(principal({ scopes: ["incidents:read"] }))).toBe(false);
  });

  it("checks scopes for admins, wildcards, and responders", () => {
    const admin = principal({ role: "admin", scopes: [] });
    expect(hasScope(admin, "config:write")).toBe(true);
    expect(hasScope(admin, "simulator:write")).toBe(true);

    const wildcard = principal({ scopes: ["*"] });
    expect(hasScope(wildcard, "config:write")).toBe(true);

    const responder = principal({ role: "responder", scopes: ["IncidentsRead", "IncidentsWrite"] });
    expect(hasScope(responder, "incidents:read")).toBe(true);
    expect(hasScope(responder, "incidents:write")).toBe(true);
    expect(hasScope(responder, "IncidentsWrite")).toBe(true);
    expect(hasScope(responder, "config:read")).toBe(false);
    expect(hasScope(responder, "config:write")).toBe(false);
    expect(hasScope(responder, "simulator:write")).toBe(false);
  });
});
