interface PushRelaySecretEnv {
  /** Required secret: PKCS#8 PEM-encoded P-256 (.p8) private key for APNs JWT signing. */
  APNS_KEY_PEM?: string;
  /** Required secret: 10-character Apple APNs Key ID. */
  APNS_KEY_ID?: string;
  /** Required secret: 10-character Apple Developer Team ID. */
  APNS_TEAM_ID?: string;
  /** Required secret: iOS app bundle ID used as apns-topic. */
  APNS_BUNDLE_ID?: string;
  /** Optional secret: Bearer token. Required unless RELAY_PUBLIC_MODE is "true". */
  RELAY_AUTH_TOKEN?: string;
}

declare namespace Cloudflare {
  interface Env extends PushRelaySecretEnv {}
}

interface Env extends PushRelaySecretEnv {}
