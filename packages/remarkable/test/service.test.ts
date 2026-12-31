import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { after, test } from 'node:test';
import { appClient, listenServer, tempDirs, type JsonReply } from '@quack/sdk/testing';
import { createRemarkableService, createRmClient } from '../src/index.ts';
import { settingsProblems } from '../src/settings.ts';

const dirs = tempDirs();
const closers: Array<() => Promise<void>> = [];
after(async () => {
  await Promise.all(closers.map((c) => c()));
  dirs.cleanup();
});

async function listen(fn: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>) {
  const srv = await listenServer((req, res) => { void fn(req, res); });
  closers.push(srv.close);
  return srv.url;
}

const EMAIL = 'me@example.com';
const PASSWORD = 'hunter2-secret';

let token = '';
let logins = 0;
const INITIAL_NOTES = { version: 3, lastModified: '2026-10-01T10:00:00Z' };

const rm = await listen(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  if (req.method === 'POST' && req.url === '/ui/api/login') {
    const b = JSON.parse(raw);
    if (b.email !== EMAIL || b.password !== PASSWORD) return res.writeHead(401).end('bad credentials');
    token = `jwt-${++logins}`;
    return res.writeHead(200).end(`${token}\n`);
  }
  if (req.headers.authorization !== `Bearer ${token}` || !token) return res.writeHead(401).end();
  if (req.url === '/ui/api/documents') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      Entries: [
        { id: 'n1', name: 'Notes', ...INITIAL_NOTES },
        { id: 'f1', name: 'Work', isFolder: true, lastModified: '2026-09-01T00:00:00Z', children: [{ id: 'n2', name: 'Plan', version: 1, lastModified: '2026-09-02T00:00:00Z' }] },
      ],
    }));
  }
  const routes: Record<string, [number, string, Record<string, string>?]> = {
    '/ui/api/documents/n1?type=pdf': [200, '%PDF-fake'],
    '/ui/api/documents/n1?type=rmdoc': [200, 'PK-fake'],
    '/ui/api/documents/html?type=rmdoc': [200, '<html>oops</html>'],
    '/ui/api/documents/broken?type=pdf': [500, 'json: cannot unmarshal object into Content.pageTags.0 of type string'],
    '/ui/api/documents/html?type=pdf': [200, '<html>oops</html>', { 'content-type': 'text/html' }],
    '/ui/api/documents/empty?type=pdf': [200, '', { 'content-type': 'application/pdf' }],
  };
  const hit = routes[req.url ?? ''];
  if (hit) return res.writeHead(hit[0], hit[2]).end(hit[1]);
  res.writeHead(404).end();
});

const rmClient = (password = PASSWORD) => createRmClient({ url: rm, email: EMAIL, password });

test('client logs in, flattens and nests the tree, re-logs in on a 401, and downloads', async () => {
  const client = createRmClient({ url: `${rm}/`, email: EMAIL, password: PASSWORD });
  const before = logins;
  const tree = await client.tree();
  assert.equal(logins, before + 1, 'first call logs in after the empty token is refused');
  assert.deepEqual(tree.map((e) => [e.id, e.folder, e.version]), [['n1', false, '3'], ['f1', true, '2026-09-01T00:00:00Z']]);
  assert.deepEqual(tree[1].children?.map((c) => c.id), ['n2']);
  assert.deepEqual((await client.documents()).map((d) => d.id), ['n1', 'n2']);

  token = 'revoked';
  assert.equal((await client.downloadPdf('n1')).toString(), '%PDF-fake');
  assert.equal(logins, before + 2);
});

test('the raw document download is a zip, and an error page in its place is refused', async () => {
  const client = rmClient();
  assert.equal((await client.downloadRmdoc('n1')).toString(), 'PK-fake');
  await assert.rejects(client.downloadRmdoc('html'), /response is not a zip/);
});

test('a failed login names the status and leaks neither credential', async () => {
  await assert.rejects(rmClient('wrong-password').tree(), (err: Error) => /status 401/.test(err.message) && !err.message.includes('wrong-password') && !err.message.includes(EMAIL));
});

