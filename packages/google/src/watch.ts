import type { AppContext, EventCatalogEntry } from '@quack/sdk';
import type { CalendarClient, CalendarEvent } from './calendar.ts';
import type { AccountRecord, GoogleDb } from './db.ts';
import type { GmailClient, MessageSummary } from './gmail.ts';

/** All domain event hooks emitted by `@quack/google`. */
export const GOOGLE_EMITS: readonly EventCatalogEntry[] = [
  { type: 'google.email.received', description: 'New email arrived in a connected Gmail inbox', fields: ['account', 'accountLabel', 'messageId', 'threadId', 'from', 'to', 'subject', 'snippet', 'labels', 'unread', 'date'] },
  { type: 'google.calendar.event_upcoming', description: 'Connected Google Calendar event starting soon', fields: ['account', 'accountLabel', 'calendarId', 'eventId', 'summary', 'location', 'description', 'start', 'end', 'allDay', 'minutesUntilStart', 'attendeesCount', 'htmlLink'] },
  { type: 'google.account.connected', description: 'Google OAuth account connected', fields: ['account', 'label'] },
];

export type GoogleWatcherDeps = {
  db: GoogleDb;
  gmail: Pick<GmailClient, 'search'>;
  calendar: Pick<CalendarClient, 'listEvents'>;
  emit?: AppContext['emit'];
  now?: () => number;
  lookaheadMin?: number;
};

export type GoogleSyncResult = { accounts: number; emails: number; calendarEvents: number };

const DEFAULT_LOOKAHEAD_MIN = 30;

function emitEmail(emit: AppContext['emit'], acct: AccountRecord, msg: MessageSummary, at: number) {
  emit?.({
    id: `google:email:${acct.email}:${msg.id}`,
    type: 'google.email.received',
    trust: 'private',
    at,
    data: {
      account: acct.email,
      accountLabel: acct.label,
      messageId: msg.id,
      threadId: msg.threadId,
      from: msg.from,
      to: msg.to,
      subject: msg.subject,
      snippet: msg.snippet,
      labels: msg.labelIds,
      unread: msg.unread,
      date: msg.date,
    },
  });
}

function emitCalendarEvent(emit: AppContext['emit'], acct: AccountRecord, ev: CalendarEvent, nowMs: number) {
  const startMs = Date.parse(ev.start);
  const minutesUntilStart = Number.isNaN(startMs) ? 0 : Math.max(0, Math.round((startMs - nowMs) / 60_000));
  emit?.({
    id: `google:cal:${acct.email}:${ev.id}:${ev.start}`,
    type: 'google.calendar.event_upcoming',
    trust: 'private',
    at: nowMs,
    data: {
      account: acct.email,
      accountLabel: acct.label,
      calendarId: ev.calendarId,
      eventId: ev.id,
      summary: ev.summary,
      location: ev.location ?? '',
      description: ev.description ?? '',
      start: ev.start,
      end: ev.end,
      allDay: ev.allDay,
      minutesUntilStart,
      attendeesCount: ev.attendees.length,
      htmlLink: ev.htmlLink ?? '',
    },
  });
}

async function syncAccountEmails(deps: GoogleWatcherDeps, acct: AccountRecord, nowMs: number): Promise<number> {
  const seedKey = `gmail:seeded:${acct.email}`;
  const seeded = deps.db.getWatchState(seedKey) === '1';
  const messages = await deps.gmail.search(acct.email, { labelIds: ['INBOX'], maxResults: 25 });
  if (!seeded) {
    for (const m of messages) deps.db.markSeenHook(`email:${acct.email}:${m.id}`, nowMs);
    deps.db.setWatchState(seedKey, '1', nowMs);
    return 0;
  }
  let emitted = 0;
  for (const m of messages) {
    const key = `email:${acct.email}:${m.id}`;
    if (deps.db.hasSeenHook(key)) continue;
    deps.db.markSeenHook(key, nowMs);
    emitEmail(deps.emit, acct, m, nowMs);
    emitted++;
  }
  return emitted;
}

async function syncAccountCalendar(deps: GoogleWatcherDeps, acct: AccountRecord, nowMs: number, lookaheadMs: number): Promise<number> {
  const timeMin = new Date(nowMs).toISOString();
  const timeMax = new Date(nowMs + lookaheadMs).toISOString();
  const events = await deps.calendar.listEvents(acct.email, { calendarId: 'primary', timeMin, timeMax, maxResults: 25 });
  let emitted = 0;
  for (const ev of events) {
    if (ev.status === 'cancelled' || ev.allDay) continue;
    const startMs = Date.parse(ev.start);
    if (Number.isNaN(startMs) || startMs < nowMs || startMs > nowMs + lookaheadMs) continue;
    const key = `cal:${acct.email}:${ev.calendarId}:${ev.id}:${ev.start}`;
    if (deps.db.hasSeenHook(key)) continue;
    deps.db.markSeenHook(key, nowMs);
    emitCalendarEvent(deps.emit, acct, ev, nowMs);
    emitted++;
  }
  return emitted;
}

/** Polls connected Gmail and Calendar accounts and emits deduplicated private domain events onto the shared event bus. */
export function createGoogleWatcher(deps: GoogleWatcherDeps) {
  const now = deps.now ?? Date.now;
  const lookaheadMs = (deps.lookaheadMin ?? DEFAULT_LOOKAHEAD_MIN) * 60_000;
  let running: Promise<GoogleSyncResult> | undefined;

  async function runSync(): Promise<GoogleSyncResult> {
    const accounts = deps.db.listAccounts();
    const nowMs = now();
    let emails = 0;
    let calendarEvents = 0;
    for (const acct of accounts) {
      emails += await syncAccountEmails(deps, acct, nowMs).catch((err) => {
        console.warn(`google: email watch failed for ${acct.email}: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
      });
      calendarEvents += await syncAccountCalendar(deps, acct, nowMs, lookaheadMs).catch((err) => {
        console.warn(`google: calendar watch failed for ${acct.email}: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
      });
    }
    deps.db.pruneSeenHooks();
    return { accounts: accounts.length, emails, calendarEvents };
  }

  return {
    sync(): Promise<GoogleSyncResult> {
      if (!running) running = runSync().finally(() => { running = undefined; });
      return running;
    },
  };
}
