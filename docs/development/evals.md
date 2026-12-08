# Running evaluations

This guide explains how to capture datasets, run agent and judge evaluations through the `@quack/eval` service (`quack eval` and `#/evals`), and run standalone judge replay and escalation reports.

## Prerequisites

- Mount `"eval"` under `extensions` in `deployment.json` (optional settings: `maxConcurrency`, `defaultRetainDays`, `upstreamUrl`, `upstreamTokenEnv`, `langfuseMirror`, `allowHostPaths`, `sessionsDir`, `runtimePath`).
- Configure `quack` CLI against your target server (`quack server use <name>`) or pass `--url`.
- Keep `--concurrency` (or `maxConcurrency`) at `2` or lower when sharing local GPUs with production sessions.

## Using `/apps/eval` via CLI and Web UI

`@quack/eval` stores immutable dataset versions, suites, runs, trial logs, baselines, comparisons, and blind A/B preferences. Drive it from `#/evals` in the web UI or via `quack eval`.

### Capture cases and pin a dataset version

```bash
quack eval dataset-create review-bench --track agent --description "PR review regression set"
quack eval capture github:owner/repo#123 --dataset review-bench --git-repo /path/to/repo
quack eval hydrate-bundles review-bench --git-repo /path/to/repo
quack eval pin review-bench --note "v1 baseline"
```

### Run single arms, suites, and model matrices

```bash
# Single agent run
quack eval run --dataset review-bench --agent reviewer --model local/qwen4-35b --network strict-offline

# Single judge run
quack eval judge-run --dataset judge-bench --kind research.report --judge local/qwen3.8-27b --decision-model clef/clef

# Multi-model matrix on a suite (drains one model at a time to avoid GPU thrash)
quack eval matrix --suite my-suite --models local/qwen4-35b,local/qwen3.8-27b --agent reviewer

# Regrade a completed judge run with a different judge or rubric
quack eval regrade <runId> --judge local/qwen3.8-27b --rubric v2 --reuse
```

### Inspect trials, compare runs, and check leaderboards

```bash
quack eval show <runId>
quack eval baseline <baseRunId> --tag prod
quack eval compare <baseRunId> <candRunId> --markdown
quack eval ab <leftRunId> <rightRunId> --judge local/qwen3.8-27b
quack eval dashboard --dataset <datasetId>
quack eval leaderboard --track agent --mode latest
```

In the web UI (`#/evals`), click any completed or failed run to open the trial inspector (`score`, `failureCategory`, tokens, wall time, and error details), or use the run menu to cancel active runs, set baselines, or regrade judge runs.

## Standalone judge replay (`replay-judge.ts`)

Use `packages/eval/src/replay-judge.ts` to compare judge code, rubrics, or decision models across two git refs on local models without mounting `/apps/eval`:

```bash
QUACK_LOCAL_API_KEY=none QUACK_CLEF_API_KEY=none \
node packages/eval/src/replay-judge.ts \
  --cases cases.json \
  --deployment deployment.json \
  --judge local/qwen3.8-27b \
  --decision-model clef/clef \
  --arm base=origin/main \
  --arm cand=. \
  --repeat 3 \
  --concurrency 2 \
  --rows rows.jsonl
```

### Replay options

- **Arm syntax (`label=ref[:decision-model][:reuse]`)** - `.` loads this working tree; any git ref loads `packages/judge`, `packages/sdk`, and extensions from that ref. Append `:none` or `:provider/model` to override the decision model, and `:reuse` to judge multi-version sessions sequentially with item reuse.
- **Case file (`cases.json`)** - Array of `{ case, kind, checks?, units?, session?, version?, content?, evidence?, inputs? }`. Use `node tools/reviewer-cases.ts <inputs|evidence> <tree> <lab-dir> <number:version>...` to build inline `github.review` cases from exported sessions.
- **Decision-only triage (`--decision-only`)** - Queries only the decision model (never the judge model) and groups escalated items by cause (`declared`, `unsure`, `pass-only-no`, `over-window`, `refused`, `outage`).
- **Escalation budget (`--budget`)** - Computes `escalated / (clef + escalated)` per check, flags checks above 10% as `UNHEALTHY`, and exits non-zero when unhealthy. Re-print tables from a saved log with `replay-judge.ts --table rows.jsonl --budget`.
- **Hand labels (`--expect labels.json`)** - Scores labeled units (`{ case: { unitId: { flag } } }`) as `caught`, `passed-by-clef`, or `false-flag-cleared`.

### Replay caveats

- **Timing and verdict claims** - `--decision-only` measures only the decision model, requires omitting `:reuse`, and assumes both arms batch escalations identically; final timing and verdict claims require a full replay.
- **Memo and rubric compatibility** - Replays read Clef outcomes from judge memo names and run the arm's current code gates, so older refs without matching memos or rubric gates are comparable only on model checks.
- **Workspace snapshots** - Replaying `contract.spec` reconstructs git clones at the HEAD recorded in the reflog when the version sealed; symlinks pointing outside the workspace never resolve.

## Production escalation reports

Measure decision-model escalation rates directly from exported production sessions (`quack export`):

```bash
node packages/eval/src/escalation-report.ts ./exports-dir --decision-model clef
```

Pass `--since <epoch-ms>` to filter verdicts after a specific deployment timestamp.

## Verification

- **Check eval API** - Run `quack eval suites` and `quack eval runs` and confirm both answer with exit code `0`.
- **Check eval tests** - Run `node --test packages/eval/test/*.test.ts` and confirm all eval unit and harness tests pass.
