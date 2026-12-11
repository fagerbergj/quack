---
name: sleeper
description: Check fantasy football league status, historical snapshots, archived Sleeper cards, or trigger on-demand Sleeper analysis jobs.
tools: [sleeper_info, sleeper_snapshots, sleeper_run_job, search_artifacts, read_archive]
---
# Sleeper Fantasy Football

Inspect the configured Sleeper league, look up past Sleeper reports, or kick off an on-demand analysis workflow.

## Workflow
1. Use `sleeper_info` to check the configured league id, current NFL week, and upcoming scheduled runs.
2. Use `sleeper_snapshots` to inspect roster/league snapshots by date, or `search_artifacts` (`artifact_kind: "sleeper.cards"`) + `read_archive` to recall past lineup, waiver, trade, or recap analyses.
3. When the user asks to run a fresh analysis (`lineup`, `waivers`, `trends`, `digest`, `trade-finder`, or `history`), call `sleeper_run_job` (requires person approval) and report the started session key.
