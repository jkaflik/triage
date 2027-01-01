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
- Network reachability from the Triage server to the router's web service.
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
- RouterOS `write` is router-wide: it permits configuration changes beyond SMS (for example firewall, routing, and interfaces), but not user management (`policy`). Treat the Triage credentials as sensitive and restrict the account to the Triage server IP via both `address` and `/ip/service` / firewall rules.
- RouterOS requires `api` alongside `rest-api` for REST API sessions; omitting it can fail requests with `std failure: not allowed (9)`.
- The user's `address` and the service `address` both restrict access to the Triage server IP.

### Permission matrix

Triage's Web Console **Destinations → Add gateway → MikroTik RouterOS** shows the required policies, the copyable commands above, and the scope note for inbox polling; the same rules apply to the API:

| Capability | RouterOS policy | RouterOS endpoint called | Triage scope / route |
| --- | --- | --- | --- |
| Discover version, LTE interfaces, ports and `/tool/sms` state | `read` | `GET /rest/system/resource`, `GET /rest/interface/lte`, `GET /rest/port`, `GET /rest/tool/sms` | `config:write` — `POST /api/destinations/mikrotik/probe` |
| Send SMS and request delivery reports | `write`, `test` | `POST /rest/tool/sms/send` | Runtime delivery; `simulator:write` for `POST /api/destinations/<id>/test` |
| Poll the inbox for delivery reports and 2-way replies | `read` | `GET /rest/tool/sms/inbox` | `config:write` + `incidents:write` when saving a destination with `poll_inbox: true` |
| Delete only the processed inbox entries | `write` | `DELETE /rest/tool/sms/inbox/<id>` | Runtime inbox poller |
| Configure `/tool/sms` through optional provisioning | `write` | `POST /rest/tool/sms/set` | `config:write` — `POST /api/destinations/mikrotik/provision` (done with the admin account) |
| Create or update the least-privilege group/user through optional provisioning | `write`, `policy` (admin account) | `GET /rest/user/group`, `GET /rest/user`, `POST /rest/user/group/add`, `POST /rest/user/add`, `POST /rest/user/set` | `config:write` — `POST /api/destinations/mikrotik/provision` |

