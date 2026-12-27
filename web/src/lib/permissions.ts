import type { Principal, PrincipalRole } from "./types";

export type Scope =
  | "incidents:read"
  | "incidents:write"
  | "devices:write"
  | "config:read"
  | "config:write"
  | "simulator:write";

/** The API encodes scopes as enum names (`IncidentsWrite`); tokens are configured as `incidents:write`. */
export const scopeName = (raw: string) => raw.replace(/([a-z])([A-Z])/g, "$1:$2").toLowerCase();

/** Resolves the principal's role: explicit server `role` or fallback to `Admin`/`admin` scope. */
export function getRole(me: Pick<Principal, "role" | "scopes">): PrincipalRole {
  if (me.role === "admin" || me.scopes.some((s) => s === "Admin" || s === "admin")) {
    return "admin";
  }
  return "responder";
}

export function isAdmin(me: Pick<Principal, "role" | "scopes">): boolean {
  return getRole(me) === "admin";
}

export function hasScope(me: Pick<Principal, "role" | "scopes">, scope: string): boolean {
  if (isAdmin(me)) return true;
  const target = scopeName(scope);
  const held = me.scopes.map(scopeName);
  return held.includes("admin") || held.includes("*") || held.includes(target);
}
