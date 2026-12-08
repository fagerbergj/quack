# CLI reference

This reference documents every command, flag, server configuration rule, and query syntax supported by the `quack` operator CLI (`packages/cli`). Run `quack --help` to print the built-in command list.

## Global options and behavior

- **Output** - Pass `--json` to print raw API JSON unchanged. API errors print their problem `detail`.
- **Server resolution** - Checks `--url`, then `--server NAME`, then `$QUACK_URL`, then the active saved server (see [Servers](#servers)), and finally `http://localhost:8080`.
- **Authentication** - Uses the saved server's token when configured, or `$QUACK_ADMIN_TOKEN` when set.
- **Exit codes** - `0` for success, `1` for errors or failed runs, and `2` for not found.

## Commands

| Command | Description |
| --- | --- |
| `sessions [--state S] [--agent A] [--order-by F] [--page-size N] [--page-token T] [--keys] [q]` | Lists one page of `GET /sessions`; `--keys` prints bare session keys. |
| `show [-f] [--verdict] [--messages N] <key>` | Prints session details, pending asks, newest version of each artifact kind, and the last `N` messages (default `5`, max `200`); `-f` streams transcript lines until the run ends. |
| `new [--agent A] [--key K] [-p] <text>` | Starts a session via `POST /sessions/:key/invocations` and prints its key. |
| `send [-p] <key> <text>` | Sends a message and prints its submission ID. Queues as a follow-up during an active run, or withdraws a pending approval and steers the agent. |
| `steer <key> <text>` | Injects a message into the active turn instead of queueing; starts a run when idle. |
| `withdraw <key> <id>` | Cancels a queued follow-up by submission ID; exits `2` when not queued. |
| `asks [--session K] [--page-size N] [--page-token T] [q]` | Lists pending approvals and questions across sessions (oldest first) or for one session. |
| `answer <key> <askId> <choice> [--text T] [--reason R]` | Resolves an ask (`approve` or `reject` for approvals, option label for questions; `--text` adds a note or free-text answer). Judged approval checks may hold the ask in `pending` (HTTP `202`) until checks complete. |
| `approvals`, `approve <key> <askId> [reason]`, `reject <key> <askId> [reason]` | Shortcuts for `asks type:approval` and `answer` with the choice prefilled. |
| `artifacts [--page-size N] [--page-token T] [<key>]` | Lists sealed artifact versions across sessions or for one session, newest first. |
| `artifact <key> <kind> [--version N]` | Prints the newest version of an artifact kind, or a specific version number. |
| `app <name> <path>` | Sends `GET /apps/<name><path>` to a mounted extension app. |
| `stop`, `resume`, `rename`, `archive`, `unarchive`, `delete` | Manages session lifecycle state (`quack <cmd> <key>`). |
| `export <key> [file]` | Writes a session export JSON snapshot to `[file]` (default: `quack-<key>.json`) and prints the written path. |
| `agents` | Lists available agent bundles and versions. |
| `server [add <name> <url> [--token T] \| use <name> \| list [--keys] \| remove <name>]` | Manages saved distributor targets; `server` alone prints the active server and reachability. |
| `completion bash\|zsh` | Prints shell completion script (`source <(quack completion bash)`). |
| `eval <args>` | Drives `/apps/eval` (`datasets`, `dataset-create`, `capture`, `pin`, `hydrate-bundles`, `suites`, `suite-create`, `suite-delete`, `suite-run`, `runs`, `run`, `judge-run`, `matrix`, `show`, `cancel`, `regrade`, `baseline`, `compare`, `ab`, `dashboard`, `leaderboard`, `sync`, `rates`, `rate`; supports `--rubric`, `--reuse`, `--no-reuse`, `--decision-only`, `--no-decision-only`, `--sleeper-mode`). |

## Servers

`server add` verifies `GET /version` and saves a named target; `server use` makes it the default for subsequent commands. Pass `--server NAME` to override the active server for one command.

```bash
quack server add prod http://<tailnet-host>:<port>
quack server use prod
quack server list
quack server
```

- **Tokens and removal** - `--token T` stores a bearer token beside the server URL (taking precedence over `$QUACK_ADMIN_TOKEN`). `server remove NAME` deletes an entry and clears the active pointer if it was selected.
- **Storage path** - Saved servers live in `$XDG_CONFIG_HOME/quack/config.json` (`~/.config/quack/config.json` by default), written atomically with mode `0600`.
- **Unreadable config** - Commands warn and fall back to `http://localhost:8080` without overwriting a broken file; `server add`, `use`, and `remove` refuse until the file is fixed or deleted.

## Queries and pagination

`sessions` and `asks` accept a trailing Lucene query `q`. Escape reserved characters such as `:` with a backslash or quote the value. CLI filter flags join with `AND`:

| Flag | Lucene filter added |
| --- | --- |
| `--state running` | `state:running` |
| `--state needs_you` | `pendingAsks:>0` |
| `--state failed` | `lastRun.outcome:failed` |
| `--state done` | `(state:idle OR state:stopped) AND pendingAsks:0` |
| `--agent A` | `agent:A` |
| `asks --session K` | Queries `GET /sessions/K/asks` instead of `GET /asks`. |

`sessions` hides archived sessions (`-state:archived`) unless you pass an explicit `q`. `asks` always filters on `state:pending`.

Supported `--order-by` fields:

| List | Allowed `--order-by` fields |
| --- | --- |
| `sessions` | `lastActivity` (default, newest first), `createdAt` (newest first), `oldestAskAt` (oldest first) |
| `asks` | `createdAt` (oldest first across sessions; newest first with `--session`) |
| `artifacts` | `sealedAt` (newest first) |

Each list returns at most `--page-size` rows (default `100`, max `1000`). When more rows exist, `next page: --page-token T` prints on stderr while stdout stays clean for piping.

## New sessions, verdicts, and print mode

- **Key naming** - `new` mints `<agent>:<uuid>` (or `ui:<uuid>` when `--agent` is omitted). Pass `--key K` to pick an explicit key; `new` refuses keys that already exist (use `send` instead).
- **Verdicts (`show --verdict`)** - Attaches each artifact kind's latest judge verdict (outcome, score, rubric version, failed gates, and failed check notes). Because verdicts live in the session store, `--verdict` starts a stopped session process to read them.
- **Extension apps (`app <name> <path>`)** - Renders flat list responses as aligned tables and other payloads as indented JSON.
- **Print mode (`new -p`, `send -p`)** - Waits for the run to settle and writes only the final assistant reply to stdout (`new -p` writes `session <key>` to stderr). Exits `1` on `unanswered` or model failures.
