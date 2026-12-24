# Configuration and API reference

This reference documents the `deployment.json` schema, distributor and container environment variables, and the distributor's HTTP, SSE, and WebSocket endpoints. Source of truth: `packages/session/src/definition.ts`, `packages/distributor/src/main.ts`, and `packages/distributor/src/host-config.ts`.

## `deployment.json` schema

The root object is closed; unknown keys fail validation (`packages/runtime/src/validate.ts`).

| Key | Required | Description |
| --- | --- | --- |
| `providers` | Yes | Non-empty map of provider IDs to provider configs (`baseUrl`, `api`, `apiKeyEnv`, `capacity`, `hide`, `models`). |
| `defaultModel` | No | Fallback model in `provider/model` form. |
| `timeZone` | No | Default IANA timezone (for example, `America/Chicago`). |
| `stores` | No | Named store map: `{ "kind": "sqlite" }` or `{ "kind": "postgres", "urlEnv": "ENV_VAR" }`. |
| `catalog` | No | `{ "store": "<name>" }` selecting a store from `stores` (defaults to `catalog.sqlite` in `QUACK_DATA_DIR`). |
| `extensions` | No | Map of mounted app extension names to `{ "store"?: "<name>", "settings"?: { ... } }`. |
| `exec` | No | Session shell defaults: `{ "env"?: string[], "timeoutSeconds"?: number, "limits"?: { "addressSpaceMb"?, "maxProcs"?, "maxFileSizeMb"? } }`. |
| `modelOutageHours` | No | Hours in `(0, 168]` before a parked model outage fails a run (default `6`; overridden by `QUACK_MODEL_OUTAGE_HOURS`). |

### Provider fields (`providers.<id>`)

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `baseUrl` | Yes | *(none)* | HTTP(S) base URL of the model endpoint. |
| `api` | No | `openai-completions` | Protocol: `openai-completions` or `systemone` (decision models like Clef; omitted from `/models`). |
| `apiKeyEnv` | No | `QUACK_<ID>_API_KEY` | Environment variable name holding the provider API key. |
| `capacity` | No | *(unlimited)* | Positive integer concurrency limit enforced by `@quack/capacity`. |
| `hide` | No | `[]` | Model IDs to exclude from `GET {baseUrl}/models` discovery (for example, embedding models). |
| `models` | No | `{}` | Map of model IDs to `{ contextWindow?, maxTokens?, thinkingBudget?, reasoningEffort?, reasoning?, images?, price?: { input?, output?, cacheRead?, cacheWrite? } }`. |

## Environment variables

### Distributor core

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `QUACK_CONFIG` | Yes | *(none)* | Path to `deployment.json`. |
| `QUACK_DATA_DIR` | Yes | *(none)* | Persistent data directory (`catalog.sqlite`, `settings.json`, `vapid.json`, extension DBs, sessions). |
| `PORT` | No | `8080` | Public HTTP and WebSocket listen port. |
| `QUACK_SESSION_PORT` | No | `PORT + 1` | Internal listener port used only by session processes/containers. |
| `QUACK_AGENTS_DIR` | No | *(none)* | Directory containing agent bundles (read dynamically on `GET /agents`). |
| `QUACK_AGENT` | No | *(none)* | Default fallback `agent.json` path. |
| `QUACK_WEB_DIR` | No | *(none)* | Built static web UI directory (`/app/web` in the container image). |
| `QUACK_ADMIN_TOKEN` | No | *(none)* | Bearer token forwarded by `@quack/automations` and optional CLI client auth; the distributor does not enforce it on public routes. |
| `QUACK_PROXY_SECRET` | No | *(none)* | Shared secret verified via `X-Quack-Proxy-Secret` before trusting forward-auth identity headers (`X-Authentik-Username`). |
| `QUACK_VAPID_PUBLIC_KEY`, `QUACK_VAPID_PRIVATE_KEY`, `QUACK_VAPID_SUBJECT` | No | *(auto-generated in `vapid.json`)* | Web Push VAPID keys and contact subject. |
| `QUACK_COMMIT`, `QUACK_BUILT_AT` | No | *(none)* | Build metadata returned by `GET /version` and `GET /sessions:watch`. |
| `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | No | *(none)* | Langfuse tracing and eval mirroring credentials (all three required to enable). |

### Docker session driver and `quack-docker-gate`

| Variable | Required when `docker` | Default | Description |
| --- | --- | --- | --- |
| `QUACK_SESSION_DRIVER` | No | `process` | Set to `docker` to isolate every session in its own container. |
| `QUACK_SESSION_IMAGE` | Yes | *(none)* | Container image for session containers (must match `quack-docker-gate`). |
| `QUACK_SESSION_DISTRIBUTOR_URL` | Yes | *(none)* | IP-literal URL of the distributor's session port on the session network. |
| `QUACK_SESSION_EGRESS_PROXY` | Yes | *(none)* | IP-literal URL of the Squid egress proxy on the session network. |
| `QUACK_DATA_VOLUME` or `QUACK_HOST_DATA_DIR` | Exactly one | *(none)* | Named Docker volume or absolute host path holding session directories. |
| `QUACK_SESSION_RUNTIME` | No | `runsc` | OCI runtime (`runc` is refused unless `QUACK_ALLOW_RUNC=1`). |
| `QUACK_SESSION_NETWORK` | No | `quack-sessions` | Internal Docker network with isolated IPv4 gateway. |
| `QUACK_DOCKER_HOST` | No | `/var/run/docker.sock` | Docker Engine or `quack-docker-gate` endpoint (for example, `tcp://quack-docker-gate:2375`). |
| `QUACK_SESSION_PASSTHROUGH` | No | *(none)* | Comma-separated extra environment variable names forwarded into session containers. |
| `QUACK_GATE_LISTEN` | Gate only | `2375` | TCP port or Unix socket path listened on by `docker-gate.ts`. |
| `QUACK_GATE_UPSTREAM` | Gate only | `/var/run/docker.sock` | Real Docker socket reached by `docker-gate.ts`. |

