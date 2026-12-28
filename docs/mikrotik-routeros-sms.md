# MikroTik RouterOS v7 SMS Gateway

Triage can use a MikroTik RouterOS v7 router with an LTE/GSM modem as a local Hardware SMS gateway. The `mikrotik_routeros` destination mode calls the RouterOS v7 REST API with HTTP Basic authentication (`POST /rest/tool/sms/send`) so SMS stays on your own network.

## Overview

- **Outbound SMS** — Triage normalizes message text to GSM-7 (diacritics are transliterated and each SMS is limited to 160 septets) and sends it through the router's modem port via `POST /rest/tool/sms/send`.
- **Hard drill guardrail** — Every test-incident and destination-test SMS is redirected to the destination's `test_redirect_phone` and prefixed with `[TEST] ` (configurable via `test_prefix`) before it reaches the router. If no redirect phone is configured, dispatch is refused. Real contacts are never paged during drills.
- **Delivery confirmations (optional)** — With `request_delivery_report: true`, Triage requests a GSM 03.40 SMS-STATUS-REPORT from the carrier. With `poll_inbox: true`, Triage polls `GET /rest/tool/sms/inbox` and updates delivery attempts to `Delivered` or `Failed`.
- **Two-way SMS replies (optional)** — The same inbox polling recognizes reply commands from registered contacts (`ACK`, `FALSE`, `RESOLVE`, optionally followed by an incident ID) and applies acknowledge, false-alarm, or resolve to the incident.
- **Inbox cleanup** — Triage deletes only the delivery reports and recognized reply commands it has processed (`DELETE /rest/tool/sms/inbox/<id>`). Unrelated carrier or billing SMS are left untouched.

## 1. RouterOS v7 Prerequisites and Least-Privilege User

Requirements:

- RouterOS v7 with an LTE/GSM modem configured and visible as an interface (for example `lte1`; check `/port/print` and `/interface/lte/print`).
- Network reachability from the Triage server (or its local `apns-relay` sidecar for HTTPS) to the router's web service.
- Administrative access to configure RouterOS (SSH, WinBox, or WebFig).

Enable the web service used by the REST API and restrict it to the Triage server (`192.0.2.10` in these examples):

```routeros
# Preferred: HTTPS via www-ssl with a trusted certificate valid for the
# hostname or IP used in Triage's gateway_url.
/ip/service/set www-ssl address=192.0.2.10/32 certificate="<certificate-name>" disabled=no
/ip/service/set www disabled=yes

# Plain HTTP is only appropriate on an isolated management VLAN/firewall rule:
# /ip/service/set www address=192.0.2.10/32 disabled=no
```

On newer RouterOS v7 releases, `address` is an alias of `available-from`; either name restricts the service to the Triage server. Also keep firewall rules so only the Triage server or management network can reach TCP 443/80.

Create a dedicated user group and user with minimal policies:

```routeros
/user/group/add name=triage-sms policy=read,write,test,api,rest-api
/user/add name=triage-sms group=triage-sms password="<strong-password>" address=192.0.2.10/32
```

- The group has only `read`, `write`, `test`, `api`, and `rest-api`; it does not include `full`, `ftp`, `ssh`, `winbox`, `sensitive`, or `reboot`.
- RouterOS requires `api` alongside `rest-api` for REST API sessions; omitting it can fail requests with `std failure: not allowed (9)`.
- The user's `address` and the service `address` both restrict access to the Triage server IP.

> **Security:** REST API authentication uses HTTP Basic credentials on every request. Prefer `www-ssl` with a certificate trusted by the Triage/`apns-relay` host; Triage routes `https://` SMS gateway calls through the local `apns-relay` sidecar (`TRIAGE_APNS_RELAY_URL`), which verifies the certificate. Use plain `www` only on an isolated management network — otherwise credentials cross the network in clear text.

## 2. Enabling SMS Receive and Delivery Reports in RouterOS v7

Configure the SMS tool on the router:

```routeros
/tool/sms/set port=lte1 receive-enabled=yes polling=yes allowed-number="" auto-erase=no
```

- `port=lte1` must be the modem port (from `/port/print`); it must match `modem_port` in Triage.
- `receive-enabled=yes` allows RouterOS to receive incoming SMS (delivery reports and replies) into `/tool/sms/inbox`.
- `polling=yes` asks RouterOS to poll the modem for new messages (available since RouterOS v7.16; some modems/firmware need it to receive messages reliably).
- `allowed-number=""` leaves RouterOS SMS script execution disabled (no authorized sender numbers); Triage authorizes 2-way replies against registered contacts itself.
- `auto-erase=no` keeps messages until Triage polls and deletes the processed ones. Because SIM/modem storage is finite, leave `poll_inbox: true` enabled in Triage (or clean `/tool/sms/inbox` manually) so new incoming SMS are not refused once storage fills.

Delivery reports:

- When `request_delivery_report` is `true`, Triage sends `status-report-request: yes` to `/rest/tool/sms/send`; when `false`, it sends `no`.
- Triage reads delivery reports from the router inbox, so `poll_inbox: true` is required for `Delivered` / `Failed` confirmations.
- Some carriers charge extra for delivery reports, and not every carrier, modem firmware, or radio mode returns GSM 03.40 SMS-STATUS-REPORT PDUs. Verify with a test SMS before relying on delivery confirmations.
- To check what the router receives, inspect `/tool/sms/inbox print` on the router.

## 3. Configuring the Destination in Triage

