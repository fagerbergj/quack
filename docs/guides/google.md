# Configure Google (Gmail and Calendar)

This guide explains how to configure the multi-account `@quack/google` extension so Quack can search your Gmail inboxes, manage drafts and labels, and manage personal Google Calendar events behind approval gates.

## Security model

- **Credential isolation** - OAuth client secrets and refresh tokens stay inside the distributor process and SQLite store (`google.db`). Sandboxed session containers reach Gmail and Calendar only through `/apps/google/*` and never read raw tokens.
- **Approval-gated mutations** - Every tool that modifies Gmail or Calendar pauses for human approval showing the resolved target account email before executing.
- **Read-only automated briefings & person-clicked dashboard actions** - The scheduled `daily-briefing` agent never calls Gmail or Calendar mutation tools directly; it only attaches interactive A2UI buttons. Direct human-clicked dashboard triage routes (`POST /apps/google/gmail/modify` and `POST /apps/google/gmail/trash`) are exposed as UI page routes protected by the same reverse-proxy / forward-auth boundary as `#/google` (matching `@quack/schedules`), while agent-initiated writes stay credentialed and approval-gated.
- **No outbound send or RSVP tools** - `@quack/google` exposes draft creation, inbox triage, and personal calendar CRUD (`sendUpdates=none` on create, update, and delete). It omits email sending, RSVP, and external calendar attendees.
- **Prompt-injection fencing** - Email search snippets and full message bodies are wrapped in untrusted-content markers so the model treats external email text as data.

## Prerequisites

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable **Gmail API** and **Google Calendar API** under **APIs & Services → Library**.
3. Configure the **OAuth consent screen** under **Google Auth Platform → Branding / Audience**.
4. Set publishing status to **In production** (you do not need Google verification for personal use up to 100 grants; leaving the app in **Testing** causes Google to expire refresh tokens every 7 days).
5. Create an **OAuth client ID** of type **Web application** under **APIs & Services → Credentials**.
6. Add your exact Authorized Redirect URI:

```text
https://<your-quack-host>/apps/google/auth/callback
```

6. Copy the generated Client ID and Client Secret.

> Note: Google displays an "unverified app" interstitial during consent when an unverified app is in production mode. Choose **Advanced → Go to `<app>`** for your own accounts.

### Scopes requested

`@quack/google` requests these least-privilege OAuth scopes (defined in `packages/google/src/oauth.ts`):

- `https://www.googleapis.com/auth/userinfo.email` - Identifies each connected Google account by email address.
- `https://www.googleapis.com/auth/gmail.modify` - Covers search, read, drafts, labels, and Trash while withholding permanent message deletion.
- `https://www.googleapis.com/auth/calendar.events` - Reads and edits events without calendar deletion or sharing changes.
- `https://www.googleapis.com/auth/calendar.calendarlist.readonly` - Lists the account's calendars.
- `https://www.googleapis.com/auth/calendar.freebusy` - Checks busy intervals across calendars.

## Step 1: Enable the extension in `deployment.json`

Add `google` under `extensions` in your deployment configuration file. Set `publicBaseUrl` so Quack constructs the exact OAuth callback URI behind reverse proxies:

```json
{
  "extensions": {
    "google": {
      "settings": {
        "publicBaseUrl": "https://quack.example.com"
      }
    }
  }
}
```

Available settings in `extensions.google.settings` (validated by `packages/google/src/settings.ts`):

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| `publicBaseUrl` | No | *(inferred from request headers)* | Public base URL of Quack (including any path prefix such as `/v1`); used to build the OAuth callback URL and post-login redirect. |
| `redirectUri` | No | `${publicBaseUrl}/apps/google/auth/callback` | Explicit OAuth callback URI override (also configurable via `GOOGLE_REDIRECT_URI`). |
| `clientIdEnv` | No | `GOOGLE_CLIENT_ID` | Environment variable name holding the OAuth client ID. |
| `clientSecretEnv` | No | `GOOGLE_CLIENT_SECRET` | Environment variable name holding the OAuth client secret. |