## Distributor endpoints

### Public listener (`PORT`)

- **Auth boundary** - Browser requests through forward-auth verify `X-Quack-Proxy-Secret` before trusting `X-Authentik-Username`; direct tailnet requests are trusted at the network perimeter.
- **Metadata and config** - `GET /version`, `GET /agents`, `GET /agents/{name}[?version=N]`, `POST /agents/{name}/promote`, `GET /models`, `GET /settings`, `PATCH /settings`.
- **Sessions catalog** - `GET /sessions`, `GET /sessions:watch`, `GET /sessions/{key}`, `PATCH /sessions/{key}`, `DELETE /sessions/{key}`.
- **Asks and artifacts** - `GET /asks`, `GET /sessions/{key}/asks`, `GET /sessions/{key}/asks/{id}`, `PATCH /sessions/{key}/asks/{id}`, `GET /artifacts`, `GET /sessions/{key}/artifacts`.
- **Proxied session controls** - `WS /sessions/{key}/ws`, `POST /sessions/{key}/invocations[?agent=A]`, `POST /sessions/{key}/abort`, `POST /sessions/{key}/resume`, `GET /sessions/{key}/{ping,messages,meta,approvals,questions,failures,export}`.
- **Web Push** - `GET /push/key`, `POST /push/subscribe`, `POST /push/unsubscribe`, `POST /push/test`.
- **Extension apps** - `/apps/{name}[/...]` (credential-free browser requests are admitted only on routes listed in `manifest.pages`; other routes return `401`).

### Sessions change stream (`GET /sessions:watch`)

`GET /sessions:watch` serves a `text/event-stream` SSE feed so clients re-read updated sessions without polling:

- `event: hello` - Sent first with `{"commit": "...", "builtAt": "..."}`.
- `event: changed` - Carries `{"keys": [...]}` coalesced over a 250 ms window for catalog writes and waiting-state transitions.
- `: keepalive` - Comment emitted every 15 seconds to keep reverse-proxy connections open.

### Session listener (`QUACK_SESSION_PORT`)

Requires a per-session launch bearer token injected by the driver (session launch tokens cannot write to the catalog directly):

- `POST /sessions/{key}/events` - Lifecycle event stream into the catalog, extension listeners, and Web Push.
- `/proxy/{service}[/...]` - Credential broker injecting provider, Exa, or Langfuse secrets outside the container.
- `/apps/{name}[/...]` - App routes granted to the session's agent bundle.
- Scoped reads/controls on the session's own key (plus cross-session catalog reads when `manifest.crossSession` is true).
