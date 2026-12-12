# Agent bundles reference

This reference defines the `agents/<name>/agent.json` bundle schema, bundle pinning and lock rules, and the catalog of shipped agents in this repository. Source of truth: `packages/session/src/definition.ts` (`BUNDLE_KEYS`) and `tools/bundle-locks.ts`.

## Bundle layout and schema

Each shipped agent lives in `agents/<name>/` and contains `agent.json`, its prompt file (usually `prompt.md`), and `version.lock`. The `agent.json` schema is closed; unknown keys fail `tools/bundle-locks.ts` and `packages/runtime/src/validate.ts`.

| Key | Required | Allowed values |
| --- | --- | --- |
| `name` | Yes | String matching `^[\w-][\w.-]*$`. |
| `version` | Yes | Positive integer; increment on every change under `agents/<name>/`. |
| `extensions` | Yes | Map of extension names to config objects (for example, `{ "google": {}, "home": {} }`). |
| `profiles` | No | Map of isolated session profiles (`<agent>.<profile>`) declaring their own `extensions`, optional `aliases`, `retention`, `description`, and `inheritPrompt` (default `false`). Profiles inherit `version` and `status` from their parent bundle. |
| `status` | No | `"draft"` or `"promoted"`. |
| `description` | No | Short plain-text description shown in agent listings. |
| `aliases` | No | List of retired agent names (`^[\w-][\w.-]*$`) that transparently resolve to this bundle on bind, legacy resumption, retention lookup, and validation without cluttering `GET /agents`. |
| `model` | No | Pinned `"provider/modelId"` override. |
| `reasoningEffort` | No | `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. |
| `prompt` | No | Bare filename beside `agent.json` (no `/` or `\`). |
| `exec` | No | `{ "timeoutSeconds": <number> }`. |
| `retention` | No | `{ "idleDays": <number> }` (used by `@quack/schedules` retention sweep). |
| `compaction` | No | `{ "idle": { "enabled": <boolean>, "threshold"?: <number in (0, 1)> } }`. |

## Pinning and `version.lock` workflow

1. Edit `agents/<name>/agent.json` or its prompt file.
2. Increment `"version"` in `agents/<name>/agent.json`.
3. Run `node tools/bundle-locks.ts` to recompute and rewrite `agents/<name>/version.lock`.

How the distributor applies bundle updates:

- **Digest enforcement** - On first use of `<name>/<version>`, the distributor records the bundle digest at `agent-versions/<name>/<version>/digest` in `QUACK_DATA_DIR`. A later mismatch for the same version number is rejected with HTTP `409`.
- **Pinned sessions** - Existing sessions stay on the prompt snapshot pinned when they started, while picking up current `model` and `extensions.judge` settings on each restart.
- **Standing Home sessions** - `home:` sessions refresh their full bundle snapshot on restart so prompt, extension, and compaction updates take effect immediately.

## Shipped agent and profiles

Quack ships a single top-level agent bundle (`agents/quack/`) with two trust-tiered profiles (`quack.public` and `quack.private`) rather than role-specialized agent bundles:

| Target | Extensions | Purpose | Retention |
| --- | --- | --- | --- |
| `quack` | `coding`, `delivery`, `home`, `judge`, `skills` (`exclude: ["implementer", "implementation-plan", "pr-review"]`), `subagent`, `tool-search`, plus deferred `contracts`, `google`, `memory`, `mockups`, `remarkable`, `research`, `schedules`, `sleeper` | Unified generalist assistant (aliases: `contracts`, `daily-briefing`, `mockups`, `researcher`): loads skills and deferred service MCP tools on demand, delivers structured artifacts, and manages sessions. | 30 days (idle compaction at 0.4) |
| `quack.public` (aliases: `public`, `reviewer`, `implementer`, `quack.reviewer`, `quack.implementer`) | `judge`, `coding`, `delivery`, `github` (`role: "all"`), `research` (`report: false`), `skills` (`only: ["pr-review", "implementer", "implementation-plan"]`), `subagent` | Public-trust profile for unattended public-repo GitHub review, planning, and implementation (`checkout_pr`, `submit_review`, `checkout_task`, `submit_plan`, `deliver`) with zero personal/private service grants. | 14 days |
| `quack.private` (alias: `private`) | All `quack` extensions plus unified `github` (`role: "all"`), inheriting `prompt.md` | Private-trust profile for private repositories and personal automations with full service and memory access. | 30 days |

## Contributed workflows

Extension manifests declare self-contained workflow specs runnable directly via `?workflow=<id>` (and legacy aliases) without stub bundles under `agents/`:

| Workflow (legacy alias) | Extensions | Purpose | Retention |
| --- | --- | --- | --- |
| `remarkable.ingest` (`remarkable-ingest`) | `workflows`, `subagent` | Transcribes handwritten reMarkable notebooks into Markdown for archival. | *(none)* |
| `sleeper.lineup` (`sleeper-lineup`) | `judge`, `workflows`, `subagent`, `memory` | Weekly start/sit fantasy lineup recommendations. | 30 days |
| `sleeper.waivers` (`sleeper-waivers`) | `judge`, `workflows`, `subagent`, `memory` | Weekly waiver wire add/drop rankings sized in FAAB or priority. | 30 days |
| `sleeper.trade-finder` (`sleeper-trade-finder`) | `judge`, `workflows`, `subagent`, `memory` | Identifies actionable fantasy trade proposals from roster needs and market ranks. | 30 days |
| `sleeper.trends` (`sleeper-trends`) | `judge`, `workflows`, `subagent`, `memory` | Daily fantasy scout highlighting snap/target shifts and breakouts. | 30 days |
| `sleeper.digest` (`sleeper-digest`) | `judge`, `workflows`, `subagent`, `memory` | Weekly league recap and preview story with per-game notes. | 30 days |
| `sleeper.history` (`sleeper-history`) | `judge`, `workflows`, `subagent`, `memory` | Multi-season league history and draft report card narrative. | 30 days |
| `sleeper.retro` (`sleeper-retro`) | `judge`, `workflows`, `subagent` | Post-week lineup and waiver retrospective. | 30 days |
