# Running evaluations

This guide explains how to capture datasets and run agent and judge evaluations through the `@quack/eval` service (`quack eval` and `#/evals`).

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

## Verification

- **Check eval API** - Run `quack eval suites` and `quack eval runs` and confirm both answer with exit code `0`.
- **Check eval tests** - Run `node --test packages/eval/test/*.test.ts` and confirm all eval unit and harness tests pass.