type Seen = { key: string; agent: string | null; body: { input: string; requestId: string; title: string; wait: boolean } };
type TreeNode = { id: string; name: string; version: string; modified: string; folder: boolean; state?: string; error?: string; children?: TreeNode[] };
const docs = async (c: ReturnType<typeof appClient>) => (await c.get<{ tree: TreeNode[] }>('/')).json.tree.flatMap((e) => (e.folder ? (e.children ?? []) : [e]));
const doc = async (id: string, c: ReturnType<typeof appClient>) => (await docs(c)).find((d) => d.id === id)!;

function createHarness(t: { after: (fn: () => void | Promise<void>) => void }) {
  const seen: Seen[] = [];
  const gates = new Map<string, (status: number) => void>();
  const arrived = new Set<() => void>();
  const settledDocs: Array<() => void> = [];
  const state = { notes: { ...INITIAL_NOTES }, autoAnswer: 200 as number | undefined, answerBody: { status: 'done' } as unknown };
  const until = (ready: () => boolean) => new Promise<void>((resolve) => {
    const check = () => (ready() ? (arrived.delete(check), resolve()) : undefined);
    arrived.add(check);
    check();
  });
  const distributorFetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const key = decodeURIComponent(url.pathname.split('/')[2]!);
    seen.push({ key, agent: url.searchParams.get('workflow') ?? url.searchParams.get('agent'), body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
    const status = state.autoAnswer === undefined ? new Promise<number>((release) => gates.set(key, release)) : state.autoAnswer;
    arrived.forEach((f) => f());
    return new Response(JSON.stringify(state.answerBody), { status: await status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const client = {
    tree: async () => [
      { id: 'n1', name: 'Notes', version: String(state.notes.version), modified: state.notes.lastModified, folder: false },
      { id: 'f1', name: 'Work', version: '2026-09-01T00:00:00Z', modified: '2026-09-01T00:00:00Z', folder: true, children: [{ id: 'n2', name: 'Plan', version: '1', modified: '2026-09-02T00:00:00Z', folder: false }] },
    ],
    documents: async () => [
      { id: 'n1', name: 'Notes', version: String(state.notes.version), modified: state.notes.lastModified },
      { id: 'n2', name: 'Plan', version: '1', modified: '2026-09-02T00:00:00Z' },
    ],
    downloadPdf: async () => Buffer.from('%PDF-fake'),
    downloadRmdoc: async () => Buffer.from('PK-fake'),
  };
  const service = createRemarkableService({
    dbPath: ':memory:', distributorUrl: 'http://distributor.test', fetch: distributorFetch,
    workflow: 'remarkable.ingest', client, onSettle: () => settledDocs.shift()?.(),
  });
  t.after(() => service.stop());
  const api = appClient(service);
  return { service, api, seen, gates, settledDocs, state, until, docs: () => docs(api), doc: (id: string) => doc(id, api) };
}

type Problem = { status: number; type: string; title: string; detail: string; error: string; ids?: string[] };
const checkProblem = (res: JsonReply<unknown>, status: number) => {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('content-type'), 'application/problem+json');
  const p = res.json as Problem;
  assert.deepEqual([p.status, p.error], [status, p.detail]);
  assert.ok(p.type && p.title && p.detail);
  return p;
};

function stub(client: Partial<Parameters<typeof createRemarkableService>[0]['client']> = {}) {
  const svc = createRemarkableService({ dbPath: ':memory:', distributorUrl: 'http://unused', agent: 'a', client: { tree: async () => [], documents: async () => [], downloadPdf: async () => Buffer.from('%PDF-'), downloadRmdoc: async () => Buffer.from('PK'), ...client } });
  return { svc, client: appClient(svc) };
}
const listed = (...ids: string[]) => async () => ids.map((id) => ({ id, name: id, version: '1', modified: '' }));

test('picker data carries id, name, version, modified and state', async (t) => {
  const { api } = createHarness(t);
  const { tree } = (await api.get<{ tree: TreeNode[] }>('/')).json;
  assert.deepEqual(tree[0], { id: 'n1', name: 'Notes', version: '3', modified: '2026-10-01T10:00:00Z', folder: false, state: 'new' });
  assert.equal(tree[1].children![0].name, 'Plan');
});

test('ingest submits one request per document at remarkable:<id>, and an unchanged document reuses its request id', async (t) => {
  const { service, api, seen, state, docs: getDocs } = createHarness(t);
  await api.post('/ingest', { ids: ['n1', 'n2', 'n1'] });
  await service.settled();
  assert.deepEqual(seen.map((s) => [s.key, s.agent, s.body.requestId, s.body.wait]), [['remarkable:n1', 'remarkable.ingest', '3', true], ['remarkable:n2', 'remarkable.ingest', '1', true]]);
  assert.ok(seen.every((s) => s.body.title && s.body.title === JSON.parse(s.body.input).name), 'the session title is the document name');
  assert.deepEqual((await getDocs()).map((d) => d.state), ['current', 'current']);

  seen.length = 0;
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.equal(seen[0].body.requestId, '3', 'same version, same request id');

  state.notes = { version: 4, lastModified: '2026-10-02T10:00:00Z' };
  seen.length = 0;
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.equal(seen[0].body.requestId, '4', 'an edited document is a new request');
});

test('ingest rejects empty, malformed and unknown selections', async (t) => {
  const { api } = createHarness(t);
  checkProblem(await api.post('/ingest', { ids: [] }), 400);
  assert.equal((await api.post('/ingest', { ids: [7] })).status, 400);
  assert.deepEqual(checkProblem(await api.post('/ingest', { ids: ['n1', 'ghost'] }), 404).ids, ['ghost']);
  checkProblem(await api.post('/ingest', 'not json'), 400);
});

test('an unknown id queues nothing, and a closed body refuses unknown fields', async (t) => {
  const { service, api, seen, docs: getDocs } = createHarness(t);
  const before = await getDocs();
  await api.post('/ingest', { ids: ['n1', 'ghost'] });
  checkProblem(await api.post('/ingest', { ids: ['n1'], extra: 1 }), 400);
  checkProblem(await api.post('/ingest', { ids: ['n1'], requestId: '' }), 400);
  await service.settled();
  assert.deepEqual(seen, []);
  assert.deepEqual(await getDocs(), before);
});

test('an oversized body is a 413 problem', async (t) => {
  const { api } = createHarness(t);
  checkProblem(await api.post('/topics', { name: 'x'.repeat(2 << 20) }), 413);
});

test('a document is current only after its session has answered', async (t) => {
  const { service, api, gates, settledDocs, state, until, docs: getDocs, doc: getDoc } = createHarness(t);
  state.autoAnswer = undefined;
  await api.post('/ingest', { ids: ['n1', 'n2'] });
  await until(() => gates.size === 2);
  const first = new Promise<void>((r) => settledDocs.push(r));
  gates.get('remarkable:n1')!(200);
  await first;
  assert.deepEqual((await getDocs()).map((d) => d.state), ['current', 'ingesting']);

  gates.get('remarkable:n2')!(200);
  await service.settled();
  assert.equal((await getDoc('n2')).state, 'current');
});

test('a failed session settles the document failed with the reason', async (t) => {
  const { service, api, state, doc: getDoc } = createHarness(t);
  state.autoAnswer = 500;
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  const done = await getDoc('n1');
  assert.deepEqual([done.state, done.error], ['failed', 'distributor answered 500']);
});

test('a restart resubmits pending items with the same request id and the document completes', async () => {
  const dir = dirs.make('rm-');
  const requests: string[] = [];
  const held: Array<(status: number) => void> = [];
  const waiters = new Set<() => void>();
  const slow = await listen(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push(JSON.parse(raw).requestId);
    const answer = new Promise<number>((release) => held.push(release));
    waiters.forEach((w) => w());
    res.writeHead(await answer).end('{}');
  });
  const arrivedAtLeast = (n: number) => new Promise<void>((resolve) => {
    const w = () => (requests.length >= n ? (waiters.delete(w), resolve()) : undefined);
    waiters.add(w);
    w();
  });
  const start = () => createRemarkableService({ dbPath: `${dir}/rm.db`, distributorUrl: slow, agent: 'a', client: rmClient() });

  const first = start();
  await appClient(first).post('/ingest', { ids: ['n2'] });
  await arrivedAtLeast(1);
  await first.stop();

  const second = start();
  const secondApi = appClient(second);
  await second.start?.();
  await arrivedAtLeast(2);
  assert.deepEqual(requests, ['1', '1'], 'resubmitted with the stored request id');
  held[1](200);
  await second.settled();
  assert.equal((await doc('n2', secondApi)).state, 'current');
  await second.stop();
});

test('ingest runs at most `concurrency` documents at once, oldest first, and the queue survives a restart', async () => {
  const dir = dirs.make('rm-');
  const keys: string[] = [];
  const held: Array<() => void> = [];
  let onCall = () => {};
  const distributorFetch = (async (url: string, init: RequestInit) => {
    keys.push(decodeURIComponent(new URL(url).pathname.split('/')[2]));
    onCall();
    return new Promise<Response>((resolve, reject) => {
      held.push(() => resolve(new Response('{"status":"done"}')));
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
  }) as typeof fetch;
  const start = () => createRemarkableService({ dbPath: `${dir}/rm.db`, distributorUrl: 'http://distributor.test', fetch: distributorFetch, agent: 'a', concurrency: 1, client: rmClient() });

  const first = start();
  await appClient(first).post('/ingest', { ids: ['n2', 'n1'] });
  assert.deepEqual(keys, ['remarkable:n2'], 'the second document waits for the first');
  await first.stop();

  const second = start();
  const secondApi = appClient(second);
  await second.start?.();
  assert.deepEqual(keys, ['remarkable:n2', 'remarkable:n2'], 'after a restart the head of the queue goes first, alone');
  const next = new Promise<void>((resolve) => (onCall = resolve));
  held[1]();
  await next;
  assert.equal(keys[2], 'remarkable:n1', 'the next queued document starts once the first is answered');
  held[2]();
  await second.settled();
  assert.deepEqual((await docs(secondApi)).map((d) => d.state), ['current', 'current']);
  await second.stop();
});

test('a 200 whose result is unanswered settles the item failed with the reason', async (t) => {
  const { service, api, state, doc: getDoc } = createHarness(t);
  state.answerBody = { status: 'unanswered', reason: 'aborted by operator' };
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.deepEqual(await getDoc('n1').then((d) => [d.state, d.error]), ['failed', 'session unanswered: aborted by operator']);
});

test('an unreachable distributor settles the item failed', async (t) => {
  const down = createRemarkableService({ dbPath: ':memory:', distributorUrl: 'http://127.0.0.1:1', agent: 'remarkable-ingest', client: rmClient() });
  t.after(() => down.stop());
  const downApi = appClient(down);
  await downApi.post('/ingest', { ids: ['n1'] });
  await down.settled();
  const got = await doc('n1', downApi);
  assert.equal(got.state, 'failed');
  assert.match(got.error ?? '', /distributor unreachable/);
});

test('an unanswered session records the workflow failure detail on the document', async (t) => {
  const { service, api, state, doc: getDoc } = createHarness(t);
  state.answerBody = { status: 'unanswered', reason: 'failed', detail: 'rmfakecloud could not export Notes: status 500' };
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.equal((await getDoc('n1')).error, 'session unanswered: failed: rmfakecloud could not export Notes: status 500');
});

test('the client puts the first line of the rmfakecloud error body in the reason', async () => {
  await assert.rejects(rmClient().downloadPdf('broken'), /status 500: json: cannot unmarshal object into Content\.pageTags\.0 of type string$/);
});

test('a failed or empty export of a listed document is a 502 and the service keeps serving', async () => {
  const failing = async () => { throw new Error('rmfakecloud GET /x: response is not a PDF'); };
  const { client } = stub({ documents: listed('d', 'ok'), downloadPdf: async (id) => (id === 'd' ? failing() : Buffer.from('%PDF-')), downloadRmdoc: failing });
  checkProblem(await client.get('/documents/d/pdf'), 502);
  checkProblem(await client.get('/documents/d/rmdoc'), 502);
  assert.equal((await client.get('/documents/ok/pdf')).status, 200);
});

test('a document the notebook does not list is a 404 problem, not an upstream 502', async () => {
  const { client } = stub({ documents: listed('d') });
  for (const kind of ['pdf', 'rmdoc']) checkProblem(await client.get(`/documents/ghost/${kind}`), 404);
  assert.equal((await client.get('/documents/d/rmdoc')).status, 200);
});

test('a malformed document id is a 400, not an upstream error', async (t) => {
  const { api } = createHarness(t);
  assert.equal((await api.get('/documents/%E0%A4%A/pdf')).status, 400);
});

test('a failed ingest retries as a new attempt, a re-ingest joins that attempt, and edits transition state to changed', async (t) => {
  const { service, api, seen, state, doc: getDoc } = createHarness(t);
  const stateOf = async (id: string) => (await getDoc(id)).state;
  assert.equal((await api.get('/documents/x/other')).status, 404);
  assert.equal((await api.get('/ingest')).status, 404);

  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.equal(await stateOf('n1'), 'current');

  state.notes = { version: 9, lastModified: '2026-10-09T10:00:00Z' };
  assert.equal(await stateOf('n1'), 'changed');
  seen.length = 0;
  state.autoAnswer = 500;
  await api.post('/ingest', { ids: ['n1'] });
  await service.settled();
  assert.equal(await stateOf('n1'), 'failed');

  state.autoAnswer = 200;
  for (let i = 0; i < 2; i++) {
    await api.post('/ingest', { ids: ['n1'] });
    await service.settled();
  }
  assert.deepEqual(seen.map((s) => s.body.requestId), ['9', '9#1', '9#1']);
  assert.equal(await stateOf('n1'), 'current');

  state.notes = { version: 10, lastModified: '2026-10-10T10:00:00Z' };
  assert.equal(await stateOf('n1'), 'changed');
});

test('a 502, a 504 or a reset mid-wait resubmits the same request id with backoff and the item still completes', async () => {
  const requests: string[] = [];
  const script = ['502', '504', 'reset', '200'];
  const flaky = await listen(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push(JSON.parse(raw).requestId);
    const next = script[requests.length - 1];
    if (next === 'reset') return void req.socket.destroy();
    res.writeHead(Number(next)).end('{"status":"done"}');
  });
  const delays: number[] = [];
  const retrying = createRemarkableService({ dbPath: ':memory:', distributorUrl: flaky, agent: 'a', client: rmClient(), sleep: async (ms) => void delays.push(ms) });
  const retryingApi = appClient(retrying);
  await retryingApi.post('/ingest', { ids: ['n1'] });
  await retrying.settled();
  assert.deepEqual([(await doc('n1', retryingApi)).state, new Set(requests).size, requests.length, delays], ['current', 1, 4, [1000, 2000, 4000]]);
  await retrying.stop();
});

test('a requestId returns the original batch without requeueing, across a restart', async () => {
  const dir = dirs.make('rm-');
  const submitted: string[] = [];
  const fetchOk = (async (url: string) => (submitted.push(url), new Response('{"status":"done"}'))) as unknown as typeof fetch;
  const start = () => createRemarkableService({ dbPath: `${dir}/rm.db`, distributorUrl: 'http://d.test', fetch: fetchOk, agent: 'a', client: rmClient() });

  const first = start();
  const firstApi = appClient(first);
  const a = (await firstApi.post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'k1' })).json;
  await first.settled();
  assert.equal((await firstApi.post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'k1' })).json.batch, a.batch);
  assert.notEqual((await firstApi.post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'k2' })).json.batch, a.batch);
  await first.stop();

  const second = start();
  const n = submitted.length;
  assert.equal((await appClient(second).post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'k1' })).json.batch, a.batch);
  assert.equal(submitted.length, n, 'the resubmission queued nothing');
  await second.stop();
});

