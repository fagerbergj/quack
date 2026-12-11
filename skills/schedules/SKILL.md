---
name: schedules
description: Inspect, create, update, or delete recurring cron and one-shot Quack schedules.
tools: [schedules_list, schedules_upsert, schedules_delete]
---
# Schedules

Manage recurring cron and one-shot scheduled Quack jobs.

## Workflow
1. Call `schedules_list` first to see existing schedule ids, cron/times expressions, target agents, and next run times so you do not duplicate or clobber an existing schedule.
2. Use `schedules_upsert` to create or update a schedule (mutating — requires person approval) with a clear `id`, `agent`, `sessionKey`, `input`, and either `cron` (+ optional IANA `tz`) or explicit ISO `times`.
3. Use `schedules_delete` to remove an obsolete schedule (mutating — requires person approval).
