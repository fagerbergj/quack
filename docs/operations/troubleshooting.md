# Troubleshooting

This playbook maps literal Quack error messages and failure symptoms to their root causes and remediation steps.

## Google OAuth and Gmail/Calendar

### `Google extension is not configured (missing GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)`

- **Cause** - One or both OAuth environment variables are unset or empty in the distributor environment.
- **Fix** - Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to the distributor environment (or the custom env names configured in `extensions.google.settings`), recreate `quack-v1`, and verify `quack app google /status` reports `"configured": true`.

### `Error 400: redirect_uri_mismatch` on Google consent screen

- **Cause** - The Authorized Redirect URI registered in Google Cloud Console does not exactly match the URI Quack sends (`redirectUri` in `quack app google /status`).
- **Fix** - Copy the exact `redirectUri` shown on `#/google` (for example, `https://<your-quack-host>/apps/google/auth/callback`), paste it into your Google Cloud OAuth Web client's Authorized Redirect URIs, save, and retry **Connect account**.

### `invalid_grant` or `Reconnect needed` badge after 7 days

- **Cause** - The Google Cloud OAuth consent screen is still in **Testing** mode, where Google revokes refresh tokens after 7 days, or the user revoked access in Google Account security settings.
- **Fix** - Switch the OAuth consent screen publishing status in Google Cloud Console to **In production** (unverified is fine for personal accounts), then click `⋯ → Reconnect` beside the affected account on `#/google`.

### `Multiple Google accounts connected (...); pass account.`

- **Cause** - A write tool (`gmail_create_draft`, `gmail_modify_labels`, `gmail_trash`, or `calendar_*`) was called without specifying `account` while two or more Google accounts are connected.
- **Fix** - Tell Quack which account email or nickname (for example, `personal` or `work`) to target, or set clear nicknames via `⋯ → Edit label` on `#/google`.

## Google Messages sidecar

### `Could not reach the Google Messages sidecar.` or `state: "error"` on `#/messages`

- **Cause** - `quack-gmessages` is stopped, unhealthy, on a different Docker network than `quack-v1`, or rejecting the bearer token (`401 unauthorized`).
- **Fix** - Confirm `quack-gmessages` is running on the same internal network as `quack-v1`, verify `GMESSAGES_URL` (for example, `http://quack-gmessages:8090`) and `GMESSAGES_TOKEN` match on both containers, and inspect `docker logs quack-gmessages`.

### Unpaired state or `Phone offline` badge on `#/messages`

- **Cause** - The Android device was unpaired from Google Messages (removing the pairing resets `#/messages` to the **Pair with Google Account** form), or the phone temporarily lost internet connectivity.
- **Fix** - For **Phone offline**, restore network access on the Android phone and wait for reconnect (synced messages stay searchable in the meantime). If unpaired, open `#/messages`, paste fresh cookies from `messages.google.com/web/config`, and tap the matching emoji on your phone.

### `quack-gmessages` fails to open SQLite on startup with permission denied

- **Cause** - The mounted `/data` volume is owned by `root` while `quack-gmessages` runs as UID `1000`.
- **Fix** - Run `chown -R 1000:1000` on the volume via your init container (matching `quack-v1-init`) and restart `quack-gmessages`.

## Docker, gVisor, and `quack-docker-gate`

### `quack-docker-gate` returns `403` when starting a session container

- **Cause** - `quack-v1` and `quack-docker-gate` are pinned to different `QUACK_SESSION_IMAGE` values, or `QUACK_SESSION_RUNTIME` / `QUACK_SESSION_NETWORK` / `QUACK_DATA_VOLUME` differ between them.
- **Fix** - Ensure `quack-v1` and `quack-docker-gate` share the exact same image pin and session-container environment variables, then recreate both containers together with `docker compose up -d quack-docker-gate quack-v1`.

### Distributor refuses to start with `QUACK_SESSION_NETWORK` error

- **Cause** - The configured Docker network is not `--internal` or lacks `com.docker.network.bridge.gateway_mode_ipv4=isolated`.
- **Fix** - Recreate the `quack-sessions` network with `--internal` and `-o com.docker.network.bridge.gateway_mode_ipv4=isolated`, then restart `quack-v1`.

### `runc` refused by session driver

- **Cause** - `QUACK_SESSION_RUNTIME=runc` is blocked by default to prevent accidentally running without gVisor isolation.
- **Fix** - Install and configure gVisor (`runsc`), or set `QUACK_ALLOW_RUNC=1` explicitly only in trusted non-production environments.

## Models, bundles, and authentication

### Every request through Authentik returns HTTP `401`

- **Cause** - `QUACK_PROXY_SECRET` is set on `quack-v1`, but the reverse proxy is not sending the matching `X-Quack-Proxy-Secret` header after forward-auth.
- **Fix** - Add a header middleware in your reverse proxy after forward-auth that sets `X-Quack-Proxy-Secret` to the exact value of `QUACK_PROXY_SECRET`, reload the proxy, and confirm `GET /` redirects with `302`.

### HTTP `409` when starting a session after editing an agent bundle

- **Cause** - Files inside `agents/<name>/` changed without incrementing `"version"` in `agents/<name>/agent.json`, so the new digest does not match `agent-versions/<name>/<version>/digest`.
- **Fix** - Increment `"version"` in `agents/<name>/agent.json`, run `node tools/bundle-locks.ts`, commit `version.lock`, and redeploy.

### Sessions stay in `Waiting…` indefinitely

- **Cause** - All slots on `providers.<id>.capacity` are held by active sessions, or an orphaned local process is holding model slots.
- **Fix** - Check running sessions with `quack sessions --state running`, stop any unneeded runs with `quack stop <key>`, and verify provider health on your model router.
