# QA rig

This guide explains how to run Quack's Playwright QA rig (`tools/qa/`) against a throwaway local stack and how to author new end-to-end UI scenarios.

## Running scenarios

Run the QA rig from the repository root whenever a UI or page-route change needs verification in a real browser (no CI job runs Playwright):

```bash
npm ci
npx playwright install chromium   # or: export QA_CHROMIUM=/path/to/chrome
node tools/qa/run.ts --out /tmp/qa-out
```

`run.ts` builds `packages/web` once, starts an isolated stack per scenario on free ports, drives Playwright at desktop (`1280px`) and phone (`400px`) widths in light and dark themes, prints pass/fail lines with screenshot paths, and exits non-zero on any failure.

### Runner flags

- `--scenario home-sessions,automations` - Runs only the named scenarios.
- `--web <dist-dir>` - Reuses an existing `packages/web/dist` build.
- `--model local|none|fake` - Overrides the scenario's model mode (scenarios that script the fake model or `headers` require their own model).
- `--out <dir>` - Writes screenshots and output artifacts to `<dir>`.

## Starting a manual QA stack

Start an interactive throwaway stack for manual browser testing:

```bash
node tools/qa/stack.ts up --web current --seed demo --apps automations,capacity --model fake
node tools/qa/stack.ts down
```

`up` prints the local URL and stays in the foreground until Ctrl-C or `down`. Teardown kills the distributor's process group so no orphan session processes remain.

### Stack flags

- `--web` - Path to a built `packages/web/dist`, or `current` to build this working tree first.
- `--seed` - Copies a directory of session data dirs, or generates a built-in fixture (`demo`, `contracts`, `artifacts`, or `none`).
- `--apps` - Mounts named extension apps under `/apps/<name>` (with canned doubles for `remarkable`, `automations`, and `github`).
- `--model` - `none` (default, refuses model ports), `fake` (canned OpenAI-compatible responder), or `local` (uses `QA_MODEL_URL`, default `http://127.0.0.1:11436/v1`).

## Starter scenarios

| Scenario | Checks |
| --- | --- |
| `agents` | Lists shipped bundles plus a QA-only pinned agent at 1280 and 400 px, the `Workflows` region, accessible status marks, and zero horizontal overflow. |
| `artifact-panes` | Renders review, report, contract, and Sleeper panes beside chat at 1280/1920/400 px, keyboard divider resize persistence, back/forward navigation, and PR chip hit area. |
| `capacity` | Verifies `/apps/capacity` holds a lease while a model call runs, releases it on completion, returns 401 without credentials, and returns 404 on `/apps/slots/`. |
| `capacity-waiting` | Queues two sessions at capacity 1, checks `Waiting…` state and pause marks in the UI and API, and verifies release clears the wait. |
| `contract-studio` | Renders Contract Studio diff highlights, class diagram recentering, held approve-time checks (`Approving`), and failed-check feedback loops. |
| `contracts` | Checks Contracts empty state and verifies **New contract** opens its dialog. |
| `contracts-gate` | Runs judge + person approval gates end to end on a QA contracts agent, including phone-width inline review comments and revision states. |
| `form-fields` | Verifies message composer auto-grow, WCAG 2 px focus rings on dialog/filter inputs, and keyboard skip link navigation. |
| `headers` | Checks session header titles and GitHub open PR status chips across review, research, chat, Sleeper, and contract sessions. |
| `home-hears-runs` | Starts a research session from `home:main` via gated `start` and confirms one completion notice arrives in the Home transcript. |
| `home-read-session` | Exercises Home's `read_session` tool for sealed reports and trailing messages using the session's own credential. |
| `home-sessions` | Renders Home, Sessions list, and a seeded review session at 1280 and 400 px in light and dark themes. |
| `judge-loop` | Drives judge rejection and revision up to `maxRevisions` and verifies delivered artifacts display failure markers at the limit. |
| `model-picker` | Checks composer model picker discovery, hidden embedding exclusion, session model override persistence, and Settings default display. |
| `needs-you` | Resolves a seeded research question from Home's Needs-you panel at Pixel 7 width in dark mode with zero console errors. |
| `pr-chips` | Renders open, merged, closed, and unknown GitHub PR chips from signed webhooks in Sessions and session headers. |
| `pr-live` | Verifies live PR badge transition from open to merged via the GitHub SSE stream without reloading. |
| `remarkable` | Lists canned `rmfakecloud` notebooks on `#/remarkable`, verifies 404/400 error payloads on ingest, and checks 401 on credential-free `/topics`. |
| `automations` | Renders seeded schedules on `#/automations`, deletes one via the gateway (`204`), and confirms credential-free `PUT` is refused. |
| `search-filter` | Exercises the unified Sessions/Artifacts search-and-filter popover (desktop) and sheet (phone) with removable filter chips. |
| `sign-in` | Simulates expired forward-auth SSO 302s and verifies one reload followed by the non-overlapping "Sign in again" banner. |
| `subagent` | Runs a QA-only agent with `subagent` and checks nested child conversation rendering at 1280 and 400 px. |

## Authoring a scenario

Add `tools/qa/scenarios/<name>.ts` exporting a default `Scenario` object:

```ts
import { eachView, visible, type Scenario } from '../scenario.ts';

const scenario: Scenario = {
  name: 'settings',
  stack: {},
  async run(ctx) {
    await eachView(ctx, 'settings page', async (page, label) => {
      await page.goto(`${ctx.url}/#/settings`);
      await visible(page.locator('main').getByText('Settings').first());
      await ctx.shot(page, `settings-${label}`);
    });
  },
};

export default scenario;
```

Selector conventions:

- **Routing** - Pages use hash routes (`#/sessions`, `#/s/<key>`).
- **Phone header** - At phone widths the page title moves into the top bar, so assert on content inside `main` rather than an `h1`.
- **Transcript log** - Locate the scrolling transcript pane with `getByRole('log', { name: 'Transcript' })`.
- **Question cards** - Scope `region "Question"` queries to `main` so sidebar Needs-you entries do not match twice.

## Verification

Run one scenario and inspect the exit status and screenshots:

```bash
node tools/qa/run.ts --scenario home-sessions --out /tmp/qa-check
```
