import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { nextFrame, type WsFrame } from '../../session/test/ws-helpers.ts';
import { openCatalog, type Catalog } from '@quack/catalog';
import { AgentError, createDistributor, openOutbox, processDriver, sessionHost, type HostDriver, type Launch, type Outbox } from '../src/index.ts';
import { PERSON, PROXY_SECRET } from './fixtures/proxy.ts';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const KEY = 'research:stopped';
const echo = (dataDir: string) => processDriver({ command: [process.execPath, fileURLToPath(new URL('./fixtures/echo-session.ts', import.meta.url))], dataDir, defaultAgent: '' });
const never: Launch = () => new Promise(() => {});
const input = (text: string, requestId: string, extra: object = {}) => JSON.stringify({ type: 'input', input: text, requestId, ...extra });
const texts = (frame: { items: Array<{ text: string }> }) => frame.items.map((i) => i.text);

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

let stoppedTemplate: Promise<string> | undefined;
// A session with one answered run on disk and no process, copied from a single seeded template per file.
async function stoppedSession() {
  if (!stoppedTemplate) {
    stoppedTemplate = (async () => {
      const dir = await tempDir('quack-starting-tpl-');
      const driver = echo(dir);
      const url = await driver.ensure(KEY);
      const res = await fetch(`${url}/invocations`, { method: 'POST', headers: { authorization: `Bearer ${driver.credential(KEY)}`, 'content-type': 'application/json' }, body: JSON.stringify({ input: 'first', wait: true }) });
      assert.equal(res.status, 200);
      await driver.stop(KEY);
      return dir;
    })().catch((err) => { stoppedTemplate = undefined; throw err; });
  }
  const dataDir = await tempDir('quack-starting-');
  await cp(await stoppedTemplate, dataDir, { recursive: true });
  return dataDir;
}

// Timers are collected, never run on their own: a test fires a retry when it means to, after moving `clock` if it wants time to pass.
// Ignore the distributor's boot-time idle sweep timer so `o.timers` holds only session/outbox retry timers.
async function serve(driver: HostDriver, o: { timers?: Array<() => void>; outbox?: Outbox; clock?: { now: number }; catalog?: Catalog } = {}) {
  let booted = false;
  const server = createDistributor(driver, { idleMs: 60_000, proxySecret: PROXY_SECRET, outbox: o.outbox, catalog: o.catalog, now: o.clock && (() => o.clock!.now), setTimer: (fn) => (booted && o.timers?.push(fn), () => {}) }).listen(0);
  booted = true;
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `${base.replace('http', 'ws')}/sessions/${encodeURIComponent(KEY)}/ws`;
  const pages: WebSocket[] = [];
  const page = () => {
    const ws = new WebSocket(url);
    pages.push(ws);
    return ws;
  };
  const close = async () => {
    pages.forEach((p) => p.close());
    await Promise.all(driver.running().map((k) => driver.stop(k)));
    await new Promise((r) => server.close(r));
  };
  return { page, close, base };
}

// A stand-in session that records each input and answers only when the test says so; `release` holds launch until queued inputs are in the outbox.
async function standIn() {
  const http = createServer().listen(0);
  await new Promise((r) => http.once('listening', r));
  const wss = new WebSocketServer({ server: http });
  const inputs: Array<{ ws: ServerSocket; requestId: string }> = [];
  let arrived = () => {};
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  wss.on('connection', (s) => s.on('message', (d) => {
    const raw = Buffer.isBuffer(d) ? d.toString('utf8') : Array.isArray(d) ? Buffer.concat(d).toString('utf8') : Buffer.from(d).toString('utf8');
    const frame = JSON.parse(raw) as { type?: string; requestId?: string };
    if (frame.type === 'input') { inputs.push({ ws: s, requestId: frame.requestId! }); arrived(); }
  }));
  const launch: Launch = async () => (await gate, { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, token: 't', stop: async () => {}, onExit: () => {} });
  const next = () => new Promise<void>((r) => (arrived = r));
  const close = async () => (release(), wss.close(), await new Promise((r) => http.close(r)));
  return { launch, inputs, next, release, close };
}

// Waits for the outbox's async I/O turns to satisfy `done` without silently exiting early under CI load.
async function settled(done: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; !done(); i++) {
    assert.ok(Date.now() < deadline, 'timed out waiting for outbox condition to settle');
    await new Promise((r) => (i < 16 ? setImmediate(r) : setTimeout(r, 5)));
  }
}

async function drain() {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
}