- `api` and `rest-api` are required for **every** REST call; the Triage user group therefore includes both.
- `sensitive` is not required (no secrets are read from RouterOS), and the Triage user does not need `ssh`, `winbox`, `web`, `ftp`, `policy`, `reboot`, or `full`.
- Optional provisioning needs `write` **and** `policy` on the temporary admin account because RouterOS requires `policy` to manage users and groups. The dedicated Triage account never receives `policy`.
- Optional provisioning is the only flow that needs an administrative login, and only transiently (see [section 6](#6-optional-automatic-provisioning)).

> **Security:** REST API authentication uses HTTP Basic credentials on every request. Prefer `www-ssl` with a certificate trusted by the Triage server container; `triage-server` connects directly to `https://` RouterOS REST endpoints over TLS 1.3 (AWS-LC) and verifies the server certificate against the container's trust store (RouterOS 7.13+ TLS 1.3 is required for HTTPS). Use plain `www` only on an isolated management network — otherwise credentials cross the network in clear text.

## 2. Enabling SMS Receive and Delivery Reports in RouterOS v7

Configure the SMS tool on the router:

```routeros
/tool/sms/set port=lte1 receive-enabled=yes polling=yes allowed-number=""
```

- `port=lte1` must be the modem port (from `/port/print`); it must match `modem_port` in Triage.
- `receive-enabled=yes` allows RouterOS to receive incoming SMS (delivery reports and replies) into `/tool/sms/inbox`.
- `polling=yes` asks RouterOS to poll the modem for new messages (available since RouterOS v7.16; some modems/firmware need it to receive messages reliably).
- `allowed-number=""` leaves RouterOS SMS script execution disabled (no authorized sender numbers); Triage authorizes 2-way replies against registered contacts itself.
- On older RouterOS 7.x releases that expose `auto-erase`, keep `auto-erase=no` so RouterOS does not delete the oldest received messages before Triage polls and deletes processed ones. Newer RouterOS 7.x releases (e.g. 7.17+ / 7.25.x) removed `auto-erase` (and instead expose `remove-sent-sms-after-send` for sent messages). Because SIM/modem storage is finite, leave `poll_inbox: true` enabled in Triage (or clean `/tool/sms/inbox` manually) so new incoming SMS are not refused once storage fills.

Delivery reports:

- When `request_delivery_report` is `true`, Triage sends `status-report-request: yes` to `/rest/tool/sms/send`; when `false`, it sends `no`.
- Triage reads delivery reports from the router inbox, so `poll_inbox: true` is required for `Delivered` / `Failed` confirmations.
- Some carriers charge extra for delivery reports, and not every carrier, modem firmware, or radio mode returns GSM 03.40 SMS-STATUS-REPORT PDUs. Verify with a test SMS before relying on delivery confirmations.
- To check what the router receives, inspect `/tool/sms/inbox print` on the router.

## 3. Configuring the Destination in Triage

Create the destination with `POST /api/destinations` (scope `config:write`; add `incidents:write` when enabling `poll_inbox`; the Web Console **Destinations** page exposes the same fields, including **Test connection & discover** and the optional router provisioning panel). Mutating API operations require an `Idempotency-Key` header:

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

## 5. Discovering Router Capabilities (Probe)

`POST /api/destinations/mikrotik/probe` (scope `config:write`) checks a RouterOS gateway without saving anything in Triage. The Web Console uses it through **Test connection & discover** and turns the returned LTE ports into clickable chips for `modem_port`.

```sh
curl -sS -X POST "https://triage.example.com/api/destinations/mikrotik/probe" \
  -H "Authorization: Bearer $TRIAGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "gateway_url": "https://192.0.2.1",
    "auth_username": "triage-sms",
    "auth_secret": "<strong-password>",
    "modem_port": "lte1"
  }'
```

Request fields:

- `gateway_url` — RouterOS base URL (`http://` or `https://`, no query string or fragment).
- `auth_username`, `auth_secret` — credentials to test. When editing an existing destination, omit `auth_secret` and send `"use_saved_secret": true` together with `"destination_id": "routeros-lte"`; Triage reuses the saved secret **only** when the normalized gateway URL and username match that destination. A different URL or username is rejected with `400` instead of sending the saved password elsewhere.
- `modem_port` — optional draft port used to detect mismatches with `/tool/sms`.

The probe is a read-only helper, not a Triage command: it does not require an `Idempotency-Key` header, is not replayed, and does not change Triage state. A successful HTTP `200` response contains:

```json
{
  "ok": true,
  "routeros_version": "7.16.2 (stable)",
  "lte_ports": ["lte1"],
  "port_names": ["ether1", "lte1", "usb1"],
  "suggested_port": "lte1",
  "sms_port": "lte1",
  "sms_receive_enabled": true,
  "sms_polling_enabled": true,
  "sms_auto_erase": false,
  "sms_status": "running",
  "sms_allowed_number": "",
  "warnings": [],
  "error": ""
}
```

- Router failures (unreachable host, TLS/certificate error, `401`, `500`, an HTML page returned with HTTP `200`, or a `/rest/system/resource` response without a RouterOS version) return HTTP `200` with `"ok": false` and a sanitized `error` (for example `SMS gateway HTTP 401`); credentials are never included in the response.
- Invalid JSON, malformed URLs, missing credentials, or a saved-secret mismatch return `400` with `{"error":"invalid_input","message":"..."}`.
- `warnings` may contain: `no_lte_interface`, `tool_sms_unavailable`, `sms_receive_disabled`, `sms_polling_disabled`, `sms_auto_erase_enabled`, `port_not_found`, and `sms_port_mismatch`.
- The probe calls `GET /rest/system/resource`, `/rest/interface/lte`, `/rest/port`, and `/rest/tool/sms`, so the dedicated user needs the `read` policy (plus `api` and `rest-api`).

## 6. Optional Automatic Provisioning

`POST /api/destinations/mikrotik/provision` (scope `config:write`) optionally creates the dedicated least-privilege group and user, configures `/tool/sms`, and verifies the new credentials. It is available in the Web Console under **Provision router automatically** inside the MikroTik RouterOS settings. Nothing is persisted in Triage: the new username and password are returned for the destination form (and the generated password is shown once).

```sh
curl -sS -X POST "https://triage.example.com/api/destinations/mikrotik/provision" \
  -H "Authorization: Bearer $TRIAGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "gateway_url": "https://192.0.2.1",
    "admin_username": "admin",
    "admin_password": "<admin-password>",
    "username": "triage-sms",
    "password": "",
    "group_name": "triage-sms",
    "allowed_address": "192.0.2.10/32",
    "modem_port": "lte1",
    "configure_sms": true,
    "enable_receive": true,
    "enable_polling": true,
    "auto_erase": false,
    "overwrite": false
  }'
```

Fields and behavior:

- `admin_username`, `admin_password` — temporary administrative credentials used only for the RouterOS requests in this provisioning run (HTTP Basic auth is sent on each request) and never stored in Triage, written to the audit log, or returned in the response. The admin account needs `write` and `policy` permissions to manage users and groups. The Web Console calls this helper directly instead of through the global query cache and clears the admin password field after each attempt.
- `username`, `group_name` — 1–64 characters of letters, digits, `.`, `_`, `-`, starting and ending with a letter or digit. The username must differ from `admin_username`; the group cannot be a built-in `read`, `write`, or `full` group. The created group receives exactly `read,write,test,api,rest-api`.
- `password` — optional. Blank generates a random 32-character hex password (`password_generated: true`); an explicit password must be 8–128 characters without control characters. Leading and trailing whitespace is trimmed so it matches the saved destination secret.
- `allowed_address` — optional RouterOS user `address` restriction: a comma-separated list of valid IPv4/IPv6 addresses or CIDR prefixes (no spaces or empty entries), validated before any router change so the account can only authenticate from the Triage server.
- `configure_sms` — when `true`, sets `/tool/sms` with `port=<modem_port>`, `receive-enabled`, `polling`, `allowed-number=""`, and (when present in the router's `/rest/tool/sms` response) `auto-erase`. The `polling` parameter is sent only when RouterOS 7.16 or newer is positively identified from `/rest/system/resource`; older or unrecognized versions omit it and get the `polling_unsupported_routeros` warning. The `auto-erase` parameter is omitted on newer RouterOS 7.x releases (e.g. 7.17+ / 7.25.x) where RouterOS removed `auto-erase` in favor of `remove-sent-sms-after-send` for sent messages.
- `overwrite` — when `false` (default), provisioning stops with `group_exists` or `user_exists` before changing an existing group/user. When `true`, an existing group is accepted **only** if its policies are exactly `read,write,test,api,rest-api`; a group with extra or missing policies is rejected with `group_policy_mismatch` before modifying the user. A matching group is kept unchanged (warning `group_existing_unchanged`) and an existing user is updated with the new password, group, and address restriction.
- RouterOS list and `/tool/sms` responses are parsed strictly: malformed JSON or unexpected object shapes fail with `group_lookup_failed`, `user_lookup_failed`, or `verification_failed` instead of being treated as empty lists or success.
- The route is a one-shot router helper, not a Triage command: it does not require an `Idempotency-Key` header and does not write to Triage state. Group and user lookups plus overwrite conflicts are validated before any write, but RouterOS does not provide a multi-command transaction; a failure during the write phase may leave the group or user already created, so retry with `overwrite: true` to reconcile. The Web Console uses a 180-second timeout and does not auto-retry; if a request times out, check `/user` and `/tool/sms` on the router before retrying.

Successful response (`200`):

```json
{
  "ok": true,
  "username": "triage-sms",
  "group_name": "triage-sms",
  "password": "<generated-or-empty>",
  "password_generated": true,
  "routeros_version": "7.16.2 (stable)",
  "group_created": true,
  "user_created": true,
  "user_updated": false,
  "sms_configured": true,
  "sms_polling_supported": true,
  "warnings": [],
  "error_code": "",
  "error": ""
}
```

- `password` is populated only when Triage generated it, and only after the user was created or updated — so a failed attempt before that point does not expose a password. The response never echoes `admin_password`.
- Router-side failures return HTTP `200` with `"ok": false`, a machine-readable `error_code` (`router_unreachable`, `group_lookup_failed`, `group_exists`, `group_policy_mismatch`, `group_create_failed`, `user_lookup_failed`, `user_exists`, `user_update_failed`, `user_create_failed`, `sms_config_failed`, `verification_failed`), and `error` details. Invalid input returns `400` `invalid_input`.
- Verification calls `GET /rest/tool/sms` with the new user's credentials and requires a recognizable RouterOS SMS state response. After success, paste the new username/password into the destination (the Web Console does this automatically unless the gateway URL changed while provisioning was pending) and save the gateway.

> **Security:** Provisioning requires an administrative RouterOS account (`write` and `policy`). Prefer HTTPS (`www-ssl`) and run it only from a trusted management network; the Web Console clears the admin password field after each attempt and does not keep these calls in the global mutation cache. Keep the admin account out of the Triage destination configuration — the destination should use the dedicated `triage-sms` account only.

## Troubleshooting

- **`401 Unauthorized`** — Wrong username/password, the group lacks `rest-api`, or the request source IP does not match the user's `address`.
- **`500` with `std failure: not allowed (9)`** — The user group has `rest-api` but lacks `api`; recreate or update the group with `policy=read,write,test,api,rest-api`.
- **`500` with `not enough permissions (9)`** — The group lacks `write` (sending SMS / deleting inbox entries) or `test` (running tools).
- **Connection refused / reset or `403`** — `www` or `www-ssl` is disabled, or `/ip/service` `address` / `available-from` does not include the Triage server IP.
- **TLS or certificate error** — `www-ssl` has no certificate, the router runs an older version without TLS 1.3 (RouterOS 7.13+ is required for direct HTTPS), the certificate is not trusted by the `triage-server` container's trust store, or its subject/SAN does not match the host or IP in `gateway_url`.
- **No delivery confirmations** — `poll_inbox` is off, `/tool/sms` `receive-enabled` or `polling` is off, or the carrier/modem does not return GSM 03.40 status reports.
- **Probe reports `SMS gateway HTTP 401`** — Wrong probe credentials, the account lacks `read`/`api`/`rest-api`, or the saved secret belongs to a different URL/username (submit the password explicitly or re-enter it).
- **Provisioning returns `group_exists` / `user_exists`** — Run it again with `overwrite: true` to keep the existing group and update the user, or choose new names.
- **Provisioning returns `group_policy_mismatch`** — The existing group has extra or missing policies. Choose another group name or set its policy to exactly `read,write,test,api,rest-api`.
- **Provisioning warns `polling_unsupported_routeros`** — The router runs RouterOS older than 7.16 or its version could not be recognized; upgrade RouterOS or omit `polling` (the other `/tool/sms` settings are still applied).
- **Provisioning returns `group_lookup_failed` / `user_lookup_failed` / `verification_failed` with an unexpected response** — The URL is not a RouterOS v7 REST endpoint, a proxy returned HTML, or the admin account lacks permissions; verify the URL and credentials.
