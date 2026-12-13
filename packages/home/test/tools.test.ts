import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { obj, str } from '@earendil-works/pi-schema';
import { unescapeTerm, type Action } from '@quack/sdk';
import { distributor } from '../src/client.ts';
import { homeTools } from '../src/tools.ts';

const calls: Array<{ method: string; url: string; body: string }> = [];
const day = (n: number) => `2026-11-0${n}T12:00:00Z`;
const sessions = [
  { key: 'github:acme/widgets#7', agent: 'reviewer', title: 'Review acme/widgets#7', state: 'idle', pendingAsks: 1, createdAt: day(1), lastActivity: day(2) },
  { key: 'sleeper:L1:9:waivers', agent: 'sleeper-waivers', title: 'Waivers week 9', state: 'idle', pendingAsks: 0, lastRun: { outcome: 'failed', endedAt: day(3), failedSteps: [{ step: 'submit', error: 'deadline passed' }] }, createdAt: day(1), lastActivity: day(3) },
  { key: 'research:abc', agent: 'researcher', title: 'Why is the sky blue', state: 'running', pendingAsks: 0, createdAt: day(1), lastActivity: day(1) },
  { key: 'home:one', agent: 'quack', title: 'chat', state: 'running', pendingAsks: 0, createdAt: day(1), lastActivity: day(4) },
];
const long = 'x'.repeat(5000);

// The term a q sets for one field, unescaped; `-key:` (a negation) is not a `key:` term.
const termOf = (q: string, field: string) => {
  const m = new RegExp(String.raw`(?:^| )${field}:((?:\\.|\S)+)`).exec(q);
  return m ? unescapeTerm(m[1]!).text : undefined;
};

// The Sessions API as the tools use it: the q they send (key, agent, not home:) applied, two rows to a page so every list is followed.
function sessionPage(url: string) {
  const q = new URL(url, 'http://x').searchParams;
  const [agent, key] = [termOf(q.get('q') ?? '', 'agent'), termOf(q.get('q') ?? '', 'key')];
  const rows = sessions.filter((s) => (!q.get('q')?.includes(String.raw`-key:home\:*`) || !s.key.startsWith('home:')) && (!agent || s.agent === agent) && (!key || s.key === key));
  const from = Number(q.get('pageToken') ?? 0);
  return { sessions: rows.slice(from, from + 2), ...(from + 2 < rows.length && { nextPageToken: String(from + 2) }) };
}
const widgets = 'github:acme/widgets#7';
const asks = [
  { session: widgets, id: 'q1', state: 'pending', type: 'question', prompt: { question: 'Merge?', options: ['yes', 'no'] } },
  { session: widgets, id: 'a1', state: 'pending', type: 'approval', toolCall: { tool: 'merge_pr' } },
  { session: widgets, id: 'a0', state: 'resolved', type: 'approval', toolCall: { tool: 'push' } },
];
const listing = (url: string) => {
  const q = new URL(url, 'http://x').searchParams.get('q') ?? '';
  const mine = <T extends { session: string; state?: string }>(rows: T[]) => rows.filter((r) => r.session === termOf(q, 'session') && (!termOf(q, 'state') || r.state === termOf(q, 'state')));
  return { asks: mine(asks) };
};
const REPORT = '## Summary\nRayleigh scattering.\n\n## Findings\n- Air scatters blue light about 5.5 times more than red. [s1]';
// The export carries every version with its content, beside the transcript entries GET /messages would have read.
const entry = (kind: string, text: string) => ({ kind, model: [{ role: kind === 'pi.user' ? 'user' : 'assistant', content: [{ type: 'text', text }] }] });
const reply: Record<string, unknown> = {
  'GET /sessions/github%3Aacme%2Fwidgets%237/export': { transcript: [
    entry('pi.user', 'too old'), { kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] }] },
    entry('pi.user', 'Review it'), entry('pi.assistant', long), entry('pi.user', 'and the tests'),
    { kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }] },
    entry('pi.assistant', 'looked'), entry('pi.user', 'thanks'), entry('pi.assistant', 'done'),
  ], artifacts: [
    { kind: 'stale', version: 1, content: 'stale body', sealedAt: 0 }, { kind: 'review', version: 1, content: 'old body', sealedAt: 1 }, { kind: 'notes', version: 1, content: 'plain notes body', sealedAt: 2 },
    { kind: 'extra', version: 1, content: 'e', sealedAt: 3 }, { kind: 'review', version: 2, content: 'y'.repeat(7000), sealedAt: 4 },
  ] },
  'GET /sessions/research%3Aabc/export': { transcript: [entry('pi.user', 'Why is the sky blue?')], artifacts: [{ kind: 'report', version: 1, content: REPORT, sealedAt: 1 }] },
};