test('two concurrent requests with one requestId share one batch', async () => {
  let asked = 0;
  const bothAsked = Promise.withResolvers<void>();
  const client = { tree: async () => [], documents: async () => (++asked === 2 && bothAsked.resolve(), await bothAsked.promise, [{ id: 'n2', name: 'n2', version: '1', modified: '' }]), downloadPdf: async () => Buffer.alloc(0), downloadRmdoc: async () => Buffer.alloc(0) };
  const svc = createRemarkableService({ dbPath: ':memory:', distributorUrl: 'http://d.test', fetch: (async () => new Response('{"status":"done"}')) as unknown as typeof fetch, agent: 'a', client });
  const c = appClient(svc);
  try {
    const answers = await Promise.all([c.post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'race' }), c.post<{ batch: string }>('/ingest', { ids: ['n2'], requestId: 'race' })]);
    assert.deepEqual(answers.map((r) => r.status), [202, 202]);
    assert.equal(answers[0].json.batch, answers[1].json.batch);
  } finally {
    await svc.stop();
  }
});

test('a topics token minted before the sdk cursor still decodes', async () => {
  const { client } = stub();
  for (const name of ['pear', 'Work notes', 'zebra']) await client.post('/topics', { name });
  const old = 'WyJ0b3BpY3MiLCJXb3JrIG5vdGVzIl0';
  assert.equal(Buffer.from(old, 'base64url').toString(), '["topics","Work notes"]');
  assert.deepEqual((await client.get(`/topics?pageToken=${old}`)).json, { topics: ['zebra'] });
});

