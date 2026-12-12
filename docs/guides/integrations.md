# Configure other integrations

This guide explains how to configure the GitHub, reMarkable, Sleeper, Memory, and Contracts extensions in `deployment.json` and the distributor environment.

## GitHub (`@quack/github`)

`@quack/github` receives GitHub webhooks, emits trust-tagged domain events (`trust: "public"` for public repositories, `trust: "private"` for private repositories) so `@quack/schedules` triggers run the single `quack` agent inside the matching trust environment (public sessions automatically strip all private/personal extensions), mirrors pull request status into the web UI, and posts judged reviews or pull requests.

> **Trust stickiness:** A session key's initial trust environment is permanent for that session (a `trust: "public"` event cannot enter an already-bound private session and returns HTTP `409`). Setting `trust: "public"` on a schedule trigger clamps the session's environment to `public` (matching the `review_pull_request` Home action).

### Configuration

1. Create a GitHub App with Pull Requests, Issues, and Contents permissions, generate a private key `.pem`, and set a webhook secret.
2. Expose `POST /apps/github/webhook` (or rewrite `/github/webhook` to `/apps/github/webhook` at your reverse proxy) without SSO; the extension verifies GitHub HMAC signatures.
3. Add `github` under `extensions` in `deployment.json` (set `webhookRouting: "events"` when routing reviews, re-reviews, and `/fix` / `/implement` comments through `@quack/schedules` event triggers; omit it or set `implementerAgent` if using legacy built-in webhook routing):

```json
{
  "extensions": {
    "github": {
      "settings": {
        "webhookRouting": "events",
        "publicBaseUrl": "https://quack.example.com",
        "issueBase": {
          "owner/repo": "main"
        }
      }
    }
  }
}
```

4. Set the required environment variables on the distributor:

- `QUACK_GH_APP_ID` - GitHub App client ID or numeric App ID.
- `QUACK_GH_PRIVATE_KEY_FILE` - Path to the mounted `.pem` private key file.
- `QUACK_GH_WEBHOOK_SECRET` - Webhook HMAC signing secret.

### Verification

Send an unsigned POST to your public webhook URL and confirm it returns HTTP `401` with `bad signature`:

```bash
curl -s -w " HTTP=%{http_code}\n" -X POST https://<your-quack-host>/github/webhook -d '{}'
```

## reMarkable (`@quack/remarkable`)

`@quack/remarkable` browses notebooks on an `rmfakecloud` server, renders handwritten pages with Python `rmc`, transcribes them via a vision model (`remarkable.ingest` workflow, alias `remarkable-ingest`), and archives the resulting Markdown transcripts.

### Configuration

1. Add `"remarkable": {}` under `extensions` in `deployment.json`. The extension periodically polls `rmfakecloud` (`pollIntervalMs`, default `300000` / 5 minutes; set `0` to disable polling) and emits `remarkable.document.changed` (`trust: "private"`) once per new or modified notebook version so `@quack/schedules` can trigger `remarkable.ingest` declaratively. You can also trigger a sync manually via `POST /apps/remarkable/sync`.
2. Set the required environment variables on the distributor:

- `RMFAKECLOUD_URL` - Base URL of your `rmfakecloud` instance (for example, `http://rmfakecloud:3000`).
- `RMFAKECLOUD_EMAIL` - Account email for `rmfakecloud`.
- `RMFAKECLOUD_PASSWORD` - Account password for `rmfakecloud`.

### Verification

Run `quack app remarkable /` or open **reMarkable** (`#/remarkable`) and confirm your notebooks and folders load.

## Sleeper (`@quack/sleeper`)

`@quack/sleeper` runs the seven `sleeper.*` fantasy football workflows (see [Agent bundles reference](../reference/agent-bundles.md#contributed-workflows)) and registers automatic weekly runs with `@quack/schedules` when an owner username is configured.

### Configuration

Add `sleeper` under `extensions` in `deployment.json` (requires `schedules` to be mounted too):

```json
{
  "extensions": {
    "sleeper": {
      "settings": {
        "league": "1356407594683482112",
        "owner": "your-sleeper-username"
      }
    }
  }
}
```

Optional environment variable on the distributor:

- `QUACK_EXA_API_KEY` - Enables live player news and injury lookups during Sleeper workflows and research sessions.

### Verification

Run `quack app sleeper /schedule` or open **Sleeper** (`#/sleeper`) and confirm your league roster and scheduled jobs appear.

## Memory (`@quack/memory`)

`@quack/memory` indexes sealed artifacts and finished session transcripts into local SQLite + vector embeddings so agents can search past decisions, reports, and notes via `search_sessions`, `search_artifacts`, `list_sessions`, and `read_archive`. By default it archives `quack`, `researcher`, `remarkable.ingest` (and legacy `remarkable-ingest`), and the `sleeper.*` workflows (and legacy `sleeper-*` aliases); include additional targets via `settings.agents`.

### Configuration

Add `memory` under `extensions` in `deployment.json`:

```json
{
  "extensions": {
    "memory": {
      "settings": {
        "embedProvider": "local",
        "embedModel": "qwen3-embed",
        "maxConcurrency": 2
      }
    }
  }
}
```

Available settings in `extensions.memory.settings` (validated by `packages/memory/src/settings.ts`):

- `embedProvider` - Provider ID from `deployment.json` (default `"local"`).
- `embedModel` - Embedding model ID served by `embedProvider` (default `"qwen3-embed"`).
- `agents` - Optional allowlist of agent or workflow names to archive (defaults to `quack`, `researcher`, `remarkable.ingest`, `sleeper.*`, and their legacy aliases).
- `maxConcurrency` - Integer `1` or `2` (default `2`) bounding concurrent embedding requests.

### Verification

Run `quack app memory /stats` or open **Memory** (`#/memory`) and confirm indexed session and chunk counts appear without embedding errors.

## Contracts (`@quack/contracts`)

`@quack/contracts` provides Contract Studio (`#/contracts`) for designing and reviewing versioned REST (OpenAPI), JSON Schema, and TypeScript contracts with breaking-change detection via `oasdiff`.

### Configuration

1. Add `"contracts": {}` under `extensions` in `deployment.json`.
2. Ensure `oasdiff` is installed on `PATH` (included in Quack's `Dockerfile`; override the binary path with `QUACK_OASDIFF` if needed).

### Verification

Open **Contracts** (`#/contracts`), click **New contract**, and verify the creation dialog opens cleanly.
