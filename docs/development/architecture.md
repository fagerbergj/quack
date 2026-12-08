# Architecture overview

This document explains how Quack separates the distributor, isolated session containers, credential brokering, extension package layers, and artifact judging gates.

## Process and container model

Quack runs as one central **distributor** process (`packages/distributor`) and one isolated **session** process or container (`packages/runtime` + `packages/session`) per active conversation.

```text
Browser / CLI ──(PORT 8080)──► Distributor (quack-v1)
                                 ├── Catalog (SQLite / Postgres)
                                 ├── Extension apps (/apps/<name>/*)
                                 ├── Credential broker (/proxy/<service>/*)
                                 └── Session listener (PORT 8081)
                                       ▲
                                       │ launch bearer token
                                       ▼
                     Session container (gVisor runsc, internal network)
                       ├── Agent bundle (pi-durable + selected extensions)
                       └── Outbound public HTTP/HTTPS ──► Squid egress proxy
```

- **Distributor** - Owns persistent storage (`catalog.sqlite`, `settings.json`, extension databases), serves the React web UI and REST/SSE/WebSocket APIs, mounts extension apps in-process, and launches or stops sessions on demand.
- **Session runtime** - Runs one conversation at a time on `pi-durable`, loads only the extensions declared in the session's `agent.json`, and persists durable logs in its own session directory.
- **Docker gate (`quack-docker-gate`)** - In production Docker mode, the distributor has no direct access to `/var/run/docker.sock`. Instead, it talks to `quack-docker-gate`, which allows only the seven Docker Engine calls needed for session containers: `GET /networks/{name}`, `GET /containers/json`, `POST /containers/create`, `POST /containers/{ref}/start`, `POST /containers/{ref}/stop`, `POST /containers/{ref}/wait`, and `DELETE /containers/{ref}`.

## Credential isolation

Sandboxed session containers must never hold host secrets or third-party OAuth tokens. Quack enforces this through two boundaries:

- **Credential broker (`/proxy/<service>/*`)** - Sessions reach LLM providers, Exa search, and Langfuse through the distributor's session listener (`QUACK_SESSION_PORT`), which injects API keys outside the container.
- **Extension apps (`/apps/<name>/*`)** - Extensions that store credentials or talk to internal services (such as `@quack/google`, `@quack/messages`, `@quack/github`, and `@quack/remarkable`) run inside the distributor. Browser UI requests reach only routes declared in `manifest.pages`, while session tools call `/apps/<name>/*` using a per-session launch token scoped strictly to extensions selected by that agent.

## Package layers and boundaries

Workspace packages under `packages/` follow a strict four-layer dependency hierarchy defined in `tools/boundary.ts` and enforced by `tools/boundary.test.ts`:

| Layer | Packages | Allowed imports |
| --- | --- | --- |
| `core` | `sdk`, `session`, `catalog`, `distributor`, `runtime`, `web` | `core` |
| `foundation` | `judge`, `workflows`, `capacity`, `traces`, `subagent` | `foundation`, `sdk` |
| `feature` | `github`, `google`, `home`, `sleeper`, `remarkable`, `research`, `contracts`, `memory`, `messages` | `foundation`, `sdk` |
| `leaf` | `schedules`, `eval`, `cli` | `core`, `foundation`, `sdk` |

- **Single contract** - Extensions (`foundation` and `feature`) never import `session`, `distributor`, or `catalog` directly; they communicate only through `@quack/sdk`.
- **Assembly point** - `@quack/runtime` is the single package allowed to import every extension to build the runtime catalog and load manifests.
- **Zero allow-list debt** - `ALLOWED` in `tools/boundary.ts` is kept empty; undeclared workspace imports fail CI immediately.

## Artifact judging and approval gates

Quack separates untrusted generation from external effects using two complementary gates:

- **Judge gate (`@quack/judge`)** - When an agent seals an artifact (such as a GitHub review, research report, contract spec, or Sleeper card), the judge runs deterministic code checks and model checks (optionally accelerated by a fast `systemone` decision model such as Clef) and feeds failures back to the agent up to `maxRevisions`.
- **Human approval gate (`gated(...)` in `@quack/sdk`)** - State-changing tools (such as `start` in Home, `deliver` in GitHub, `propose_contract` in Contracts, and every write tool in Google) pause execution and emit a durable approval ask in the web UI and CLI until a human approves, rejects, or steers the session.
