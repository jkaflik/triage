# triage-watchdog Helm chart

Generic Helm chart for the Triage external Dead Man's Switch watchdog.

```sh
helm template watchdog deploy/chart/triage-watchdog
helm template watchdog deploy/chart/triage-watchdog \
  --set ingress.enabled=true \
  --set existingSecret=triage-watchdog-secrets \
  --set apnsRelay.enabled=true
```

## Secrets

`existingSecret` should reference a Secret in the release namespace containing:

- `WATCHDOG_AUTH_TOKEN` (required for heartbeat authentication)
- optional `WATCHDOG_APNS_DEVICE_TOKENS`, `WATCHDOG_APNS_RELAY_TOKEN`
- optional `WATCHDOG_WEBHOOK_TOKEN`, and `WATCHDOG_WEBHOOK_URL` if not set via `env`

When `apnsRelay.enabled=true`, the chart adds the local `apns-relay` sidecar, sets `WATCHDOG_APNS_RELAY_URL=http://<apnsRelay.addr>`, and passes `apnsRelay.existingSecret` to the sidecar. The default Ingress host is the generic placeholder `watchdog.example.com` and exposes only `POST /v1/heartbeat`; `/healthz` and `/metrics` remain cluster-internal. The pod does not automount a ServiceAccount token.

Both containers run non-root with a read-only root filesystem and all Linux capabilities dropped. `serviceMonitor.enabled` (default `false`) renders an optional Prometheus Operator `ServiceMonitor` scraping `/metrics`.
