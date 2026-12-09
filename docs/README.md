# Quack documentation

This index organizes Quack's user, operator, and contributor documentation by audience and goal. Each page focuses on one task, reference table, or explanation.

## Getting started

- [Getting started](getting-started.md) - Run Quack locally with one model provider and start your first session.

## User and operator guides

- [Configure Google (Gmail and Calendar)](guides/google.md) - Set up multi-account Google OAuth, connect accounts in `#/google`, and manage approval-gated inbox and calendar actions.
- [Configure Google Messages (Android SMS and RCS)](guides/messages.md) - Run the read-only `quack-gmessages` sidecar, pair your Android phone with Google Account emoji pairing, and search or track unanswered texts.
- [Configure other integrations](guides/integrations.md) - Enable GitHub, reMarkable, Sleeper, Memory, and Contracts extensions.
- [Configure model providers](guides/models.md) - Define providers, control live model discovery, set concurrency capacity, and understand model selection order.
- [Configure schedules and daily briefings](guides/schedules.md) - Declare recurring cron jobs such as `daily-briefing`, set timezones, and enable idle session retention sweeps.

## Reference

- [CLI reference](reference/cli.md) - Commands, flags, saved server config, Lucene queries, and exit codes for `quack` and `quack eval`.
- [Configuration and API reference](reference/configuration.md) - `deployment.json` schema, environment variables, and distributor REST, SSE, and WebSocket routes.
- [Agent bundles reference](reference/agent-bundles.md) - `agent.json` schema, bundle pinning and lock workflow, and the table of shipped agents.

## Development

- [Architecture overview](development/architecture.md) - How the distributor, isolated session containers, credential broker, extension layers, and judge gates fit together.
- [Building extensions](development/building-extensions.md) - Scaffold a workspace extension, wire manifests and web routes, and satisfy repo boundary and lint gates.
- [Running evaluations](development/evals.md) - Run agent and judge evals through `/apps/eval` (`quack eval` and `#/evals`) and standalone replay scripts.
- [QA rig](development/qa.md) - Run and author Playwright end-to-end UI scenarios against a throwaway local stack.

## Operations

- [Production deployment](operations/deployment.md) - Deploy Quack with gVisor session containers, `quack-docker-gate`, Squid egress filtering, pre-rollout validation, and catalog recovery.
- [Troubleshooting](operations/troubleshooting.md) - Symptom-keyed fixes for OAuth, Google Messages, Docker, model routing, bundle locks, and auth errors.
