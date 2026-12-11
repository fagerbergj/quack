# Configure schedules and daily briefings

This guide explains how to configure `@quack/schedules` for recurring cron jobs (such as the `daily-briefing` agent) and daily idle-session retention cleanup.

## Prerequisites

- Mount `"schedules"` under `extensions` in `deployment.json`.
- If enabling `retentionSweep`, set `retention.idleDays` in each agent bundle whose idle sessions should expire.

## Step 1: Declare recurring jobs in `deployment.json`

Declare static schedules under `extensions.schedules.settings.jobs`. On boot, `@quack/schedules` syncs declared jobs into SQLite with `source = 'config'`, removes stale config jobs no longer present in `deployment.json`, and leaves API-registered jobs (such as Sleeper's weekly runs) untouched.

```json
{
  "extensions": {
    "schedules": {
      "settings": {
        "retentionSweep": true,
        "jobs": {
          "daily-briefing": {
            "agent": "daily-briefing",
            "cron": "0 7 * * *",
            "tz": "America/Chicago",
            "sessionKey": "briefing:daily",
            "input": "Prepare today's daily life briefing: calendar, actionable inbox emails, and forgotten todos/deadlines."
          }
        }
      }
    }
  }
}
```

### Job fields

Every job under `jobs.<id>` accepts these fields (validated by `packages/schedules/src/settings.ts` and `packages/schedules/src/schedule.ts`):

| Field | Required | Description |
| --- | --- | --- |
| `agent` | One of `agent` or `workflow` | Agent bundle name to bind when the session starts (for example, `quack`). |
| `workflow` | One of `agent` or `workflow` | Contributed workflow ID to run directly (for example, `sleeper.lineup`). |
| `sessionKey` | Yes | Target session key (for example, `briefing:daily`). |
| `input` | Yes | Prompt text submitted to the session on each occurrence. |
| `cron` | One of `cron` or `times` | Standard 5-field cron expression. |
| `times` | One of `cron` or `times` | Array of explicit ISO-8601 timestamps for one-shot runs. |
| `tz` | No | IANA timezone for `cron` evaluation (defaults to `UTC`; wall-clock times follow DST transitions). |
| `deadline` | No | ISO-8601 cutoff after which a missed occurrence is recorded as missed instead of fired. |

### Downtime and catch-up behavior

- **Idempotent submission** - Each occurrence uses a deterministic request ID (`schedule:<id>:<iso-time>`), so retries never double-fire.
- **Catch-up after downtime** - When the distributor restarts after downtime, `@quack/schedules` fires the newest occurrence still before its deadline (the next occurrence by default) and records older occurrences as `missed`.
- **Daily briefing sources** - `agents/daily-briefing` combines `google` and `memory`. If a source is not yet connected, it notes that in one line and briefs from the available sources.

## Step 2: Enable idle session retention sweep

Set `"retentionSweep": true` under `extensions.schedules.settings`. Once every 24 hours, the service deletes non-running sessions with zero pending asks that have been idle longer than their session agent's `retention.idleDays`. The literal session key `home:main` is always exempt from deletion; every other session follows the `retention.idleDays` configured on its own agent bundle.

## Step 3: Inspect or remove schedules

Open **Schedules** (`#/schedules`) in the web UI to view every registered schedule along with its `lastRun`, `nextRun`, and `missedRuns`, or delete an API-registered schedule. Config-declared jobs re-sync from `deployment.json` on the next distributor restart.

## Verification

- **Validate schedule syntax** - Run `node packages/runtime/src/validate.ts` against your `deployment.json` and confirm `0 failed` (invalid cron expressions, bad timezones, or unknown job fields fail validation).
- **Check live registration** - Run `quack app schedules /` and verify `daily-briefing` appears with the expected `nextRun` UTC timestamp.
- **Trigger a manual test run** - Run `quack new --agent daily-briefing --key briefing:test "Prepare a test briefing."` and inspect the output with `quack show briefing:test`.