## Step 2: Provide OAuth environment variables

Set the OAuth credentials in the distributor environment (for Docker Compose, add them to your `.env` file and pass them to `quack-v1`):

```bash
GOOGLE_CLIENT_ID=1234567890-abcdef.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-your-client-secret
```

Restart the distributor after updating environment variables. If either variable is missing, Quack still boots cleanly and displays a setup card with the expected redirect URI on `#/google`.

## Step 3: Connect one or more Google accounts

1. Open Quack in your browser and navigate to **Google** (`#/google`).
2. Click **Connect account**.
3. Select the Google account you want to connect and approve the requested scopes.
4. Repeat **Connect account** for each additional personal or work account.
5. Use the row action menu (`⋯`) on any connected account to set a short nickname (for example, `personal` or `work`), switch the default account, reconnect an expired token, or disconnect and revoke the refresh token.

## Using Google tools in Quack

Both the Home assistant (`agents/quack`) and the scheduled briefing agent (`agents/daily-briefing`) include `@quack/google`.

### Multi-account behavior

- **Read tools** - Omit `account` to fan out across all connected accounts (results are tagged with each account email and sorted chronologically across time zones), or pass an email address or nickname to scope to one account.
- **Write tools** - When one account is connected, Quack uses it automatically. When multiple accounts are connected, the agent must specify `account` (email or nickname); Quack resolves nicknames to the concrete email address on the approval card before opening it.

### Tool reference

| Tool | Approval required | Behavior |
| --- | --- | --- |
| `google_accounts` | No | Lists connected accounts, nicknames, default flag, and any connection errors. |
| `gmail_search` | No | Searches Gmail using standard Gmail query syntax (`is:unread newer_than:2d`, `from:alice`); fans out across all accounts when `account` is omitted. |
| `gmail_read` | No | Reads a full Gmail message or thread by `messageId` or `threadId`. |
| `gmail_list_labels` | No | Lists Gmail labels for one or all connected accounts. |
| `calendar_list` | No | Lists calendars for one or all connected accounts. |
| `calendar_events` | No | Lists calendar events in a time window, merged chronologically across accounts. |
| `calendar_freebusy` | No | Checks busy intervals across calendars in a time window. |
| `render_ui` | No | Validates and seals an interactive A2UI v1.0 dashboard (`a2ui.surface` artifact) rendered in the session and pinned on `#/google` for `briefing:daily`. |
| `gmail_create_draft` | Yes | Saves a Gmail draft in the target account. |
| `gmail_modify_labels` | Yes | Adds or removes labels on a message or thread (for example, removing `INBOX` to archive or `UNREAD` to mark read). |
| `gmail_trash` | Yes | Moves a message or thread to Gmail Trash (recoverable for 30 days). |
| `calendar_create_event` | Yes | Creates a personal calendar event (`sendUpdates=none`). |
| `calendar_update_event` | Yes | Updates fields on an existing calendar event (`sendUpdates=none`). |
| `calendar_delete_event` | Yes | Deletes a calendar event (`sendUpdates=none`). |

## Verification

- **Check app status** - Run `quack app google /status` and confirm `"configured": true` and every connected account appears under `"accounts"` with `"lastError": null`.
- **Check read fan-out** - Ask Quack in Home: `"What is on my calendar for the next 3 days?"` and confirm events appear from all connected accounts.
- **Check approval gate** - Ask Quack to create a test Gmail draft and confirm an approval card appears showing the resolved account email before anything is written to Gmail.

## Troubleshooting

See [Troubleshooting — Google OAuth and Gmail/Calendar](../operations/troubleshooting.md#google-oauth-and-gmailcalendar) for `redirect_uri_mismatch`, `invalid_grant`, and 503 setup errors.
