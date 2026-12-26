# Building extensions

This guide explains how to scaffold a new workspace extension package in Quack, wire it into the runtime and web UI, and pass every repository gate.

## Prerequisites

- Read [Architecture overview](architecture.md) to understand the four package layers and credential-isolated `/apps/<name>/*` boundary.
- Inspect an existing feature extension such as `packages/google` (SQLite + OAuth + gated writes) or `packages/remarkable` (external service integration) as a concrete template.

## Step 1: Create the workspace package

Create `packages/<name>/` with these files:

- `package.json` - Name it `@quack/<name>`, set `"private": true` and `"type": "module"`, export `"."` -> `"./src/index.ts"`, and declare every `@quack/*` dependency (typically `@quack/sdk`, plus `@earendil-works/pi-durable` and `@earendil-works/pi-schema` for tools).
- `src/settings.ts` - Export `settingsProblems(raw: unknown): string[]` to reject unknown keys and invalid values at startup and during `validate.ts`.
- `src/app.ts` - Export the HTTP handler (`App`) served at `/apps/<name>/*`. Use `checkedSettings`, `serviceHttp`, `sendProblem`, and `methodNotAllowed` from `@quack/sdk`. Never use `ctx.fetch` for third-party or sidecar URLs (`ctx.fetch` routes in-process into the distributor); use real `fetch` with an injectable test seam.
- `src/tools.ts` - Export session tool registrations using `defineTool` and `defineExtension`. Wrap every state-changing tool in `gated(...)` from `@quack/sdk`, mark read-only tools `replay: 'safe'`, and fence untrusted external content.
- `src/manifest.ts` - Export `manifest: ExtensionManifest` declaring `name`, `settings`, `pages` (strict allowlist of credential-free browser routes), `app`, and `session`.
- `src/index.ts` - Re-export `manifest` and the package's public types and builders.

## Step 2: Wire the extension into the repository

Adding a workspace extension requires updating six shared files:

1. **`tools/boundary.ts`** - Add `<name>: 'feature'` (or the appropriate layer) to `LAYERS`.
2. **`packages/runtime/package.json`** - Add `"@quack/<name>": "*"` to `dependencies` and `"@quack/<name>"` to `quack.extensions`.
3. **`knip.json`** - Add `"@quack/<name>"` under `workspaces["packages/runtime"].ignoreDependencies` (runtime loads extensions dynamically from `quack.extensions`).
4. **`Dockerfile`** - Add `COPY packages/<name>/package.json packages/<name>/` in the `deps` stage.
5. **`package-lock.json`** - Run `npm install --prefer-offline` from the repo root to link the workspace.
6. **Runtime tests** - Update the expected catalog list in `packages/runtime/test/catalog.test.ts` (and `packages/runtime/test/agents.test.ts` if wired into an agent bundle).

If an agent bundle selects the new extension:

1. Add `"<name>": {}` to `agents/<agent>/agent.json`.
2. Increment `"version"` in `agents/<agent>/agent.json`.
3. Run `node tools/bundle-locks.ts` to update `agents/<agent>/version.lock`.

## Step 3: Add a Web UI page and step labels (optional)

1. Read `packages/web/AGENTS.md` and inspect `#/design` (plus reference views `Sleeper.tsx`, `ArtifactList.tsx`, and `SessionList.tsx`) so the new UI follows Quack's single Mallard Native design system (`Card`, `ListCard`, `DisclosureCard`, `IconTile`, `StatusStrip`, `SearchBar`, `FilterButton`, `Segmented`, `TabBar`, one fact per subtitle line with no `·`-concatenated metadata, and `StatusMark`/`VersionMark` checkmarks instead of repeated `"Approved"` pills).
2. Add `packages/web/src/extensions/<name>/` (`api.ts`, `<Name>.tsx`, `index.ts`, `<Name>.test.tsx`) reusing primitives from `packages/web/src/ui/` and `textArg` from `packages/web/src/extension.ts`.
3. Register the extension in `packages/web/src/extensions/index.ts`.
4. Update the rail link assertions in `packages/web/src/App.test.tsx`.
5. Ensure every browser request path matches an entry in your backend `manifest.pages`, or the gateway rejects it with HTTP `401`.

## Step 4: Write deterministic tests

- Use fake clocks and injectable `fetch`/timer seams; never rely on real `sleep`, wall-clock time, or live network calls.
- Test `settingsProblems`, unconfigured degradation (when optional env vars are missing), every route in `app.ts`, tool execution, and approval pausing for any `gated(...)` tools.
- Keep functions at or under cyclomatic complexity 15 (`CC <= 15`) and consecutive comment runs at most 2 lines.

## Verification

Run the full local gate suite from the repository root after committing your changes:

```bash
npm run typecheck
npm test
npm run knip
npm run lint:ts:all
npm run sloplint -- diff origin/main
```

Confirm every command exits `0` and `sloplint` prints `sloplint: ok`.
