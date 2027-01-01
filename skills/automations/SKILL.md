---
name: automations
description: Inspect, create, update, or delete recurring cron schedules, one-shot timers, and event-driven triggers.
tools: [automations_list, automations_upsert, automations_delete, automations_set_paused]
---
# Automations

Manage recurring cron schedules, one-shot timers, and event-driven triggers in Quack.

## Workflow
1. Call `automations_list` first to see existing ids, cron/times/event rules, targets, and last/next run times so you do not duplicate or clobber an existing rule.
2. Use `automations_upsert` (mutating — requires person approval) with a unique `id`, **one target**, and **one trigger**:
   - **Target (pick exactly one):**
     - `agent` (e.g. `"quack"`) + `sessionKey` + `input` + optional `skills` (array of skill names activated structurally before submitting `input`, instead of prepending `"Load the <name> skill..."`)
     - `workflow` (e.g. `"sleeper.lineup"`) + `sessionKey` + `input` + optional `skills`
     - `action` (e.g. `"github.merge_pull_request"`) + `params` (deterministic server-side action; string params support strict `{{field}}` templates for event triggers; `skills` is invalid with `action`)
   - **Trigger (pick exactly one):**
     - `cron` (5-field expression) + optional IANA `tz` + optional `deadline`
     - `times` (array of ISO-8601 timestamps) + optional `deadline`
     - `on`: `{ event, match?, notMatch?, when?: { sessionExists?, maxRounds?, roundKey? } }`
   - **Optional modifiers:** `trust` (`"public"` | `"private"` clamp), `enabled` (`false` to pause), `title` (session title template), `whenBusy` (`"queue"` | `"steer"` | `"drop"` for event triggers).
3. Use `automations_delete` (mutating — requires person approval) to remove an obsolete schedule or trigger.
4. Use `automations_set_paused` (mutating — requires person approval) to globally pause or resume all scheduled runs and event triggers.
