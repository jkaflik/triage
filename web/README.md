# Triage web console

React 19, Vite, Tailwind CSS v4 and shadcn/ui. The build is a static site, and routes live in the URL hash, so any web server can host it without rewrites.

```sh
pnpm install
pnpm dev         # proxies API calls to http://localhost:8080
pnpm typecheck
pnpm test
pnpm build       # writes dist/
```

Set `TRIAGE_API_URL` to proxy the dev server to another address.

## Demo

Open `/?demo`, or choose **Explore the demo** on the sign-in screen. A small server runs inside the browser with invented data, so every screen and action works and nobody is paged. The console never switches to the demo by itself.

## Hosting

Serve `dist/` from the same origin as the Triage server. To use another address, enter it on the sign-in screen. That server must allow cross-origin requests, including the event stream.

When OIDC is enabled, register the console's own URL as a redirect URI for a public client that uses PKCE. The issuer and its endpoints must use HTTPS, except on `localhost` and `127.0.0.1`, and the provider must return an ID token that contains the nonce. Refresh tokens are kept for the browser session only, so after closing the browser people sign in again once their token expires.

## Layout

- `src/lib` holds the API client, session, queries and the routing, template and escalation rules ported from the server.
- `src/demo` is the in-browser server. `operations.json` is a copy of the server's operation catalog.
- `src/pages` has one file per screen, and `src/components` has shared parts. `src/components/ui` comes from shadcn/ui.
