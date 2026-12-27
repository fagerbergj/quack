import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import type { LoopEvent } from '@quack/sdk';
import { appClient, createFakeClock, jsonRes, tempDirs } from '@quack/sdk/testing';
import { homeApp } from '../src/notices.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const ended = (id: string, outcome: 'succeeded' | 'failed', failedSteps: Array<{ step: string; error: string }> = []): LoopEvent =>
  ({ seq: 9, id, at: 0, type: 'run.ended', data: { run: 1, outcome, failedSteps } });

function home(dbPath?: string, now: () => number = () => 0, onPost?: () => Response) {
  const path = dbPath ?? join(dirs.make('quack-home-app-'), 'home.sqlite');
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === 'POST') return sent.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') }), onPost ? onPost() : jsonRes({ submissionId: '1', status: 'placed' });
    if (url.includes('/artifacts')) return jsonRes({ artifacts: [{ kind: 'sleeper.waivers', version: 2, summary: 'Add Puka Nacua, drop a kicker' }] });
    return jsonRes({ sessions: [{ title: 'Waivers week 9' }] });
  };
  let listener: ((session: string, event: LoopEvent) => void) | undefined;
  const app = homeApp({ dbPath: path, distributorUrl: 'http://d', fetch, subscribe: (on) => ((listener = on), () => (listener = undefined)) }, now);
  const api = appClient(app);
  return { app, api, sent, started: (key: string) => api.post('/started', { key }), path, hear: (session: string, e: LoopEvent) => listener!(session, e) };
}

test('/started answers 400 for a key outside the session-key grammar or one that is not a string', async () => {
  const h = home();
  for (const key of ['', 'a b', 'a'.repeat(201), 'k?x']) assert.equal((await h.started(key)).status, 400, key);
  assert.equal((await h.api.post('/started', { key: 7 })).status, 400);
  assert.equal((await h.started('a'.repeat(200))).status, 200);
});

test("a Home-started session's run end sends home:main one follow-up with the outcome, the newest result's summary and the link", async () => {
  const h = home();
  assert.equal((await h.started('sleeper-waivers:w9')).status, 200);
  h.hear('sleeper-waivers:w9', ended('e1', 'succeeded'));
  h.hear('sleeper-waivers:w9', ended('e1', 'succeeded'));
  await h.app.stop!();
  assert.equal(h.sent.length, 1, 'a redelivered event is one notice');
  const [{ url, body }] = h.sent;
  assert.deepEqual([url, body.whenBusy], ['http://d/sessions/home%3Amain/invocations?agent=quack', 'followUp']);
  assert.match(String(body.input), /Waivers week 9 \(key sleeper-waivers:w9\), succeeded/);
  assert.match(String(body.input), /sleeper\.waivers v2: Add Puka Nacua, drop a kicker/);
  assert.match(String(body.input), /#\/s\/sleeper-waivers%3Aw9/);
});

test('a session Home did not start sends nothing, and other event types are ignored', async () => {
  const h = home();
  await h.started('research:a');
  h.hear('github:fagerbergj/quack#1', ended('e1', 'succeeded'));
  h.hear('research:a', { seq: 1, id: 'r', at: 0, type: 'run.started', data: { run: 1 } });
  await h.app.stop!();
  assert.deepEqual(h.sent, []);
});

test('a failed run says failed and where', async () => {
  const h = home();
  await h.started('research:b');
  h.hear('research:b', ended('e2', 'failed', [{ step: 'search', error: 'model unreachable' }]));
  await h.app.stop!();
  assert.match(String(h.sent[0]?.body.input), /, failed\.\nFailed at search: model unreachable/);
});

test('a notice already sent is not sent again after a restart redelivers its event', async () => {
  const first = home();
  await first.started('research:c');
  first.hear('research:c', ended('e3', 'succeeded'));
  await first.app.stop!();
  const second = home(first.path);
  second.hear('research:c', ended('e3', 'succeeded'));
  await second.app.stop!();
  assert.equal(first.sent.length + second.sent.length, 1);
});

const DAY = 86_400_000;
const rows = (path: string, table: string) => {
  const db = new DatabaseSync(path);
  try { return (db.prepare(`SELECT * FROM ${table}`).all() as Array<{ key?: string; id?: string }>).map((r) => r.key ?? r.id); } finally { db.close(); }
};

test('a sent notice is pruned after 30 days and a started key after 90 idle days, but a key with a recent run stays', async () => {
  const clock = createFakeClock(1_000);
  const first = home(undefined, clock.now);
  for (const k of ['research:old', 'research:live']) await first.started(k);
  first.hear('research:old', ended('e1', 'succeeded'));
  await first.app.stop!();
  clock.advance(60 * DAY);
  const second = home(first.path, clock.now);
  second.hear('research:live', ended('e2', 'succeeded'));
  await second.app.stop!();
  assert.deepEqual(rows(first.path, 'notices').sort((a, b) => (a ?? '').localeCompare(b ?? '')), ['research:live\ne2']);
  clock.advance(40 * DAY);
  const third = home(first.path, clock.now);
  void third.app.start!();
  await third.app.stop!();
  assert.deepEqual([rows(first.path, 'started'), rows(first.path, 'notices')], [['research:live'], []]);
});

test('a run.ended event arriving as a drain pass finishes is not stranded', async () => {
  const h = home();
  await h.started('research:race');
  void h.app.start!();
  h.hear('research:race', ended('e1', 'succeeded'));
  await h.app.stop!();
  assert.deepEqual([h.sent.length, rows(h.path, 'notices').length], [1, 1]);
  const db = new DatabaseSync(h.path);
  try { assert.deepEqual(db.prepare('SELECT sent FROM notices').all().map((r) => (r as { sent: number }).sent), [1]); } finally { db.close(); }
});

test('a permanent 4xx on one notice does not head-of-line block later notices, and /started accepts query strings', async () => {
  let attempt = 0;
  const h = home(undefined, undefined, () => new Response(++attempt === 1 ? 'bad' : 'ok', { status: attempt === 1 ? 400 : 200 }));
  assert.equal((await h.api.post('/started?v=1', { key: 'research:a' })).status, 200);
  assert.equal((await h.api.post('/started', '{not-json')).status, 400);
  assert.equal((await h.api.post('/started', 'x'.repeat(1_048_577))).status, 413);
  await h.started('research:b');
  h.hear('research:a', ended('e1', 'succeeded'));
  h.hear('research:b', ended('e2', 'succeeded'));
  await h.app.stop!();
  assert.equal(attempt, 2);
});