Create the destination with `POST /api/destinations` (scope `config:write`; add `incidents:write` when enabling `poll_inbox`; the Web Console **Destinations** page exposes the same fields). Mutating API operations require an `Idempotency-Key` header:

```sh
curl -sS -X POST "https://triage.example.com/api/destinations" \
  -H "Authorization: Bearer $TRIAGE_TOKEN" \
  -H "Idempotency-Key: create-mikrotik-1" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "routeros-lte",
    "kind": "hardware_sms",
    "name": "RouterOS LTE SMS",
    "enabled": true,
    "sms": {
      "mode": "mikrotik_routeros",
      "gateway_url": "https://192.0.2.1",
      "auth_username": "triage-sms",
      "auth_secret": "<strong-password>",
      "modem_port": "lte1",
      "request_delivery_report": true,
      "poll_inbox": true,
      "poll_interval_sec": 15,
      "test_redirect_phone": "+15550100001"
    }
  }'
```

Fields:

| Field | Description |
| --- | --- |
| `mode` | `mikrotik_routeros`. |
| `gateway_url` | Base URL of the RouterOS web service, for example `https://192.0.2.1` (`www-ssl`) or `http://192.0.2.1` (`www`). Do not include `/rest`, query strings (`?`), or fragments (`#`); Triage appends `/rest/tool/sms/send` and, when polling, `/rest/tool/sms/inbox`. |
| `auth_username`, `auth_secret` | Credentials of the dedicated RouterOS user (HTTP Basic auth). `auth_secret` is required for `mikrotik_routeros` and cannot be cleared empty. Secrets are redacted on read; on updates, leave `auth_secret` empty to keep the stored secret, or submit a new `auth_secret` to rotate the credentials. |
| `modem_port` | RouterOS modem port matching `/tool/sms` `port`, usually `lte1` (allowed characters: letters, digits, `.`, `_`, `-`). |
| `request_delivery_report` | Sets `status-report-request: yes` / `no` on outbound `/rest/tool/sms/send` calls. |
| `poll_inbox` | Enables RouterOS inbox polling for delivery reports and 2-way replies. Enabling it requires the `incidents:write` scope in addition to `config:write`, because inbox polling can execute 2-way responder commands. |
| `poll_interval_sec` | Inbox polling interval in seconds, 5–300 (default `15`). |
| `test_redirect_phone` | E.164 number that receives all drill and destination-test SMS, prefixed with `[TEST] ` by default. If blank, the server-level `TRIAGE_TEST_REDIRECT_PHONE` fallback applies; if neither is set, guarded dispatch is refused. |

When `poll_inbox` is enabled, Triage calls `GET /rest/tool/sms/inbox` every `poll_interval_sec` seconds and deletes only entries it has processed via `DELETE /rest/tool/sms/inbox/<id>` — matched delivery reports and recognized 2-way reply commands (`ACK`, `FALSE`, `RESOLVE`). Unrelated carrier/billing SMS and unrecognized messages stay in the router inbox.

Two-way replies are accepted only from active internal responder contacts (`sms_enabled: true`, `is_external: false`) whose phone number matches the sender. Commands are case-insensitive and may include an incident ID after the command (for example `ACK <incident-id>`); without an ID, Triage applies the action to the latest open incident.

## 4. Testing

Send a guardrail-protected test through `POST /api/destinations/<id>/test` (scope `simulator:write`; destination must be enabled). Like other mutating API operations, it requires an `Idempotency-Key` header:

```sh
curl -sS -X POST "https://triage.example.com/api/destinations/routeros-lte/test" \
  -H "Authorization: Bearer $TRIAGE_TOKEN" \
  -H "Idempotency-Key: test-mikrotik-1" \
  -H "Content-Type: application/json" \
  -d '{"destination_phone":"+15550100001","message":"RouterOS SMS self-test"}'
```

You can also use **Test** on the Web Console **Destinations** page.

- Destination tests always run with the test guardrail active: the SMS is sent to `test_redirect_phone` (`+15550100001`) with the `[TEST] ` prefix instead of `destination_phone`; the response's `plan` shows the redirect (`redirected: true`).
- If both `test_redirect_phone` and the server fallback are empty, the request fails with `412` (`missing_test_redirect_phone`).
- Confirm the test message arrives on the test phone. If delivery reports are enabled, check `/tool/sms/inbox` on the router after the send to verify the carrier returns a status report; incident SMS confirmations then appear on the incident timeline as `Delivered` or `Failed`.

## Troubleshooting

- **`401 Unauthorized`** — Wrong username/password, the group lacks `rest-api`, or the request source IP does not match the user's `address`.
- **`500` with `std failure: not allowed (9)`** — The user group has `rest-api` but lacks `api`; recreate or update the group with `policy=read,write,test,api,rest-api`.
- **`500` with `not enough permissions (9)`** — The group lacks `write` (sending SMS / deleting inbox entries) or `test` (running tools).
- **Connection refused / reset or `403`** — `www` or `www-ssl` is disabled, or `/ip/service` `address` / `available-from` does not include the Triage server IP.
- **TLS or certificate error** — `www-ssl` has no certificate, the certificate is not trusted by the `apns-relay` host, or its subject/SAN does not match the host or IP in `gateway_url`.
- **No delivery confirmations** — `poll_inbox` is off, `/tool/sms` `receive-enabled` or `polling` is off, or the carrier/modem does not return GSM 03.40 status reports.