test('topics are paged by name with a token, and a bad pageSize or token is a 400', async () => {
  const { client } = stub();
  for (const name of ['pear', 'Apple', 'cherry', 'banana']) await client.post('/topics', { name });
  const get = async (q = '') => (await client.get<{ topics: string[]; nextPageToken?: string }>(`/topics${q}`)).json;
  assert.deepEqual(await get(), { topics: ['Apple', 'banana', 'cherry', 'pear'] });
  const one = await get('?pageSize=3');
  assert.deepEqual(one.topics, ['Apple', 'banana', 'cherry']);
  assert.deepEqual(await get(`?pageSize=3&pageToken=${one.nextPageToken}`), { topics: ['pear'] });
  for (const q of ['?pageSize=0', '?pageSize=1001', '?pageSize=x', '?pageSize=1.5', '?pageToken=junk']) checkProblem(await client.get(`/topics${q}`), 400);
  assert.equal((await client.get('/topics?pageSize=1000')).status, 200);
});

test('POST /topics is 201 for a new topic and 200 for a duplicate, trims the name and closes the body', async () => {
  const { client } = stub();
  const made = await client.post('/topics', { name: '  Home   renovation ' });
  assert.deepEqual([made.status, made.json], [201, { name: 'Home renovation' }]);
  const dup = await client.post('/topics', { name: 'home RENOVATION' });
  assert.deepEqual([dup.status, dup.json], [200, { name: 'Home renovation' }]);
  assert.equal((await client.post('/topics', { name: 'x'.repeat(40) })).status, 201);
  for (const body of [{ name: 'x'.repeat(41) }, { name: '   ' }, {}, { name: 'a', extra: 1 }, [], null]) checkProblem(await client.post('/topics', body), 400);
});

