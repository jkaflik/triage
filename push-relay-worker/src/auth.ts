const textEncoder = new TextEncoder();

export type RelayAuthMode = "bearer" | "public" | "unconfigured";

/**
 * Extracts a Bearer token from the Authorization header.
 * Returns null if the header is missing, malformed, or contains an empty token.
 */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }

  const trimmed = header.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) {
    return null;
  }

  const token = match[1];
  return token.length > 0 ? token : null;
}

/**
 * Constant-time string comparison using SHA-256 digests + crypto.subtle.timingSafeEqual.
 * Hashing both inputs to fixed 32-byte digests avoids leaking token length via timing
 * and satisfies timingSafeEqual's equal-byte-length requirement.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);

  return crypto.subtle.timingSafeEqual(digestA, digestB);
}

/**
 * Verifies an Authorization: Bearer token against an expected secret in constant time.
 * Always fails closed when the expected secret is unset or blank.
 */
export async function verifyBearerToken(
  request: Request,
  expectedToken: string | undefined,
): Promise<boolean> {
  const expected = expectedToken?.trim() ?? "";
  if (expected.length === 0) {
    return false;
  }

  const provided = extractBearerToken(request);
  if (provided === null) {
    return false;
  }

  return timingSafeEqualStrings(provided, expected);
}

/**
 * Resolves the relay authentication mode.
 *
 * Precedence and fail-closed rules:
 * 1. A configured non-empty RELAY_AUTH_TOKEN always selects constant-time Bearer auth.
 * 2. An explicitly defined but blank RELAY_AUTH_TOKEN fails closed ("unconfigured"),
 *    even when RELAY_PUBLIC_MODE is "true".
 * 3. RELAY_PUBLIC_MODE === "true" enables public unauthenticated relay mode.
 * 4. Otherwise the relay is unconfigured and rejects send requests with 503.
 */
export function resolveAuthMode(env: {
  RELAY_AUTH_TOKEN?: string;
  RELAY_PUBLIC_MODE?: string;
}): RelayAuthMode {
  if (env.RELAY_AUTH_TOKEN !== undefined) {
    return env.RELAY_AUTH_TOKEN.trim().length > 0 ? "bearer" : "unconfigured";
  }

  if (env.RELAY_PUBLIC_MODE?.trim() === "true") {
    return "public";
  }

  return "unconfigured";
}
