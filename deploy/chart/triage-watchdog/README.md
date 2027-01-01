# triage-watchdog Helm chart

Generic Helm chart for the Triage external Dead Man's Switch watchdog.

```sh
helm template watchdog deploy/chart/triage-watchdog
helm template watchdog deploy/chart/triage-watchdog \
  --set ingress.enabled=true \
  --set existingSecret=triage-watchdog-secrets
```

## Secrets

`existingSecret` should reference a Secret in the release namespace containing:

- `WATCHDOG_AUTH_TOKEN` (required for heartbeat authentication)
- optional direct APNs credentials: `WATCHDOG_APNS_KEY_PEM`, `WATCHDOG_APNS_KEY_ID`, `WATCHDOG_APNS_TEAM_ID`, `WATCHDOG_APNS_BUNDLE_ID`, and `WATCHDOG_APNS_DEVICE_TOKENS`
- or optional external push relay settings: `WATCHDOG_APNS_RELAY_URL` (also configurable via `env`), `WATCHDOG_APNS_RELAY_TOKEN`, and `WATCHDOG_APNS_DEVICE_TOKENS`
- optional `WATCHDOG_WEBHOOK_TOKEN`, and `WATCHDOG_WEBHOOK_URL` if not set via `env`

The watchdog sends APNs notifications directly (or to an external push relay when `WATCHDOG_APNS_RELAY_URL` is configured) without a sidecar container. The default Ingress host is the generic placeholder `watchdog.example.com` and exposes only `POST /v1/heartbeat`; `/healthz` and `/metrics` remain cluster-internal. The pod does not automount a ServiceAccount token.

The container runs non-root with a read-only root filesystem and all Linux capabilities dropped. `serviceMonitor.enabled` (default `false`) renders an optional Prometheus Operator `ServiceMonitor` scraping `/metrics`.

## Upgrading from `apnsRelay`

The `apnsRelay` sidecar has been removed. To upgrade existing values files:

1. Remove the `apnsRelay` block from your values (the chart fails to render if `apnsRelay.enabled` is `true` or `apnsRelay.existingSecret`, `apnsRelay.envFrom`, or `apnsRelay.env` is set).
2. Remap `apnsRelay.existingSecret` to top-level `existingSecret` (or append it to `envFrom`) so the watchdog pod reads the Secret directly.
3. For direct APNs delivery, `WATCHDOG_APNS_KEY_PATH`, `WATCHDOG_APNS_KEY_PEM`, `WATCHDOG_APNS_KEY_ID`, `WATCHDOG_APNS_TEAM_ID`, `WATCHDOG_APNS_BUNDLE_ID`, `WATCHDOG_APNS_ENVIRONMENT`, and `WATCHDOG_APNS_BASE_URL` automatically fall back to the corresponding `APNS_*` keys; for an external push relay, set `WATCHDOG_APNS_RELAY_URL` (and optional `WATCHDOG_APNS_RELAY_TOKEN`) alongside `WATCHDOG_APNS_DEVICE_TOKENS`.
