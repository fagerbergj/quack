# Quack

Quack is a self-hosted agent server for local and remote LLMs. A central distributor runs one isolated session process or gVisor container per conversation, drives versioned agent bundles on `pi-durable`, and lets an independent judge check sealed artifacts before delivery.

## Capabilities

- **Personal assistant and inbox triage** - Multi-account Gmail and Google Calendar (`@quack/google`), read-only Android SMS/RCS (`@quack/messages`), semantic session archive (`@quack/memory`), and scheduled daily briefings (`daily-briefing`).
- **Engineering workflows** - GitHub pull request reviews and issue implementation (`@quack/github`), REST/TypeScript contract design in Contract Studio (`@quack/contracts`), and web/repo research reports (`@quack/research`).
- **Additional extensions** - reMarkable notebook transcription (`@quack/remarkable`), Sleeper fantasy football workflows (`@quack/sleeper`), recurring cron schedules (`@quack/schedules`), and a built-in evaluation suite (`@quack/eval`).
- **Interfaces** - React web UI behind forward-auth SSO and the `quack` operator CLI.

## Repository layout

- `packages/` - npm workspaces running TypeScript directly via Node type stripping.
- `agents/` - Versioned agent bundles (`agent.json`, `prompt.md`, `version.lock`).
- `tools/` - Repo gates (`boundary`, `sloplint`, `dupl`, `cycles`, `tangles`, `bundle-locks`, `oxlint-diff`, `leak-check`, `test-coverage`) and the Playwright QA rig (`tools/qa/`).
- `docs/` - User guides, operator runbooks, reference tables, and contributor documentation.
- `Dockerfile` - Single container image used by the distributor, docker gate, and session containers.

## Quick start

Quack requires Node 26.13 or newer (see `.node-version`). Run all commands from the repository root.

```bash
npm ci
npm run typecheck
npm test
npm run knip
```

After committing a change, run the diff gates that CI runs on pull requests:

```bash
npm run lint:ts -- origin/main
npm run sloplint -- diff origin/main
```

Optional local test dependencies:

- **reMarkable render tests** - Install the Python `rmc` module with `pip install --no-deps -r packages/remarkable/requirements.txt`.
- **Postgres catalog tests** - Set `QUACK_TEST_DATABASE_URL` to a Postgres 17 connection string (skipped when unset).
- **Contracts diff tests** - Install `oasdiff` on `PATH` (pinned in `Dockerfile`).

## Documentation

Browse the full index in [docs/README.md](docs/README.md), or jump directly to a starting point:

- **First local run** - [Getting started](docs/getting-started.md)
- **Connect Gmail and Calendar** - [Configure Google](docs/guides/google.md)
- **Pair Android SMS/RCS texts** - [Configure Google Messages](docs/guides/messages.md)
- **Operator CLI** - [CLI reference](docs/reference/cli.md)
- **Production deployment** - [Docker and gVisor deployment](docs/operations/deployment.md)
- **Contributing extensions** - [Building extensions](docs/development/building-extensions.md)
