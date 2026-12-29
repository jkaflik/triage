/**
 * Extracts the raw query string when `window.location.hash` points to `#/oauth/authorize`.
 * Returns `null` for any other route.
 */
export function extractOAuthAuthorizeQuery(hash: string): string | null {
  const normalized = hash.replace(/^#/, "");
  const qIndex = normalized.indexOf("?");
  const rawPath = (qIndex >= 0 ? normalized.slice(0, qIndex) : normalized).replace(/\/+$/, "");
  if (rawPath !== "/oauth/authorize" && rawPath !== "oauth/authorize") return null;
  return qIndex >= 0 ? normalized.slice(qIndex + 1) : "";
}
