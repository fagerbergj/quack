import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { defineExtension, defineTask, defineTool, type Extension } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { createCatalog, eventsRoute, fileJournal, sqliteCatalog } from '@quack/catalog';
import { Approvals, Artifacts, EVENT_MAX_BYTES, Questions, eventBytes, inProcessFetch, SessionTitle, setDefaultSessionTitle, type Question } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { currentEvents, LifecycleStream, readStream, revisions, runsIn, sessionFacts, startLifecycleSender } from '../src/index.ts';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<unknown>> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); dirs.cleanup(); });

const KEY = 'chat:lifecycle';
const facts = { agent: 'quack', version: 2, createdAt: Date.parse('2026-11-06T09:00:00Z') };
const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, at: 0 };

test('the stream is the documents at their latest revision, and only a change appends a revision', () => {
  const docs = {
    approvals: { items: { a1: { tool: 'merge', args: { pr: 1 }, requestedAt: 10, verdict: { decision: 'approve' as const, reason: null, by: { kind: 'person' as const, name: 'jason' }, at: 20 }, executing: false, done: true } } },
    questions: { items: { q1: { question: 'Which?', options: ['x'], evidence: null, askedAt: 30, answer: null, closed: true } } },
    artifacts: { kinds: { review: { versions: [{ kind: 'review', version: 1, hash: 'h', content: 'c', sealedAt: 40, verdict: null }] } } },
    runs: [{ n: 1, startedAt: 5, endedAt: 50, failedSteps: [], lastMessage: 'bye', cancelled: [] }], spend: { ...none, input: 3, cost: 0.5, at: 45 }, spentMicros: 0n,
  };
  const events = currentEvents('root-1', { ...facts, title: 'Hello' }, docs);
  assert.deepEqual(events.map((e) => `${e.type} ${e.id}`), [
    'session.created session:root-1', 'title.set title', 'run.started run:1:started', 'run.ended run:1:ended', 'state.changed state:run:1:idle',
    'ask.opened ask:open:a1', 'ask.resolved ask:resolve:a1', 'ask.opened ask:open:q1', 'ask.cancelled ask:cancel:q1', 'artifact.sealed artifact:review:1', 'spend.recorded spend',
  ]);
  assert.deepEqual(events.find((e) => e.type === 'ask.resolved')?.data, { id: 'a1', choice: 'approve', by: { kind: 'person', id: 'jason' } });
  assert.deepEqual(events.at(-1)?.data, { cost: { currencyCode: 'USD', amountMicros: '500000' }, tokens: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const stream = { events: [] as ReturnType<typeof revisions>, signatures: {} as Record<string, string>, acked: 0, runs: [] };
  const first = revisions(stream, events);
  assert.deepEqual(first.map((e) => e.seq), events.map((_, i) => i + 1));
  for (const e of first) { stream.events.push(e); stream.signatures[e.id] = JSON.stringify([e.type, e.at, e.data]); }
  assert.deepEqual(revisions(stream, events), [], 'nothing changed, nothing appended');
  docs.artifacts.kinds.review.versions[0]!.verdict = { passed: true } as never;
  (docs.artifacts.kinds.review.versions[0] as { links?: unknown[] }).links = [{ label: 'github', url: 'https://x/pr/1' }];
  docs.spend.cost = 0.25;
  const next = revisions(stream, currentEvents('root-1', { ...facts, title: 'Hello' }, { ...docs, spentMicros: 500000n }));
  assert.deepEqual(next.map((e) => [e.seq, e.type, e.data]), [[12, 'artifact.delivered', { kind: 'review', version: 1, where: 'github', link: 'https://x/pr/1', at: new Date(40).toISOString() }]],
    'a verdict is not core, so it appends nothing; a delivery does; a lower price never reports less spend');
  assert.deepEqual(events.find((e) => e.type === 'artifact.sealed')?.data, { kind: 'review', version: 1, hash: 'h', content: 'c', sealedAt: new Date(40).toISOString() }, 'the seal is the core deliverable only');
});

test('a title an extension set replaces the derived one under its change count; a standing session reports none', () => {
  const titled = (f: typeof facts & { title?: string; standing?: boolean }) => currentEvents('r', f, { runs: [], spend: none, spentMicros: 0n, title: { title: 'Sleeper schedule', changes: 2, at: 99 } })
    .filter((e) => e.type === 'title.set').map((e) => [e.id, e.at, e.data.title]);
  assert.deepEqual(titled({ ...facts, title: 'Define GET /schedule' }), [['title:2', new Date(99).toISOString(), 'Sleeper schedule']]);
  assert.deepEqual(titled({ ...facts, standing: true }), []);
});

test('an over-cap run end is cut with a marker until it fits; other events are left whole', () => {
  const huge = 'w'.repeat(EVENT_MAX_BYTES);
  const run = { n: 1, startedAt: 5, endedAt: 50, failedSteps: [{ step: 's', error: huge }], lastMessage: huge, cancelled: [] };
  const [, , ended] = revisions({ events: [], signatures: {}, acked: 0, runs: [] }, currentEvents('r', facts, { runs: [run], spend: none, spentMicros: 0n }));
  assert.equal(ended?.type, 'run.ended');
  assert.ok(eventBytes(ended!.id, ended!.type, ended!.data) <= EVENT_MAX_BYTES);
  const data = ended!.data as { lastMessage: string; failedSteps: Array<{ error: string }> };
  assert.ok(data.lastMessage.endsWith(' … [truncated]') || data.failedSteps[0]!.error.endsWith(' … [truncated]'));
});

type Setup = { hold?: Promise<void>; responses?: FauxResponseStep[]; extensions?: Extension[]; now?: () => Date };

async function harness(key = KEY, setup: Setup = {}) {
  const dir = dirs.make('quack-lifecycle-');
  await writeFile(join(dir, 'agent'), 'quack');
  await writeFile(join(dir, 'session-key'), key);
  await writeFile(join(dir, 'created'), String(facts.createdAt));
  const { session } = await fauxSession({
    dir,
    responses: setup.responses ?? [fauxAssistantMessage('All done here.'), fauxAssistantMessage('Second answer.')],
    extensions: setup.extensions,
    ...(setup.now && { now: setup.now }),
  });
  const store = sqliteCatalog(join(dir, 'catalog.sqlite'), { currency: 'USD' });
  const catalog = createCatalog({ store, journal: fileJournal(join(dir, 'journal')), log: () => {} });
  const route = eventsRoute(catalog);
  // The channel as the distributor serves it, behind a switch that plays the distributor's outages.
  const gate = { mode: 'up' as 'up' | 'down' | 'unauthorized' | 'small', posts: [] as string[] };
  const served = inProcessFetch(async (req, res) => { if (!(await route(req, res, key))) res.writeHead(404).end(); });
  // Delivery is observable without a wall-clock wait: `arrived` is the first POST starting, `nextPost()` the next one served.
  let arrive = () => {};
  const arrived = new Promise<void>((r) => { arrive = r; });
  const served$: Array<() => void> = [];
  const nextPost = () => new Promise<void>((r) => served$.push(r));
  let inFlight = 0;
  const fetcher: typeof fetch = async (url, init) => {
    inFlight++;
    try {
      arrive();
      await setup.hold;
      const res = await send(url, init);
      served$.splice(0).forEach((r) => r());
      return res;
    } finally {
      inFlight--;
    }
  };
  const send: typeof fetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    gate.posts.push(body);
    if (gate.mode === 'down') return new Response('{}', { status: 503 });
    if (gate.mode === 'unauthorized') return new Response('{"detail":"revoked"}', { status: 401 });
    if (gate.mode === 'small' && JSON.parse(body).events.length > 2) return new Response('{}', { status: 413 });
    return served(url, init);
  };
  const timers: Array<() => void> = [];
  const fire = () => timers.splice(0).forEach((fn) => fn());
  const lastMessage = async () => {
    inFlight++;
    try { return (await session.messages(4)).filter((x) => x.role === 'assistant').at(-1)?.text; }
    finally { inFlight--; }
  };
  const starting = startLifecycleSender(session, {
    url: 'http://distributor', token: 't', key, facts: () => sessionFacts(dir), fetch: fetcher, setTimer: (fn) => (timers.push(fn), () => {}),
    lastMessage, ...(setup.now && { now: () => +setup.now!() }), sweep: session.withdrawEnded,
  });
  const sender = setup.hold ? (undefined as never) : await starting;
  cleanups.push(async () => { await (await starting).stop(); await session.close(); await store.close(); });
  const stream = () => session.harness.snapshot(LifecycleStream, session.root.id, ctx);
  const liveRun = async () => {
    const [w, g] = await Promise.all([session.root.watch(ctx), session.harness.watchTaskGraph(ctx)]);
    const active = runsIn(w.value) || Object.values(g.value.tasks).some((t) => t.conversationId === session.root.id && t.owner === undefined && !t.background);
    await Promise.all([w.stop(), g.stop()]);
    return active;
  };
  // Settles the sender's watch-driven flushes without a wall-clock wait, stopping once state is quiet and synchronized.
  const settle = async (target: Pick<typeof sender, 'flush'> = sender) => {
    for (let i = 0, quiet = 0; i < 50 && quiet < 2; i++) {
      const before = gate.posts.length;
      await target.flush();
      await new Promise((r) => setImmediate(r));
      const [doc, active] = await Promise.all([stream(), liveRun()]);
      const open = doc?.runs.at(-1)?.endedAt === null;
      const synced = open === active && (gate.mode === 'down' || gate.mode === 'unauthorized' || (doc?.acked ?? 0) === (doc?.events.length ?? 0));
      quiet = inFlight === 0 && gate.posts.length === before && synced ? quiet + 1 : 0;
    }
  };
  return { dir, session, catalog, store, gate, fire, timers, sender, starting, arrived, nextPost, stream, settle, restart: () => startLifecycleSender(session, { url: 'http://distributor', token: 't', key, facts: () => sessionFacts(dir), fetch: fetcher, setTimer: () => () => {} }) };
}

// What a rerun that failed before its gate leaves: a pending row whose task is gone. The next flush withdraws and cancels it.
test('a flush withdraws an approval whose call ended, and the catalog cancels its ask', async () => {
  const h = await harness();
  await h.session.root.commit(async (tx) => { (await tx.doc(Approvals, h.session.root.id)).items.orphan = { tool: 'post_comment', args: {}, requestedAt: 1, verdict: null, executing: false, done: false }; }, ctx);
  await h.sender.flush();
  assert.deepEqual([(await h.catalog.getAsk(KEY, 'orphan'))?.state, (await h.catalog.getSession(KEY))?.pendingAsks], ['cancelled', 0]);
  assert.equal((await h.session.harness.snapshot(Approvals, h.session.root.id, ctx))!.items.orphan!.withdrawn?.reason, 'task_ended');
});

const question: Question = { question: 'Which?', options: ['x'], evidence: null, askedAt: 5, answer: null, closed: false };
const commitQuestions = (h: Awaited<ReturnType<typeof harness>>, fn: (items: Record<string, Question>) => void) => h.session.root.commit(async (tx) => fn((await tx.doc(Questions, h.session.root.id)).items), ctx);

test('a question and its answer committed with no run event reach the catalog without a timer firing', async () => {
  const h = await harness();
  const posted = h.nextPost();
  await commitQuestions(h, (items) => { items.q1 = question; });
  await posted;
  assert.equal((await h.catalog.getAsk(KEY, 'q1'))?.state, 'pending');
  const answered = h.nextPost();
  await commitQuestions(h, (items) => { items.q1.answer = { choice: 'x', by: { kind: 'person', name: 'jason' }, at: 6 }; });
  await answered;
  assert.equal((await h.catalog.getAsk(KEY, 'q1'))?.state, 'resolved');
  assert.equal(h.timers.length, 0, 'the sender registers no poll');
  await h.sender.flush(); // joins any ack commit still running; it sends nothing itself
  const before = JSON.stringify(await h.stream());
  await h.sender.flush();
  assert.equal(JSON.stringify(await h.stream()), before, 'an unchanged question set sends nothing');
});

test('a question committed while the startup flush is still sending is recorded', async () => {
  let release = () => {};
  const h = await harness(KEY, { hold: new Promise<void>((r) => { release = r; }) });
  await h.arrived;
  await commitQuestions(h, (items) => { items.q1 = question; });
  release();
  await h.starting;
  assert.equal((await h.catalog.getAsk(KEY, 'q1'))?.state, 'pending');
});

test('a verdict recorded with no run waiting reaches the catalog without a flush', async () => {
  const h = await harness();
  const posted = h.nextPost();
  const verdict = { decision: 'approve' as const, reason: null, by: { kind: 'person' as const, name: 'jason' }, at: 7 };
  await h.session.root.commit(async (tx) => { (await tx.doc(Approvals, h.session.root.id)).items.a1 = { tool: 'merge', args: {}, requestedAt: 6, verdict, executing: false, done: true }; }, ctx);
  await posted;
  assert.equal((await h.catalog.getAsk(KEY, 'a1'))?.state, 'resolved');
});

test('an artifact sealed with no run event reaches the catalog without a flush', async () => {
  const h = await harness();
  const posted = h.nextPost();
  await h.session.root.commit(async (tx) => { (await tx.doc(Artifacts, h.session.root.id)).kinds.review = { versions: [{ kind: 'review', version: 1, hash: 'h', content: 'c', sealedAt: 8, verdict: null }] }; }, ctx);
  await posted;
  await h.sender.flush();
  const doc = (await h.stream())!;
  assert.ok(doc.events.some((e) => e.type === 'artifact.sealed'));
  assert.equal(doc.acked, doc.events.length);
});

test('a home: conversation is never titled from its first message', async () => {
  const h = await harness('home:main');
  await h.session.submit('hello', undefined, true);
  await h.settle();
  assert.equal((await h.catalog.getSession('home:main'))?.title, undefined);
});

test('a session reports its creation, runs and last message, and the catalog acks them', async () => {
  const h = await harness();
  assert.equal((await h.catalog.getSession(KEY))?.agent, 'quack');
  await h.session.submit('hello', undefined, true);
  await h.settle();
  const row = await h.catalog.getSession(KEY);
  assert.deepEqual([row?.state, row?.lastRun?.outcome, row?.lastMessage, row?.title], ['idle', 'succeeded', 'All done here.', 'hello']);
  const doc = await h.stream();
  assert.equal(doc?.acked, doc?.events.length, 'everything recorded is acked');
  assert.deepEqual(doc?.events.map((e) => e.seq), doc?.events.map((_, i) => i + 1), 'the stream is contiguous');
});

test('while the distributor is down events wait in the log, and the retry delivers them', async () => {
  const h = await harness();
  h.gate.mode = 'down';
  await h.session.submit('hello', undefined, true);
  await h.settle();
  const waiting = await h.stream();
  assert.ok(waiting!.events.length > waiting!.acked, 'unsent events are in the log');
  assert.ok(h.timers.length > 0, 'a retry is armed');
  h.gate.mode = 'up';
  h.fire();
  await h.settle();
  assert.equal((await h.catalog.getSession(KEY))?.lastRun?.outcome, 'succeeded');
  assert.equal((await h.stream())?.acked, (await h.stream())?.events.length);
});

test('a reset catalog is refilled from the log: the lower ack re-sends from there', async () => {
  const h = await harness();
  await h.session.submit('hello', undefined, true);
  await h.settle();
  const before = await h.catalog.getSession(KEY);
  await h.store.resetSession({ key: KEY });
  await h.session.submit('again', undefined, true);
  await h.settle();
  const after = await h.catalog.getSession(KEY);
  assert.deepEqual([after?.createdAt, after?.title, after?.lastMessage], [before?.createdAt, before?.title, 'Second answer.']);
});

test('a 413 splits the batch; a 401 is not retried with the same body', async () => {
  const h = await harness();
  await h.store.resetSession({ key: KEY });
  h.gate.mode = 'small';
  await h.session.submit('hello', undefined, true);
  await h.settle();
  assert.equal((await h.catalog.getSession(KEY))?.lastRun?.outcome, 'succeeded', 'split batches deliver everything');
  h.gate.mode = 'unauthorized';
  await h.store.resetSession({ key: KEY });
  await h.session.submit('again', undefined, true);
  await h.settle();
  const tried = h.gate.posts.length;
  await h.sender.flush();
  assert.equal(h.gate.posts.length, tried, 'the refused body is not sent again');
});

test('the stream a stopped session derives is the one it then sends, so a backfill and the session agree', async () => {
  const h = await harness();
  await h.session.submit('hello', undefined, true);
  await h.settle();
  const recorded = (await h.stream())!.events;
  const again = await readStream(h.session.harness, h.session.root, await sessionFacts(h.dir), () => undefined, ctx);
  assert.deepEqual([again.recorded, again.fresh], [true, []], 'nothing left to append');
  assert.deepEqual(again.doc.events, recorded);
});

test("deciders recorded by today's code, a {name} or a bare string, reach the channel as the port's {id} Principal", () => {
  const answered = (by: unknown) => ({ question: 'Q?', options: ['y'], evidence: null, askedAt: 1, answer: { choice: 'y', by: by as never, at: 2 }, closed: false });
  const events = currentEvents('r', facts, { questions: { items: { q1: answered({ kind: 'person', name: 'jason' }), q2: answered('alice'), q3: answered('tailnet'), q4: answered({ kind: 'tailnet' }) } }, runs: [], spend: none, spentMicros: 0n });
  assert.deepEqual(events.filter((e) => e.type === 'ask.resolved').map((e) => e.data.by), [{ kind: 'person', id: 'jason' }, { kind: 'person', id: 'alice' }, { kind: 'tailnet' }, { kind: 'tailnet' }]);
});

test('an approve being checked holds its ask; failed checks resolve it as a rejection by the checks, checks that could not run release it', () => {
  const asked = { tool: 't', args: null, requestedAt: 1, verdict: null, executing: false, done: false, subject: { kind: 'k', version: 1 } };
  const approve = { decision: 'approve' as const, reason: null, by: { kind: 'person' as const, name: 'jf' }, at: 5 };
  const checks = (decided: boolean) => ({ at: 9, passed: false, decided, feedback: ['found'], detail: null });
  const items = {
    a: { ...asked, approving: approve },
    b: { ...asked, checks: checks(true), verdict: { decision: 'reject' as const, reason: 'found', by: { kind: 'checks' as const }, at: 9 } },
    c: { ...asked, checks: checks(false) },
  };
  const events = currentEvents('r', facts, { approvals: { items }, runs: [], spend: none, spentMicros: 0n }).filter((e) => e.type.startsWith('ask.'));
  assert.deepEqual(events.map((e) => [e.id, e.type, e.data.held ?? e.data.by ?? null]), [
    ['ask:open:a', 'ask.opened', null], ['ask:hold:a', 'ask.held', true],
    ['ask:open:b', 'ask.opened', null], ['ask:hold:b', 'ask.held', false], ['ask:resolve:b', 'ask.resolved', { kind: 'checks' }],
    ['ask:open:c', 'ask.opened', null], ['ask:hold:c', 'ask.held', false],
  ]);
});

test('a decided approval with an artifact subject also emits artifact.approved or artifact.changes_requested', () => {
  const base = { tool: 'propose_plan', args: { version: 1 }, requestedAt: 1, executing: false, done: true, subject: { kind: 'implementation.plan', version: 1 } };
  const items = {
    ok: { ...base, verdict: { decision: 'approve' as const, reason: 'Ship it', by: { kind: 'person' as const, name: 'jason' }, at: 10 } },
    revise: { ...base, verdict: { decision: 'reject' as const, reason: 'Clarify migration', by: { kind: 'person' as const, name: 'jason' }, at: 20 } },
  };
  const events = currentEvents('r', facts, { approvals: { items }, runs: [], spend: none, spentMicros: 0n });
  const approved = events.find((e) => e.type === 'artifact.approved');
  const changes = events.find((e) => e.type === 'artifact.changes_requested');
  assert.deepEqual(approved?.data, { kind: 'implementation.plan', version: 1, approvalId: 'ok', note: 'Ship it', by: { kind: 'person', id: 'jason' } });
  assert.deepEqual(changes?.data, { kind: 'implementation.plan', version: 1, approvalId: 'revise', note: 'Clarify migration', by: { kind: 'person', id: 'jason' } });
});

test('a process that comes up without a run reports idle, after the distributor recorded it stopped', async () => {
  const h = await harness();
  await h.catalog.stopped(KEY);
  assert.equal((await h.catalog.getSession(KEY))?.state, 'stopped');
  await h.sender.stop();
  const again = await h.restart();
  await again.flush();
  await again.stop();
  assert.equal((await h.catalog.getSession(KEY))?.state, 'idle');
  assert.deepEqual((await h.stream())?.events.filter((e) => e.id.startsWith('state:boot:')).map((e) => e.id), ['state:boot:1', 'state:boot:2']);
});

test('a process that comes up mid-run reports running again, after the distributor recorded it stopped', async () => {
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const started = new Promise<void>((r) => (reached = r));
  const wait = defineTool({ name: 'wait', description: 'waits', parameters: obj({}, { open: true }), replay: 'safe', execute: async () => (reached(), await held, { output: [{ type: 'text', text: 'ok' }] }) });
  const h = await harness(KEY, { responses: [fauxAssistantMessage(fauxToolCall('wait', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')], extensions: [defineExtension({ name: 'waits', tools: [wait] })] });
  await h.session.submit('go', undefined, false);
  await started;
  await h.settle();
  // The idle sweep stopped the process while its run waited (on a person, or a slow tool); a request started it again.
  await h.catalog.stopped(KEY);
  await h.sender.stop();
  const again = await h.restart();
  await again.flush();
  assert.equal((await h.catalog.getSession(KEY))?.state, 'running');
  release();
  await h.session.root.waitForIdle(ctx);
  await h.settle(again);
  await again.stop();
  const row = await h.catalog.getSession(KEY);
  assert.deepEqual([row?.state, row?.lastRun?.outcome], ['idle', 'succeeded']);
  assert.deepEqual((await h.stream())?.events.filter((e) => e.type === 'state.changed').map((e) => e.id), ['state:boot:1', 'state:run:1:resume:1', 'state:run:1:idle']);
});

test('a session mid-run with two ended turns shows lastActivity at the second turn\'s end', async () => {
  let clock = Date.parse('2026-11-06T10:00:00Z');
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const third = new Promise<void>((r) => (reached = r));
  let calls = 0;
  // Each round takes a minute on the fake clock; the third holds the run open.
  const step = defineTool({
    name: 'step', description: 'one step', parameters: obj({}, { open: true }), replay: 'safe',
    execute: async () => {
      clock += 60_000;
      if (++calls === 3) { reached(); await held; }
      return { output: [{ type: 'text', text: 'ok' }] };
    },
  });
  const round = () => fauxAssistantMessage(fauxToolCall('step', {}), { stopReason: 'toolUse' });
  const h = await harness(KEY, { responses: [round(), round(), round(), fauxAssistantMessage('Done.')], extensions: [defineExtension({ name: 'steps', tools: [step] })], now: () => new Date(clock) });
  await h.session.submit('go', undefined, false);
  await third;
  await h.settle();
  const row = await h.catalog.getSession(KEY);
  assert.deepEqual([row?.state, row?.lastActivity, row?.lastRun], ['running', Date.parse('2026-11-06T10:02:00Z'), undefined]);
  release();
  await h.session.root.waitForIdle(ctx);
  await h.settle();
  const turns = (await h.stream())!.events.filter((e) => e.type === 'turn.ended');
  assert.deepEqual(turns.map((e) => [e.id, e.data]), [1, 2, 3].map((index) => [`run:1:turn:${index}:ended`, { run: 1, index }]), 'one event per tool round, one-based');
  assert.equal((await h.catalog.getSession(KEY))?.lastActivity, (await h.catalog.getSession(KEY))?.lastRun?.endedAt, 'the run end, later in the channel, is the row\'s');
});

// A two-phase job, as a workflow runs: each phase holds on a gate the test releases, on a clock the test sets.
async function jobHarness() {
  const clock = { at: Date.parse('2026-11-12T23:55:00Z') };
  const gates = new Map<string, () => void>();
  const held = (name: string) => new Promise<void>((r) => gates.set(name, r));
  type Phase = (t: { input: { gate: string } }, rt: { commit: Function }, c: unknown) => Promise<unknown>;
  const phase = (n: number, next: (rt: { commit: Function }, c: unknown) => unknown): Phase => async (t, rt, c) => { await held(`${t.input.gate}:${n}`); return next(rt, c); };
  const job = defineTask<{ gate: string }, { phase: string }, null, object>({
    name: 'test.job', version: 1, initial: () => ({ phase: 'first' }),
    phases: {
      first: phase(1, (rt, c) => rt.commit(() => ({ status: 'running', checkpoint: { phase: 'second' } }), c)),
      second: phase(2, (rt, c) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), c)),
    } as never,
    abort: ((_t: unknown, rt: { commit: Function }, c: unknown) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), c)) as never,
  });
  const h = await harness(KEY, { extensions: [defineExtension({ name: 'test.jobs', tasks: [job] })], now: () => new Date(clock.at) });
  const start = async (name: string, background = false) => { await h.session.root.commit(async (tx) => { await tx.createTask(job, { gate: name }, { ownership: { kind: 'conversation' }, background }); }, ctx); await h.settle(); };
  const release = async (name: string) => { await h.settle(); gates.get(name)!(); await h.settle(); };
  return { h, clock, start, release, row: () => h.catalog.getSession(KEY) };
}

test('a task the root owns is a run and shows running through its phases; a background task is none', async () => {
  const { h, start, release, row } = await jobHarness();
  await start('bg', true);
  assert.equal((await row())?.state, 'idle', 'a background task is not a run');
  await start('job');
  assert.deepEqual([(await row())?.state, (await row())?.lastActivity], ['running', facts.createdAt], 'running; lastActivity moves at turn and run ends only');
  await release('job:1');
  assert.equal((await row())?.state, 'running', 'still running between phases');
  await release('job:2');
  assert.equal((await row())?.state, 'idle', 'the run ended');
  await release('bg:1');
  await release('bg:2');
  const runs = (await h.stream())!.events.filter((e) => e.type === 'run.started' || e.type === 'run.ended').map((e) => e.id);
  assert.deepEqual(runs, ['run:1:started', 'run:1:ended'], 'the background task ended without a run');
});

test('a task the root owns ends its run: idle, lastActivity at its end, one run.started and one run.ended', async () => {
  const { h, clock, start, release, row } = await jobHarness();
  clock.at = Date.parse('2026-11-12T23:55:06Z');
  await start('job');
  await release('job:1');
  clock.at = Date.parse('2026-11-12T23:58:30Z');
  await release('job:2');
  const done = await row();
  assert.deepEqual([done?.state, done?.lastActivity, done?.lastRun?.outcome], ['idle', clock.at, 'succeeded']);
  const runs = (await h.stream())!.events.filter((e) => e.type === 'run.started' || e.type === 'run.ended').map((e) => [e.id, e.at]);
  assert.deepEqual(runs, [['run:1:started', '2026-11-12T23:55:06.000Z'], ['run:1:ended', '2026-11-12T23:58:30.000Z']], 'one run, one start and one end');
});

// An extension's own tool naming its session, as the contracts extension does when a spec passes.
const nameIt = defineTool({
  name: 'name_it', description: 'names the session', parameters: obj({}, { open: true }), replay: 'safe',
  execute: async (args, api, c) => (await setDefaultSessionTitle(api, (args as { title: string }).title, c), { output: [{ type: 'text', text: 'ok' }] }),
});
const naming = (...runs: string[][]): Setup => ({
  responses: runs.flatMap((titles) => [...titles.map((title) => fauxAssistantMessage(fauxToolCall('name_it', { title }), { stopReason: 'toolUse' })), fauxAssistantMessage('Done.')]),
  extensions: [defineExtension({ name: 'names', tools: [nameIt] })],
});
const setTitles = async (h: Awaited<ReturnType<typeof harness>>) => (await h.stream())!.events.filter((e) => e.type === 'title.set' && e.id !== 'title').map((e) => [e.id, e.data.title]);

test('a set default title beats the first message, each change takes the next id, and the same title again counts as none', async () => {
  const h = await harness(KEY, naming(['Sleeper schedule endpoint', 'Sleeper  schedule endpoint', 'Sleeper schedule, retitled']));
  await h.session.submit('Define GET /apps/sleeper/schedule for the Sleeper page', undefined, true);
  await h.settle();
  assert.equal((await h.catalog.getSession(KEY))?.title, 'Sleeper schedule, retitled');
  // The sender may coalesce the first change into the second; what it sends last is the newest, under its count.
  assert.deepEqual((await setTitles(h)).at(-1), ['title:2', 'Sleeper schedule, retitled']);
  assert.equal((await h.session.harness.snapshot(SessionTitle, h.session.root.id, ctx))?.changes, 2);
});

test('a restarted session and a reset catalog come back to the set title, never the derived one', async () => {
  const h = await harness(KEY, naming(['Sleeper schedule endpoint']));
  await h.session.submit('Define GET /apps/sleeper/schedule for the Sleeper page', undefined, true);
  await h.settle();
  const sent = (await h.stream())!.events.filter((e) => e.type === 'title.set').length;
  await h.sender.stop();
  await h.store.resetSession({ key: KEY });
  const again = await h.restart();
  await again.flush();
  await again.stop();
  assert.equal((await h.catalog.getSession(KEY))?.title, 'Sleeper schedule endpoint');
  assert.equal((await h.stream())!.events.filter((e) => e.type === 'title.set').length, sent, 'the restart re-derives nothing new');
});

test("a person's rename outlives a later set title, and clearing it shows the newest set title", async () => {
  const h = await harness(KEY, naming(['Sleeper schedule endpoint'], ['Sleeper schedule, retitled']));
  await h.session.submit('Define GET /apps/sleeper/schedule', undefined, true);
  await h.settle();
  await h.catalog.rename(KEY, 'Mine');
  await h.session.submit('Retitle it', undefined, true);
  await h.settle();
  assert.equal((await h.catalog.getSession(KEY))?.title, 'Mine');
  await h.catalog.rename(KEY, null);
  assert.equal((await h.catalog.getSession(KEY))?.title, 'Sleeper schedule, retitled');
});

test('a home: conversation ignores a set title', async () => {
  const h = await harness('home:main', naming(['Sleeper schedule endpoint']));
  await h.session.submit('hello', undefined, true);
  await h.settle();
  assert.deepEqual([(await h.catalog.getSession('home:main'))?.title, await setTitles(h)], [undefined, []]);
});