// Collects a page's transcript text across view frames, which carry items only when they change.
function transcript(ws: WebSocket) {
  let items = '';
  return (word: string) => nextFrame(ws, (f) => f.type === 'view' && ((items = f.items ? JSON.stringify(f.items) : items), items.includes(`echo: ${word}`) && !f.live.run)).then(() => items.match(/echo: \w+/g));
}

test('a page on a stopped session opens on its recorded frames while the process has not started', async () => {
  const dataDir = await stoppedSession();
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, never));
  const ws = page();
  const seen: Record<string, WsFrame> = {};
  try {
    await nextFrame(ws, (f) => ((seen[f.type] = f), ['view', 'queued', 'standing', 'artifacts'].every((t) => t in seen)));
    assert.match(JSON.stringify(seen.view.items), /echo: first/);
    assert.deepEqual(seen.queued.items, []);
    assert.deepEqual(seen.standing, { type: 'standing', questions: [], failures: [], approvals: [] });
    assert.deepEqual(seen.artifacts.artifacts, []);
  } finally {
    await close();
  }
});

test('sends to a stopped session are accepted and queued at once, then each is delivered once, in order', async () => {
  const dataDir = await stoppedSession();
  const driver = echo(dataDir);
  const { page, close } = await serve(driver);
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const queued = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 2);
    ws.send(input('second', 'r-2'));
    ws.send(input('third', 'r-3', { whenBusy: 'followUp' }));
    assert.deepEqual(texts(await queued), ['second', 'third']);
    const answered = transcript(ws);
    await answered('third');
    assert.deepEqual(driver.running(), [KEY]);
    // Once the queue is delivered the page talks to the process itself.
    ws.send(input('fourth', 'r-4'));
    assert.deepEqual(await answered('fourth'), ['echo: first', 'echo: second', 'echo: third', 'echo: fourth']);
  } finally {
    await close();
  }
});

test('a session that cannot start keeps a queued send beside the error for every page, and retries', async () => {
  const dataDir = await stoppedSession();
  let launches = 0;
  const failing: Launch = async () => { launches++; throw new Error('no capacity'); };
  const timers: Array<() => void> = [];
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, failing), { timers });
  const ws = page();
  try {
    assert.match((await nextFrame(ws, (f) => f.type === 'error')).error, /did not start: no capacity; retrying/);
    const accepted = nextFrame(ws, (f) => f.type === 'accepted' && f.requestId === 'r-1');
    ws.send(input('are you there', 'r-1'));
    await accepted;
    const failed = nextFrame(ws, (f) => f.type === 'error' && /queued messages are kept/.test(f.error));
    timers.splice(0).forEach((fire) => fire());
    assert.match((await failed).error, /no capacity; your queued messages are kept; retrying/);
    assert.ok(launches >= 2, 'the retry started it again');
    // A reload, or another device, sees what is waiting.
    const other = page();
    assert.deepEqual(texts(await nextFrame(other, (f) => f.type === 'queued')), ['are you there']);
  } finally {
    await close();
  }
});

test('queued sends outlive the distributor: the next one delivers them as it starts', async () => {
  const dataDir = await stoppedSession();
  const path = join(await tempDir('quack-outbox-'), 'outbox.sqlite');
  const first = await serve(sessionHost({ dataDir, defaultAgent: '' }, never), { outbox: openOutbox(path) });
  const ws = first.page();
  await nextFrame(ws, (f) => f.type === 'view');
  const accepted = nextFrame(ws, (f) => f.type === 'accepted');
  ws.send(input('still there', 'r-1'));
  await accepted;
  await first.close();

  const driver = echo(dataDir);
  const second = await serve(driver, { outbox: openOutbox(path) });
  try {
    assert.deepEqual(await transcript(second.page())('still'), ['echo: first', 'echo: still']);
  } finally {
    await second.close();
  }
});

test('a queued send is withdrawn before delivery; Send now keeps it queued with a note; an over-limit send is refused', async () => {
  const dataDir = await stoppedSession();
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, never), { outbox: openOutbox(':memory:', { inputs: 2, bytes: 1 << 20 }) });
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const two = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 2);
    ws.send(input('keep', 'r-1'));
    ws.send(input('drop', 'r-2'));
    const [, drop] = (await two).items;
    const over = nextFrame(ws, (f) => f.type === 'error' && f.requestId === 'r-3');
    ws.send(input('too many', 'r-3'));
    assert.match((await over).error, /at most 2 messages/);
    const note = nextFrame(ws, (f) => f.type === 'error' && !f.requestId);
    ws.send(JSON.stringify({ type: 'steer', id: drop.id }));
    assert.match((await note).error, /as soon as it starts/);
    const one = nextFrame(ws, (f) => f.type === 'queued');
    ws.send(JSON.stringify({ type: 'withdraw', id: drop.id }));
    assert.deepEqual(texts(await one), ['keep']);
  } finally {
    await close();
  }
});

