# Configure Google Messages (Android SMS and RCS)

This guide explains how to connect Android SMS and RCS text messages to Quack through a read-only `quack-gmessages` sidecar and the `@quack/messages` extension.

## Security model

- **Strictly read-only** - Neither the sidecar nor `@quack/messages` exposes send, reply, react, or delete message endpoints or tools. Quack can only read, search, and detect unanswered threads.
- **Network isolation** - Session containers never reach the sidecar directly. They call `/apps/messages/*` on the distributor, which proxies requests to the internal sidecar using a shared bearer token (`GMESSAGES_TOKEN`).
- **Prompt-injection fencing** - Conversation names, previews, search hits, and message bodies are wrapped in untrusted-content markers before reaching the model.

## Prerequisites

- An Android phone using **Google Messages** as its default SMS/RCS app.
- The `quack-gmessages` sidecar running on an internal network reachable by the Quack distributor (using `go.mau.fi/mautrix-gmessages/pkg/libgm` and local SQLite FTS5 storage; no Matrix server is required).

## Step 1: Run the `quack-gmessages` sidecar

Run `quack-gmessages` beside `quack-v1` on a private Docker network (never expose port `8090` publicly):

```yaml
services:
  quack-gmessages:
    build: ./gmessages
    container_name: quack-gmessages
    init: true
    environment:
      PORT: "8090"
      DATA_DIR: /data
      GMESSAGES_TOKEN: ${QUACK_V1_SERVICE_TOKEN}
    volumes:
      - quack-gmessages-data:/data
    networks: [default]
    labels: ["traefik.enable=false"]
    restart: unless-stopped
```

Ensure the `/data` volume is writable by UID `1000` (the non-root user inside the container).

## Step 2: Enable `@quack/messages` in Quack

Add `messages` to `extensions` in your `deployment.json`:

```json
{
  "extensions": {
    "messages": {}
  }
}
```

Pass the sidecar URL and shared bearer token into the `quack-v1` distributor environment:

```bash
GMESSAGES_URL=http://quack-gmessages:8090
GMESSAGES_TOKEN=${QUACK_V1_SERVICE_TOKEN}
```

Available settings in `extensions.messages.settings` (validated by `packages/messages/src/settings.ts`):

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| `baseUrl` | No | *(reads `urlEnv`)* | Explicit HTTP(S) base URL of the sidecar. |
| `urlEnv` | No | `GMESSAGES_URL` | Environment variable name holding the sidecar base URL. |
| `tokenEnv` | No | `GMESSAGES_TOKEN` | Environment variable name holding the optional bearer token sent to the sidecar. |

If neither `baseUrl` nor `GMESSAGES_URL` is set, Quack boots normally and shows a setup card on `#/messages`.

## Step 3: Pair your Android phone

Google Messages pairs with your Google account using an emoji confirmation prompt on your Android phone:

1. Open Quack in your browser and go to **Messages** (`#/messages`).
2. In a desktop browser, open `https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config` and sign in with the same Google account used in **Google Messages** on your phone.
3. Open DevTools (**F12** -> **Network**), reload the page, right-click the `config` request, and choose **Copy -> Copy as cURL** (a raw `Cookie` header or JSON cookie object also works).
4. Paste it into Quack and click **Start emoji pairing**.
5. Open **Google Messages** on your Android phone and tap the matching emoji shown in Quack.

Once paired, `#/messages` polls until the status flips to **Connected**, performs an initial backfill of recent conversations and messages into SQLite FTS5, and streams new incoming and outgoing SMS/RCS messages live.

> Note: Google Messages web pairing requires your phone to have internet access. If your phone goes offline temporarily, the status badge shows **Phone offline** while Quack continues searching already-synced messages.

## Using Messages tools in Quack

Both the Home assistant (`agents/quack`) and `agents/daily-briefing` include these read-only tools:

| Tool | Purpose |
| --- | --- |
| `messages_list` | Lists recent SMS and RCS conversations newest first, with optional `query`, `unreadOnly`, and `limit` filters. |
| `messages_read` | Reads chronological messages for a specific `conversationId` (supports `limit` and `before` timestamp pagination). |
| `messages_search` | Runs full-text search across synced text messages, optionally scoped to one `conversationId`. |
| `messages_unanswered` | Lists recent conversations (default last 14 days) where someone else sent the most recent message and you have not replied. |

## Verification

- **Check sidecar health** - Run `quack app messages /status` and confirm `"configured": true`, `"state": "connected"`, and non-zero `"conversationCount"` and `"messageCount"`.
- **Check tool queries** - Ask Quack in Home: `"Who texted me recently that I haven't replied to?"` and verify it calls `messages_unanswered`.
- **Check manual sync** - Click **Sync now** on `#/messages` and confirm `lastSyncAt` updates without errors.

## Troubleshooting

See [Troubleshooting — Google Messages sidecar](../operations/troubleshooting.md#google-messages-sidecar) for unreachable sidecar errors, emoji pairing timeouts, or phone-revoked pairings.