test('other methods on /topics are a 405 with Allow: GET, POST', async () => {
  const { client } = stub();
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const res = await client.req(method, '/topics');
    assert.equal(res.headers.get('allow'), 'GET, POST');
    checkProblem(res, 405);
  }
});

test('POST /sync emits remarkable.document.changed once per version and artifact.sealed marks the document current', async () => {
  const emitted: Array<{ id: string; type: string; trust?: string; data: Record<string, unknown> }> = [];
  let onEvent: ((session: string, event: { seq: number; id: string; at: number; type: string; data: unknown }) => void) | undefined;
  let scheduled: (() => void) | undefined;
  const items = [{ id: 'doc-1', name: 'Notes', version: 'v1', modified: '2026-12-12T00:00:00Z' }];
  const svc = createRemarkableService({
    dbPath: ':memory:', distributorUrl: 'http://unused', workflow: 'remarkable.ingest',
    client: { tree: async () => items.map((d) => ({ ...d, folder: false })), documents: async () => items, downloadPdf: async () => Buffer.from(''), downloadRmdoc: async () => Buffer.from('') },
    emit: (ev) => emitted.push(ev as never),
    subscribe: (fn) => { onEvent = fn; return () => { onEvent = undefined; }; },
    pollIntervalMs: 60_000,
    setTimer: (fn) => { scheduled = fn; return () => { scheduled = undefined; }; },
  });
  const c = appClient(svc);
  try {
    assert.deepEqual((await c.post('/sync')).json, { checked: 1, emitted: 1 });
    assert.deepEqual(emitted, [{ id: 'remarkable:doc-1:v1', type: 'remarkable.document.changed', trust: 'private', data: { id: 'doc-1', name: 'Notes', version: 'v1', state: 'new' } }]);
    assert.deepEqual((await c.post('/sync')).json, { checked: 1, emitted: 0 });

    onEvent?.('remarkable:doc-1', { seq: 1, id: 'e1', at: 1, type: 'artifact.sealed', data: { kind: 'remarkable.transcript', version: 1 } });
    assert.equal((await c.get<{ tree: Array<{ id: string; state: string }> }>('/')).json.tree[0]!.state, 'current');

    items[0] = { id: 'doc-1', name: 'Notes', version: 'v2', modified: '2026-12-12T01:00:00Z' };
    await svc.start?.();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([emitted.length, emitted[1]!.id, emitted[1]!.data.state], [2, 'remarkable:doc-1:v2', 'changed']);
    assert.ok(scheduled, 'periodic poll timer re-armed');
  } finally {
    await svc.stop();
  }
});