// The home agent's credential as the distributor holds it: listings and process routes reach any session, but the
// Sessions API's single-key reads answer 404 for every key but its own, and no test reads its own.
const server = createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const url = req.url ?? '';
    calls.push({ method: req.method ?? '', url, body: Buffer.concat(chunks).toString() });
    const foreign = req.method === 'GET' && /^\/sessions\/[^/?]+(\/(artifacts|asks))?(\?|$)/.test(url);
    const found = foreign ? undefined : url.startsWith('/sessions?') ? sessionPage(url) : url.startsWith('/asks?') ? listing(url) : reply[`${req.method} ${url}`];
    const post = req.method === 'POST' ? { ok: true } : undefined;
    res.writeHead(found || post ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(found ?? post ?? { error: 'nope' }));
  })();
});
let base = '';
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const started: unknown[] = [];
const ping: Action<ReturnType<typeof obj>> = {
  name: 'ping_thing',
  summary: 'Pings a thing',
  params: obj({ thing: str() }, { open: true }),
  async start(params) {
    started.push(params);
    return { session: 'thing:1', title: 'Ping' };
  },
};
const tool = (name: string) => homeTools(distributor(base), [ping], { distributorUrl: base, fetch, env: {} }).find((t) => t.name === name)!;
const run = async (name: string, args: object) => {
  const out = await tool(name).execute(args as never, { taskId: 'task-1' } as never, {} as never);
  return { text: (out.output ?? []).map((p) => (p.type === 'text' ? p.text : '')).join(''), isError: out.isError };
};

