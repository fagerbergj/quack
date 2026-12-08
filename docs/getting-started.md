# Getting started

This tutorial walks you through running Quack locally from source with one OpenAI-compatible model provider and starting your first session through the CLI and web UI.

## Prerequisites

- **Node.js 26.13 or newer** - Matches `.node-version` at the repository root.
- **Model endpoint** - Any OpenAI-compatible `/v1` API (such as `llama-swap`, `vLLM`, `llama.cpp`, or OpenRouter).
- **Clone and install** - Run `npm ci` from the repository root and build the web bundle with `npm run build -w packages/web`.

## Step 1: Create a minimal deployment file

Save a deployment configuration file (for example, `local-deployment.json`) pointing at your model endpoint:

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:11436/v1",
      "capacity": 2,
      "models": {
        "qwen4-35b": {
          "contextWindow": 262144,
          "maxTokens": 32768,
          "reasoning": true
        }
      }
    }
  },
  "defaultModel": "local/qwen4-35b",
  "extensions": {
    "home": {},
    "schedules": {},
    "capacity": {}
  }
}
```

## Step 2: Validate the configuration

Run the pre-rollout validator against your deployment file and data directory before starting the server:

```bash
mkdir -p /tmp/quack-data
QUACK_CONFIG=./local-deployment.json \
QUACK_AGENTS_DIR=./agents \
QUACK_DATA_DIR=/tmp/quack-data \
node packages/runtime/src/validate.ts
```

A valid configuration prints `N loaded, 0 failed` and exits with status `0`.

## Step 3: Start the distributor

Launch the distributor in process-driver mode (no Docker required for local runs):

```bash
PORT=8080 \
QUACK_CONFIG=./local-deployment.json \
QUACK_AGENTS_DIR=./agents \
QUACK_DATA_DIR=/tmp/quack-data \
QUACK_WEB_DIR=./packages/web/dist \
QUACK_LOCAL_API_KEY=none \
node packages/distributor/src/main.ts
```

Open `http://127.0.0.1:8080/` in a browser to load the Quack web UI.

## Step 4: Start a session from the CLI

In a second terminal, verify the server and start a session with the `quack` CLI:

```bash
node packages/cli/src/main.ts --url http://127.0.0.1:8080 agents
node packages/cli/src/main.ts --url http://127.0.0.1:8080 new --agent quack "List the available agents."
```

## Verification

- **Health check** - `curl -s http://127.0.0.1:8080/version` returns JSON with `commit` and `builtAt` keys.
- **Web UI** - Opening `http://127.0.0.1:8080/` shows the Home view without errors in the browser console.
- **Session execution** - `quack show <session-key>` prints the completed reply from your model provider.

## Next steps

- [Configure Google (Gmail and Calendar)](guides/google.md) to connect one or more Google accounts.
- [Configure Google Messages](guides/messages.md) to sync Android SMS and RCS threads.
- [Configure model providers](guides/models.md) to add fallback models, decision models, and pricing.
- [Production deployment](operations/deployment.md) to isolate sessions in gVisor containers with `quack-docker-gate`.
