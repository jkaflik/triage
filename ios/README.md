# Triage for iOS

Native SwiftUI client for responders: get paged, see what happened, and acknowledge from the Lock Screen.
Requires iOS 17 or later. No third-party dependencies.

## Layout

| Path | Contents |
| --- | --- |
| `Sources/TriageKit` | Models, API client, sign-in (OIDC with PKCE), event stream, notification contract, camera client. No UI. |
| `Sources/TriageUI` | Theme, screens, session state, Live Activity views. |
| `App` | App entry point, `AppDelegate`, widget extension, entitlements, build settings. |
| `project.yml` | [XcodeGen](https://github.com/yonaskolb/XcodeGen) project definition. |

`TriageKit` and `TriageUI` also build on macOS, so their tests run without a simulator.

## Build and test

```sh
swift test                 # package tests, on macOS

cp App/Config/Local.example.xcconfig App/Config/Local.xcconfig   # team and bundle ID
xcodegen generate
open Triage.xcodeproj
```

`Local.xcconfig` and the generated project are git-ignored. Never commit a Team ID.

The package avoids `#Preview` and uses `ViewState` in place of `@State`, because the macro plugins behind them
are missing from the Command Line Tools and `swift test` would fail without a full Xcode.

## Signing in

Enter the server address, for example `https://triage.example.com`. The app reads `/api/auth/config` and
offers single sign-on (OIDC) first when it is enabled. An API token always works.

- **HTTPS only**, for the server and the identity provider, on local networks too. There is no App Transport
  Security exception. For development and tests, `allowInsecureLoopbackHTTP: true` on `TriageSession` or
  `ServerConfiguration` permits plain HTTP to `127.0.0.1`, `::1`, and `localhost`. The app never sets it.
- **OIDC** uses Authorization Code with PKCE and a nonce. When the server asks for the `openid` scope, the
  provider must return an ID token signed with RS256 or ES256 and publish a `jwks_uri`. The app checks the
  signature, issuer, audience, times, and nonce, and allows two minutes of clock difference. The issuer
  configured on the server must match the provider's exactly, including any trailing slash. Register
  **`triage://auth/callback`** as a redirect URI with the provider.
- **Code exchange** follows `token_exchange_mode`. With `direct` (the default) the app talks to the provider's
  token endpoint and then exchanges the verified ID token for a durable server-backed native Bearer session
  (`tsb_...`) via `POST /api/auth/session`. With `server` it uses `POST /api/auth/oidc/exchange` with
  `session_mode: "token"`, for providers that need a client secret. The app always verifies the ID token locally
  (signature, issuer, audience, expiry, and nonce) in both modes before adopting a session.
- **Durable native sessions (`tsb_...`)** keep responders signed in for up to 90 days of inactivity and 365 days
  maximum (configurable on the server), with sliding expiry refreshed on `/api/auth/me` (including after lock-screen
  actions). When connecting to an older server that does not issue Bearer sessions, the app falls back to OIDC
  tokens (carrying the ID token, or access token if there is no ID token) and automatically upgrades existing OIDC
  sign-ins to a durable session on foreground resume once the server supports it. Within 14 days of the absolute
  limit, Settings displays a quiet reminder to sign in again.
- **Credentials** are kept in the Keychain and bound to one sign-in on one server. A client created for another
  server or an earlier sign-in gets no token. Signing out, cancelling a pending switch, or switching accounts
  revokes the previous durable session via `POST /api/auth/session/logout` on a best-effort basis. Cross-origin
  redirects are refused, and requests for cameras and for the server's code exchange follow no redirects at all.

Signing out removes this phone from the server first. If the server can't be reached, "Sign Out Anyway" goes
ahead without it. Either way the app forgets the contact and device ID, removes delivered notifications, and
unregisters from Apple's push service.

Signing in with another account or server also removes the old registration first. If that fails, the app stays
with the old account and asks before switching. A registration left behind by either route is shown in Settings
and in the incident list. Once the phone is registered on the same server again, the app asks the server to
remove it. The warning goes away when the server confirms that, or when the new registration carries the same APNs
token, because the server keeps a token on one device only. Otherwise, remove the phone on the server and tap
"It's Been Removed".

## Notifications

The app registers its APNs token with `POST /api/devices` for the contact chosen in Settings. **Until a contact
is chosen, the phone is not paged.** The choices are the `eligible_contacts` from `/api/auth/me`. An empty list
means that there are none. Only if an older server leaves the field out does the app read the server's contact
list, provided the account may. Contacts that are unknown or don't have `push_enabled: true` cannot be chosen.
The app calls itself ready only after the server has confirmed the contact and returned the registration with the
same device and contact ID. Debug builds register as `development`, Release builds as `production`.

| Category | Actions |
| --- | --- |
| `TRIAGE_INCIDENT` | Acknowledge, False alarm |
| `TRIAGE_INCIDENT_ALERTMANAGER` | Acknowledge, False alarm, Silence 2h |
| `TRIAGE_INCIDENT_CRITICAL` | Acknowledge, False alarm |

Acknowledge works on a locked phone. The other two require the phone to be unlocked. Silencing is refused unless
the category, `source_type`, or the incident itself says that it came from Alertmanager.

An action gets 15 seconds, two of which are reserved for reporting a failure. If it fails, the app posts a
notification with fixed wording that says whether the incident is unchanged or the result is unknown.

```json
{
  "aps": {
    "alert": { "title": "Person detected", "body": "Open Triage to respond." },
    "category": "TRIAGE_INCIDENT",
    "interruption-level": "time-sensitive"
  },
  "incident_id": "inc_1",
  "source_type": "frigate",
  "severity": "critical",
  "escalation_step": 1,
  "is_test": false,
  "device_id": "ios-0000"
}
```

`device_id`, `account_id`, and `server_origin` are optional and say whose notification it is:

| Field | Value |
| --- | --- |
| `device_id` | The `id` the phone was registered with. The app creates a new one for every account. |
| `account_id` | The `actor` from `/api/auth/me`. |
| `server_origin` | Host of the server, plus the port unless it is 443. Leave out `https://` in Live Activity attributes, where the relay refuses links. |

If any of them doesn't match the account that is signed in, the buttons send nothing and ask the user to open the
app. Without `device_id` or `account_id`, they also send nothing while a registration of another account may still
ring this phone. **Servers should send `device_id`**, so that the buttons keep working in that case.

### Local notification snapshots (opt-in)

An optional Notification Service Extension (`TriageNotificationService`) can attach a camera snapshot to Frigate
notifications directly on the phone. It is **off by default** (opt in under Settings) and uses strictly read-only
Keychain access to fetch the image over HTTPS from your Triage server using the active session's credentials.
Camera media never passes through Apple APNs or any external relay.

### Critical Alerts

Critical Alerts break through mute and Focus, and need an entitlement that Apple grants per team. Once you have
it, set this in `Local.xcconfig`:

```
TRIAGE_ENTITLEMENTS = App/Config/Triage-CriticalAlerts.entitlements
TRIAGE_CRITICAL_ALERTS = YES
```

Signing fails if you enable the entitlement earlier. Without these settings the app never asks for Critical
Alerts, registers without them, and Settings shows "Not in this build".

### Live Activities

The app starts a Live Activity for each unacknowledged incident while it is open, and ends it once someone
responds. Titles are shortened and stripped of links and control characters. Each activity carries a hash of the
server and account, so its button never acts for another account. Activities started by push can carry the
fields described above in their `attributes`.

From iOS 17.2 on, the app also sends the server one push-to-start token for the whole app, which can start an
activity while the app is closed. Send `attributes_type` `TriageIncidentActivityAttributes` with:

```json
{
  "attributes": { "incident_id": "inc_1", "title": "Person detected", "source_type": "frigate" },
  "content_state": {
    "status": "New", "activity_state": "Live", "severity": "Critical",
    "current_step": 1, "next_escalation_unix": 1798392430, "is_test": false
  }
}
```

There are no per-activity update tokens yet, because the server has no endpoint for them. An activity started by
push therefore changes or ends only when the app runs: in the foreground, or after a lock-screen action.

## Live updates

`GET /events` drives the list while the app is open. The server sends a heartbeat every 15 seconds; after 45
silent seconds the app reconnects with growing delays and reloads everything. On 401 or 403 it stops until you
sign in again, pull to refresh, or reopen the app. If more than 64 updates pile up, the oldest are dropped and
the app reloads everything.

Open incidents are requested by status, separately from recent history and from drills, so drills cannot crowd
them out. If there are more than the server returns at once (500), the list says that some are missing, and no
Live Activity is ended just because its incident is not in it. They are shown as soon as they arrive. If history or
drills fail to load, the list says so and stays usable. It says "All quiet" only if the open incidents are known.

## Is the server up?

Any answer from the server counts as contact. When a reload fails or the event stream breaks off, the app asks
`GET /healthz` (5 seconds, no token, no redirects) and tells two cases apart:

- **The phone has no network.** The list says so quietly. This never counts as an outage.
- **The server doesn't answer.** The list shows a red notice with the reason, the time of the last contact, and what
  the external Watchdog says.

The Watchdog's address comes from the optional `watchdog` object in `/api/auth/me` (`public_url`, `instance_id`,
`status_token`). There is nothing to enter in the app. The three are stored in the Keychain as part of the session, so
they are there when the server is not, and disappear on sign-out, on a switch of accounts, and when the server stops
publishing them. If the Keychain can't be updated, the old values are ignored until it can. The app reads `GET <public_url>/v1/status` over HTTPS within 6 seconds, follows no redirects, and
sends only the `status_token`, never the sign-in. An address without HTTPS counts as "not configured".