test('a withdraw that races delivery is refused, and the row leaves every page once the session takes it', async () => {
  const dataDir = await stoppedSession();
  const fake = await standIn();
  const { inputs } = fake;
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, fake.launch));
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const sent = fake.next();
    const shown = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 1);
    ws.send(input('on its way', 'r-1'));
    const [row] = (await shown).items;
    fake.release();
    await sent;
    const refused = nextFrame(ws, (f) => f.type === 'error');
    ws.send(JSON.stringify({ type: 'withdraw', id: row.id }));
    assert.match((await refused).error, /already on its way/);
    const gone = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 0);
    inputs[0]!.ws.send(JSON.stringify({ type: 'accepted', requestId: 'r-1' }));
    await gone;
    assert.equal(inputs.length, 1, 'delivered once');
  } finally {
    await close();
    await fake.close();
  }
});

test('a queued send the session declines leaves the queue with its reason, naming the message', async () => {
  const dataDir = await stoppedSession();
  const fake = await standIn();
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, fake.launch));
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const sent = fake.next();
    const accepted = nextFrame(ws, (f) => f.type === 'accepted');
    ws.send(input('plan the trip', 'r-1'));
    await accepted;
    fake.release();
    await sent;
    const told = nextFrame(ws, (f) => f.type === 'error');
    const gone = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 0);
    fake.inputs[0]!.ws.send(JSON.stringify({ type: 'accepted', requestId: 'r-1', status: 'unanswered', reason: 'the run was stopped' }));
    assert.equal((await told).error, 'Couldn\'t send "plan the trip": the run was stopped');
    await gone;
  } finally {
    await close();
    await fake.close();
  }
});

test('a delete discards the queued sends and nothing starts the session again', async () => {
  const dataDir = await stoppedSession();
  let launches = 0;
  const failing: Launch = async () => { launches++; throw new Error('no capacity'); };
  const catalog = openCatalog({ dataDir: await tempDir('quack-starting-catalog-') });
  await catalog.publish(KEY, [{ seq: 1, id: `session:${KEY}`, at: 1, type: 'session.created', data: { agent: 'quack', createdAt: 1 } }]);
  const outbox = openOutbox(':memory:');
  const timers: Array<() => void> = [];
  const { page, close, base } = await serve(sessionHost({ dataDir, defaultAgent: '' }, failing), { outbox, catalog, timers });
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const accepted = nextFrame(ws, (f) => f.type === 'accepted');
    ws.send(input('never mind', 'r-1'));
    await accepted;
    const res = await fetch(`${base}/sessions/${encodeURIComponent(KEY)}`, { method: 'DELETE', headers: PERSON });
    assert.equal(res.status, 200);
    assert.deepEqual(outbox.rows(KEY), []);
    const before = launches;
    timers.splice(0).forEach((fire) => fire());
    await drain();
    assert.equal(launches, before, 'no start for a deleted session');
  } finally {
    await close();
    await catalog.close();
  }
});

test('queued sends for a session that is gone are dropped at boot without starting anything', async () => {
  const outbox = openOutbox(':memory:');
  outbox.add(KEY, { requestId: 'r-1', frame: input('hello', 'r-1'), text: 'hello' });
  let launches = 0;
  const counted: Launch = async () => { launches++; throw new Error('unexpected start'); };
  const { close } = await serve(sessionHost({ dataDir: await tempDir('quack-starting-empty-'), defaultAgent: '' }, counted), { outbox });
  try {
    await settled(() => outbox.rows(KEY).length === 0);
    assert.deepEqual(outbox.rows(KEY), []);
    assert.equal(launches, 0);
  } finally {
    await close();
  }
});

