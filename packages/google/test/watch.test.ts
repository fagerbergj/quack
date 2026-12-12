import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { checkedSettings, inProcessFetch, type AppContext, type DomainEvent } from '@quack/sdk';
import { createGoogleApp } from '../src/app.ts';
import { openGoogleDb } from '../src/db.ts';
import { settingsProblems, type GoogleSettings } from '../src/settings.ts';
import { createGoogleWatcher } from '../src/watch.ts';

const cleanups: Array<() => void> = [];
after(() => { for (const fn of cleanups.reverse()) fn(); });

test('google settings validate pollIntervalMs and calendarLookaheadMin', () => {
  assert.deepEqual(checkedSettings<GoogleSettings>('google', { pollIntervalMs: 300_000, calendarLookaheadMin: 15 }, settingsProblems), { pollIntervalMs: 300_000, calendarLookaheadMin: 15 });
  assert.throws(() => checkedSettings('google', { pollIntervalMs: -1 }, settingsProblems), /pollIntervalMs/);
  assert.throws(() => checkedSettings('google', { calendarLookaheadMin: 0 }, settingsProblems), /calendarLookaheadMin/);
  assert.throws(() => checkedSettings('google', { calendarLookaheadMin: 2000 }, settingsProblems), /calendarLookaheadMin/);
});

test('Google watcher seeds existing inbox silently, emits new emails once, and emits upcoming calendar events once', async () => {
  const db = openGoogleDb(':memory:');
  cleanups.push(() => db.close());
  db.upsertAccount({ email: 'me@example.com', label: 'personal', refreshToken: 'rt', scopes: ['gmail'], connectedAt: 1000 });

  let nowMs = Date.parse('2026-12-12T10:00:00Z');
  const inbox = [
    { account: 'me@example.com', id: 'm-old', threadId: 't-old', from: 'old@example.com', to: 'me@example.com', subject: 'Old', date: 'Fri', snippet: 'old', labelIds: ['INBOX'], unread: false },
  ];
  const calEvents = [
    { account: 'me@example.com', calendarId: 'primary', id: 'ev-1', summary: 'Standup', start: '2026-12-12T10:15:00Z', end: '2026-12-12T10:30:00Z', allDay: false, status: 'confirmed', attendees: [{ email: 'a@b.com' }] },
    { account: 'me@example.com', calendarId: 'primary', id: 'ev-cancelled', summary: 'Cancelled', start: '2026-12-12T10:10:00Z', end: '2026-12-12T10:20:00Z', allDay: false, status: 'cancelled', attendees: [] },
    { account: 'me@example.com', calendarId: 'primary', id: 'ev-allday', summary: 'Holiday', start: '2026-12-12', end: '2026-12-13', allDay: true, status: 'confirmed', attendees: [] },
    { account: 'me@example.com', calendarId: 'primary', id: 'ev-later', summary: 'Afternoon', start: '2026-12-12T14:00:00Z', end: '2026-12-12T15:00:00Z', allDay: false, status: 'confirmed', attendees: [] },
  ];

  const emitted: DomainEvent[] = [];
  const watcher = createGoogleWatcher({
    db,
    gmail: { search: async () => [...inbox] },
    calendar: { listEvents: async () => [...calEvents] },
    emit: (ev) => emitted.push(ev),
    now: () => nowMs,
    lookaheadMin: 30,
  });

  // First sync seeds existing inbox without emitting old emails, while emitting the 1 upcoming non-cancelled timed meeting.
  const first = await watcher.sync();
  assert.deepEqual(first, { accounts: 1, emails: 0, calendarEvents: 1 });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.type, 'google.calendar.event_upcoming');
  assert.equal(emitted[0]!.trust, 'private');
  assert.equal(emitted[0]!.data.summary, 'Standup');
  assert.equal(emitted[0]!.data.minutesUntilStart, 15);

  // Second sync with a new inbox message emits only the new email and does not re-emit Standup.
  nowMs = Date.parse('2026-12-12T10:05:00Z');
  inbox.unshift({ account: 'me@example.com', id: 'm-new', threadId: 't-new', from: 'boss@example.com', to: 'me@example.com', subject: 'Urgent review', date: 'Sat', snippet: 'Please check', labelIds: ['INBOX', 'UNREAD'], unread: true });
  const second = await watcher.sync();
  assert.deepEqual(second, { accounts: 1, emails: 1, calendarEvents: 0 });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1]!.type, 'google.email.received');
  assert.equal(emitted[1]!.trust, 'private');
  assert.equal(emitted[1]!.id, 'google:email:me@example.com:m-new');
  assert.equal(emitted[1]!.data.subject, 'Urgent review');
  assert.equal(emitted[1]!.data.accountLabel, 'personal');

  // Repeat sync emits nothing.
  const third = await watcher.sync();
  assert.deepEqual(third, { accounts: 1, emails: 0, calendarEvents: 0 });
});

test('POST /sync and background timer run the watcher without real timers', async () => {
  const emitted: DomainEvent[] = [];
  let timerFn: (() => void) | undefined;
  let cleared = false;
  const ctx: AppContext = {
    settings: { pollIntervalMs: 60_000 },
    dbPath: ':memory:',
    distributorUrl: 'http://d',
    fetch: async () => new Response('{}'),
    peerFetch: () => async () => new Response('{}'),
    deployment: {},
    env: {},
    subscribe: () => () => {},
    emit: (ev) => emitted.push(ev),
  };
  const app = createGoogleApp(ctx, {
    setTimer: (fn) => {
      timerFn = fn;
      return () => { cleared = true; };
    },
  });
  cleanups.push(() => { void app.stop?.(); });
  await app.start?.();
  assert.ok(timerFn, 'poll timer registered');
  const req = inProcessFetch((req, res) => app.handle(req, res));
  const res = await req('http://google.local/sync', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { accounts: 0, emails: 0, calendarEvents: 0 });
  await app.stop?.();
  assert.equal(cleared, true);
  assert.equal(emitted.length, 0);
});

test('OAuth callback emits google.account.connected with private trust', async () => {
  const emitted: DomainEvent[] = [];
  const ctx: AppContext = {
    settings: { publicBaseUrl: 'https://quack.example.com' },
    dbPath: ':memory:',
    distributorUrl: 'http://d',
    fetch: async () => new Response('{}'),
    peerFetch: () => async () => new Response('{}'),
    deployment: {},
    env: { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec' },
    subscribe: () => () => {},
    emit: (ev) => emitted.push(ev),
  };
  const app = createGoogleApp(ctx, {
    now: () => 1_700_000_000_000,
    randomState: () => 'st-1',
    googleFetch: async (url) => {
      if (typeof url === 'string' && url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'email' }), { status: 200 });
      }
      return new Response(JSON.stringify({ email: 'me@example.com' }), { status: 200 });
    },
  });
  cleanups.push(() => { void app.stop?.(); });
  const req = inProcessFetch((r, s) => app.handle(r, s));
  assert.equal((await req('http://google.local/auth/start')).status, 302);
  assert.equal((await req('http://google.local/auth/callback?state=st-1&code=abc')).status, 302);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.type, 'google.account.connected');
  assert.equal(emitted[0]!.trust, 'private');
  assert.equal(emitted[0]!.data.account, 'me@example.com');
});