| Watchdog says | The app concludes |
| --- | --- |
| `alerting` | The outage is confirmed. |
| `healthy` | The server is probably fine, and this phone has a routing or VPN problem. Shortly after a crash the Watchdog says this too, until its timeout has passed. |
| `waiting`, an error, or not exactly the expected `instance_id` | Nothing. |
| no answer | The phone's connection may be the problem. |

### Background check

"Background API health check" in Settings is off by default and applies to this phone. While it is on, the app asks
iOS for a background refresh every 15 minutes at the earliest (`BGAppRefreshTask`, identifier
`<bundle ID>.health-refresh`). If the server doesn't answer, the phone has a network, and the Watchdog confirms the
outage, or a second try fails and the Watchdog doesn't say `healthy`, the app posts a time-sensitive notification. It
does so at most every 30 minutes until the server has been reached again.

**This is best effort.** iOS may wait for hours, and never runs it after the app was force-quit or while Background App
Refresh is off. An external Watchdog that sends its own alerts remains the only guarantee for outages at night.

## Related alerts

When the server groups alerts that share a cause, only the main incident appears in the list, with the number of
alerts behind it. Its screen lists them, those that page separately first. A covered alert links back to the main
incident and has no Acknowledge button, because acknowledging the main incident covers it. **Separate** takes it out
of the group for good. Covered alerts and problems that are already over never start a Live Activity.

