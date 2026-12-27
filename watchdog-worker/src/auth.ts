const textEncoder = new TextEncoder();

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
 * Checks whether two optional secrets are both non-empty (after trimming) and equal,
 * using constant-time SHA-256 comparison.
 */
export async function areSecretsIdentical(
  secretA: string | undefined,
  secretB: string | undefined,
): Promise<boolean> {
  const a = secretA?.trim() ?? "";
  const b = secretB?.trim() ?? "";
  if (a.length === 0 || b.length === 0) {
    return false;
  }

  return timingSafeEqualStrings(a, b);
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
