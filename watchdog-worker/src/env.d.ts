interface WatchdogSecretEnv {
  /** Required secret: Bearer token authenticating POST /v1/heartbeat. */
  WATCHDOG_AUTH_TOKEN?: string;
  /** Optional secret: Bearer token protecting GET /v1/status. */
  WATCHDOG_STATUS_TOKEN?: string;
  /** Optional secret: PKCS#8 PEM-encoded P-256 (.p8) private key for APNs JWT signing. */
  APNS_KEY_PEM?: string;
  /** Optional secret: 10-character Apple APNs Key ID. */
  APNS_KEY_ID?: string;
  /** Optional secret: 10-character Apple Developer Team ID. */
  APNS_TEAM_ID?: string;
  /** Optional secret: iOS app bundle ID used as apns-topic. */
  APNS_BUNDLE_ID?: string;
  /** Optional secret: comma/whitespace-separated fallback hex APNs device tokens. */
  APNS_DEVICE_TOKENS?: string;
  /** Optional secret: HTTPS generic webhook URL for outage/recovery notifications. */
  WEBHOOK_URL?: string;
}

declare namespace Cloudflare {
  interface Env extends WatchdogSecretEnv {}
}

interface Env extends WatchdogSecretEnv {}