## AI briefs & copilot

When an AI profile (BYO OpenCode) is configured on the server, incident detail screens display the generated AI
brief and allow refreshing it or inspecting incident analysis without sending credentials to the device.

## Triage replay

Interactive cascade replay (`POST /api/ops/intelligence_replay`) is available in the Web console; the standalone
replay button is hidden in the iOS incident list so mobile responders stay focused on live incidents and grouped
related alerts.

## Languages

English and Polish, following the language iOS picks for the app. Text is wrapped in `L("…")` with the English
wording as the key, and translated in `Resources/{en,pl}.lproj/Localizable.strings` of each module. The app and
the widget share `App/Shared/Resources`. A test fails if a key or placeholder is missing in either language.
Text written by the server or a source, such as incident titles and SMS errors, is shown as it arrives.

## Cameras and privacy

Pushes carry text only. Pictures are fetched after the app opens, from the Triage server alone, with the
user's credentials, and are never cached on disk:

- `/sources/frigate/cameras/{camera}/snapshot.jpg`, up to 10 MiB
- `/sources/frigate/cameras/{camera}/stream`: MJPEG. If the server sends a single picture or an error instead,
  the live view polls the snapshot.

Only these paths and `/info` are ever requested, and camera names may contain only `A-Z`, `a-z`, `0-9`, `_`, and
`-` (64 characters at most), as on the server.

## Known limits

- iPhone layout only.
- A Live Activity follows new escalation steps only while the app runs.
- With several Live Activities stacked on the Lock Screen, iOS uses the first tap to expand the stack.