test('a session that can never start marks its queued sends failed at once, and Retry tries again', async () => {
  const dataDir = await stoppedSession();
  let launches = 0;
  const uninstalled: Launch = async () => { launches++; throw new AgentError(409, 'agent quack is no longer installed'); };
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, uninstalled));
  const ws = page();
  try {
    assert.match((await nextFrame(ws, (f) => f.type === 'error')).error, /cannot start: agent quack is no longer installed/);
    const failed = nextFrame(ws, (f) => f.type === 'queued' && f.items[0]?.failed);
    ws.send(input('hello', 'r-1'));
    const [row] = (await failed).items;
    assert.equal(row.failed, 'agent quack is no longer installed');
    const before = launches;
    const again = nextFrame(ws, (f) => f.type === 'queued' && f.items[0]?.failed);
    ws.send(JSON.stringify({ type: 'steer', id: row.id }));
    await again;
    assert.equal(launches, before + 1, 'Retry started it again');
  } finally {
    await close();
  }
});

test('after 30 minutes of failed starts the queued sends are marked failed, and Discard drops one', async () => {
  const dataDir = await stoppedSession();
  let launches = 0;
  // Async failure ensures both page connect and outbox flush can overlap on sessionHost.ensure without racing timer setup.
  const failing: Launch = async () => {
    launches++;
    await new Promise((r) => setImmediate(r));
    throw new Error('no capacity');
  };
  const clock = { now: 1_000_000 };
  const timers: Array<() => void> = [];
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, failing), { timers, clock });
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'error');
    const accepted = nextFrame(ws, (f) => f.type === 'accepted');
    ws.send(input('hello', 'r-1'));
    await accepted;
    // Wait until both the page's connect() retry and the outbox's retry() have settled and registered their timers.
    await settled(() => timers.length >= 2);
    const afterFirstRound = launches;
    clock.now += 29 * 60_000;
    timers.splice(0).forEach((fire) => fire());
    await settled(() => launches > afterFirstRound && timers.length >= 2);
    clock.now += 2 * 60_000;
    const failed = nextFrame(ws, (f) => f.type === 'queued' && f.items[0]?.failed);
    timers.splice(0).forEach((fire) => fire());
    const [row] = (await failed).items;
    assert.equal(row.failed, 'no capacity');
    const gone = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 0);
    ws.send(JSON.stringify({ type: 'withdraw', id: row.id }));
    await gone;
  } finally {
    await close();
  }
});

test('reads sent before the session answers are capped; the oldest go, with one note', async () => {
  const dataDir = await stoppedSession();
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, never));
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const errors: string[] = [];
    ws.addEventListener('message', (ev) => { const f = JSON.parse(String(ev.data)); if (f.type === 'error') errors.push(f.error); });
    const note = nextFrame(ws, (f) => f.type === 'error');
    for (let i = 0; i < 40; i++) ws.send(JSON.stringify({ type: 'earlier' }));
    assert.match((await note).error, /Earlier requests were dropped/);
    const echoed = nextFrame(ws, (f) => f.type === 'error' && f.requestId === 'bad');
    ws.send(JSON.stringify({ type: 'nonsense', requestId: 'bad' }));
    await echoed;
    assert.equal(errors.filter((e) => /dropped/.test(e)).length, 1);
  } finally {
    await close();
  }
});

test('withdraw_all clears queued outbox rows and steer_all retries failed ones', async () => {
  const dataDir = await stoppedSession();
  const { page, close } = await serve(sessionHost({ dataDir, defaultAgent: '' }, never));
  const ws = page();
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const two = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 2);
    ws.send(input('one', 'r-1'));
    ws.send(input('two', 'r-2'));
    await two;
    const empty = nextFrame(ws, (f) => f.type === 'queued' && f.items.length === 0);
    ws.send(JSON.stringify({ type: 'withdraw_all' }));
    await empty;
  } finally {
    await close();
  }

  let launches = 0;
  const uninstalled: Launch = async () => { launches++; throw new AgentError(409, 'agent quack is no longer installed'); };
  const s2 = await serve(sessionHost({ dataDir, defaultAgent: '' }, uninstalled));
  const ws2 = s2.page();
  try {
    await nextFrame(ws2, (f) => f.type === 'error');
    const failed = nextFrame(ws2, (f) => f.type === 'queued' && f.items.length === 2 && f.items.every((i) => i.failed));
    ws2.send(input('retry-1', 'r-3'));
    ws2.send(input('retry-2', 'r-4'));
    await failed;
    const before = launches;
    const retried = nextFrame(ws2, (f) => f.type === 'queued' && f.items.length === 2 && f.items.every((i) => i.failed));
    ws2.send(JSON.stringify({ type: 'steer_all' }));
    await retried;
    assert.equal(launches, before + 1, 'steer_all retried failed outbox rows');
  } finally {
    await s2.close();
  }
});