test('find_sessions lists newest first with state, hides home chats, and filters', async () => {
  const all = (await run('find_sessions', {})).text.split('\n');
  assert.equal(all.length, 3);
  assert.match(all[0], /Waivers week 9 .* failed .*#\/s\/sleeper%3AL1%3A9%3Awaivers$/);
  assert.match(all[1], /Review acme\/widgets#7 .* needs_you /);
  assert.match(all[2], /Why is the sky blue .* running /);
  assert.match((await run('find_sessions', { state: 'needs_you' })).text, /^Review acme/);
  assert.match((await run('find_sessions', { text: 'WIDGETS' })).text, /^Review acme/);
  assert.equal((await run('find_sessions', { text: 'nothing' })).text, 'No sessions match.');
});

test('find_sessions asks the server to drop home chats and keep one agent, and follows every page', async () => {
  calls.length = 0;
  await run('find_sessions', { agent: 'researcher' });
  const asked = calls.filter((c) => c.url.startsWith('/sessions?')).map((c) => new URL(c.url, 'http://x').searchParams.get('q'));
  assert.deepEqual(asked, [String.raw`-key:home\:* AND agent:researcher`]);
  calls.length = 0;
  assert.equal((await run('find_sessions', {})).text.split('\n').length, 3);
  assert.equal(calls.filter((c) => c.url.startsWith('/sessions?')).length, 2, 'three rows over two-row pages');
});

test('read_session leads with the newest version of each kind in full, then one status line and what waits on you', async () => {
  calls.length = 0;
  const { text } = await run('read_session', { key: widgets });
  const link = '#/s/github%3Aacme%2Fwidgets%237';
  assert.equal(text, [
    '--- review v2 ---', `${'y'.repeat(6000)}\n… [1000 more characters; the whole review is at ${link}]`, '--- extra v1 ---', 'e', '--- notes v1 ---', 'plain notes body',
    `Review acme/widgets#7 (reviewer), state needs_you, link ${link}`, 'Waiting on you:', '- Merge? [yes / no]', '- approve merge_pr?',
  ].join('\n'), 'three kinds, newest first; older versions, resolved asks and messages stay out');
  assert.deepEqual(calls.map((c) => c.url.split('?')[0]).filter((u) => u !== '/sessions'), ['/asks', `/sessions/${encodeURIComponent(widgets)}/export`], 'one export call, and nothing that wakes the session');
});

test('read_session adds the last messages only when asked, from the same export', async () => {
  calls.length = 0;
  const { text } = await run('read_session', { key: widgets, messages: true });
  assert.ok(text.endsWith('\nLast messages:\n- user: Review it\n- assistant: ' + 'x'.repeat(400) + '…\n- user: and the tests\n- assistant: looked\n- user: thanks\n- assistant: done'), text);
  assert.doesNotMatch(text, /too old|tool output/, 'the newest six person and assistant messages');
  assert.equal(calls.filter((c) => c.url.includes('/export')).length, 1);
});

test("read_session returns a researcher session's report text first", async () => {
  assert.equal((await run('read_session', { key: 'research:abc' })).text, `--- report v1 ---\n${REPORT}\nWhy is the sky blue (researcher), state running, link #/s/research%3Aabc`);
});

test("read_session shows a failed run's steps from the row", async () => {
  assert.match((await run('read_session', { key: 'sleeper:L1:9:waivers' })).text, /^Waivers week 9 \(sleeper-waivers\), state failed, link \S+, no results yet\nFailures:\n- submit: deadline passed$/);
});

test('a key the distributor does not list is refused before any session endpoint is touched', async () => {
  calls.length = 0;
  for (const name of ['read_session', 'send_message', 'stop_session', 'run_again']) {
    const out = await run(name, { key: 'nope:1', message: 'hi' });
    assert.equal(out.isError, true);
    assert.match(out.text, /no session with key nope:1/);
  }
  assert.equal((await run('stop_session', { key: 'home:one' })).isError, true);
  assert.ok(calls.every((c) => c.url.startsWith('/sessions?')));
});

test('send_message queues behind the current step under the session\'s own agent', async () => {
  calls.length = 0;
  await run('send_message', { key: 'github:acme/widgets#7', message: 'check the tests too' });
  const post = calls.find((c) => c.method === 'POST')!;
  assert.equal(post.url, '/sessions/github%3Aacme%2Fwidgets%237/invocations?agent=reviewer');
  assert.deepEqual(JSON.parse(post.body), { input: 'check the tests too', requestId: 'home:task-1', whenBusy: 'followUp' });
});

test('stop_session aborts and run_again resumes the named session', async () => {
  calls.length = 0;
  await run('stop_session', { key: 'github:acme/widgets#7' });
  await run('run_again', { key: 'github:acme/widgets#7' });
  assert.deepEqual(calls.filter((c) => c.method === 'POST').map((c) => c.url), ['/sessions/github%3Aacme%2Fwidgets%237/abort', '/sessions/github%3Aacme%2Fwidgets%237/resume']);
});

test('start refuses an unknown action or bad params without asking or starting anything', async () => {
  started.length = 0;
  assert.match((await run('start', { action: 'nope', params: {} })).text, /unknown action nope; use one of ping_thing/);
  const bad = await run('start', { action: 'ping_thing', params: {} });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /bad params for ping_thing/);
  assert.deepEqual(started, []);
});

test('start lists each action with its summary and params for the model', () => {
  assert.match(tool('start').description, /- ping_thing: Pings a thing\. Params \{.*"thing"/);
});