test('start() survives an initial sync failure without crashing and still arms polling; settingsProblems validates pollIntervalMs', async () => {
  let armed = false;
  const fail = async () => { throw new Error('rmfakecloud offline'); };
  const svc = createRemarkableService({
    dbPath: ':memory:', distributorUrl: 'http://unused', workflow: 'remarkable.ingest',
    client: { tree: fail, documents: fail, downloadPdf: async () => Buffer.from(''), downloadRmdoc: async () => Buffer.from('') },
    pollIntervalMs: 60_000,
    setTimer: () => { armed = true; return () => {}; },
  });
  try {
    await assert.doesNotReject(() => Promise.resolve(svc.start?.()));
    assert.equal(armed, true, 'poll timer armed even after failed initial sync');
  } finally {
    await svc.stop();
  }
  for (const ok of [undefined, { pollIntervalMs: 0 }, { pollIntervalMs: 300_000 }]) assert.deepEqual(settingsProblems(ok), []);
  assert.ok(settingsProblems({ pollIntervalMs: 5_000 }).some((p) => p.includes('>= 10000')));
  assert.ok(settingsProblems({ unknownKey: true }).some((p) => p.includes('not a remarkable setting')));
});

test('pending items from a previous run wait for start() instead of calling distributor fetch before server initialization', async () => {
  const dir = dirs.make('rm-boot-');
  const first = createRemarkableService({
    dbPath: `${dir}/rm.db`, distributorUrl: 'http://distributor.local', agent: 'a', client: rmClient(),
    fetch: (async (_url: string, init?: RequestInit) => new Promise<Response>((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)); })) as typeof fetch,
  });
  await appClient(first).post('/ingest', { ids: ['n2'] });
  await first.stop();

  let serverReady = false;
  let callsBeforeStart = 0;
  const second = createRemarkableService({
    dbPath: `${dir}/rm.db`, distributorUrl: 'http://distributor.local', agent: 'a', client: rmClient(),
    fetch: (async () => {
      if (!serverReady) { callsBeforeStart++; throw new ReferenceError("Cannot access 'server' before initialization"); }
      return new Response('{"status":"done"}');
    }) as unknown as typeof fetch,
  });
  const secondApi = appClient(second);
  await new Promise((r) => setImmediate(r));
  assert.equal(callsBeforeStart, 0, 'factory must not hit distributor fetch before start()');
  serverReady = true;
  await second.start?.();
  await second.settled();
  assert.equal((await doc('n2', secondApi)).state, 'current');
  await second.stop();
});
