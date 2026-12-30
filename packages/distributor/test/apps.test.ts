import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import type { App, AppContext, DeploymentFile, ExtensionManifest } from '@quack/sdk';
import { inProcessFetch, SESSION_CALL_HEADER } from '@quack/sdk';
import { manifests as runtimeManifests } from '@quack/runtime/catalog';
import { appStream, appsGateway, mountApps } from '../src/apps.ts';
import { credentialBroker } from '../src/credentials.ts';

const closers: Array<() => void> = [];
after(() => closers.forEach((c) => c()));

const seen: Array<{ method?: string; url?: string; auth?: string; stamp?: string; body: string }> = [];
const demo: App = {
  pages: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/hook' }, { method: 'DELETE', path: /^\/item-\d+$/ }],
  async handle(req, res) {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, stamp: req.headers[SESSION_CALL_HEADER] as string | undefined, body });
    res.writeHead(418, { 'content-type': 'application/json' }).end('{"ok":1}');
  },
};
const broker = credentialBroker();
const granted = new Set(['demo']);
const gateway = appsGateway({ demo, other: { ...demo, pages: [] } }, broker.sessionOf, async (key) => (key === 'allowed' ? granted : new Set()));

const server = createServer((req, res) => { void gateway(req, res).then((hit) => { if (!hit) res.writeHead(404).end('other'); }); }).listen(0);
await new Promise((r) => server.once('listening', r));
closers.push(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const allowed = broker.mint('allowed');
const ungranted = broker.mint('ungranted');
const as = (token: string) => ({ authorization: `Bearer ${token}` });

test('a granted session reaches the app with the path relative to its mount, method, query and body intact', async () => {
  seen.length = 0;
  const r = await fetch(`${base}/apps/demo/a/b?week=8`, { method: 'POST', headers: { ...as(allowed), 'content-type': 'application/json' }, body: '{"x":1}' });
  assert.deepEqual([r.status, await r.json()], [418, { ok: 1 }]);
  await fetch(`${base}/apps/demo`, { headers: as(allowed) });
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.body]), [['POST', '/a/b?week=8', '{"x":1}'], ['GET', '/', '']]);
});

test('the gateway stamps the resolved session on the app call and never trusts a client-presented one', async () => {
  seen.length = 0;
  await fetch(`${base}/apps/demo/a`, { headers: { ...as(allowed), [SESSION_CALL_HEADER]: 'victim' } });
  assert.equal(seen.at(-1)!.stamp, 'allowed', 'a granted session call carries its resolved session key');
  await fetch(`${base}/apps/demo`, { headers: { [SESSION_CALL_HEADER]: 'victim' } });
  assert.equal(seen.at(-1)!.stamp, undefined, 'a credential-free page read carries no stamp, even when one is presented');
});

test('a session whose agent does not declare the app gets a 403 problem, and a bad or revoked token a 401', async () => {
  const forbidden = await fetch(`${base}/apps/demo/x`, { headers: as(ungranted) });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get('content-type'), 'application/problem+json');
  assert.equal(((await forbidden.json()) as { detail: string }).detail, 'agent has no grant for this app');
  const badTok = await fetch(`${base}/apps/demo/x`, { headers: as('nope') });
  assert.equal(badTok.status, 401);
  assert.equal(badTok.headers.get('www-authenticate'), 'Bearer');
  const gone = broker.mint('allowed');
  broker.revoke(gone);
  const revokedRes = await fetch(`${base}/apps/demo/x`, { headers: as(gone) });
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.headers.get('www-authenticate'), 'Bearer');
});

test('a credential-free request reaches only declared page and ingress routes; any other route is a 401 problem', async () => {
  seen.length = 0;
  assert.equal((await fetch(`${base}/apps/demo`)).status, 418, 'a page route');
  assert.equal((await fetch(`${base}/apps/demo/hook`, { method: 'POST', body: '{}' })).status, 418, 'the webhook reaches the handler, which verifies the signature');
  assert.equal((await fetch(`${base}/apps/demo/item-7`, { method: 'DELETE' })).status, 418, 'a pattern route');
  assert.equal(seen.every((s) => s.auth === undefined), true);
  const before = seen.length;
  for (const [method, path] of [['GET', '/private'], ['POST', '/'], ['GET', '/hook'], ['DELETE', '/item-x']]) {
    const r = await fetch(`${base}/apps/demo${path}`, { method });
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('www-authenticate')], [401, 'application/problem+json', 'Bearer'], `${method} ${path}`);
  }
  const noPages = await fetch(`${base}/apps/other`);
  assert.equal(noPages.status, 401, 'an app that declares no page routes has none');
  assert.equal(noPages.headers.get('www-authenticate'), 'Bearer');
  assert.equal(seen.length, before, 'none of them reached a handler');
});

test('a granted session reaches a non-page route, and a page route too; an ungranted session never does', async () => {
  assert.equal((await fetch(`${base}/apps/demo/private`, { headers: as(allowed) })).status, 418);
  assert.equal((await fetch(`${base}/apps/demo`, { headers: as(allowed) })).status, 418);
  assert.equal((await fetch(`${base}/apps/demo`, { headers: as(ungranted) })).status, 403);
  const basic = (t: string) => ({ authorization: `Basic ${Buffer.from(`u:${t}`).toString('base64')}` });
  for (const headers of [{ 'x-api-key': ungranted }, basic(ungranted)]) {
    assert.equal((await fetch(`${base}/apps/demo`, { headers })).status, 403);
  }
  for (const headers of [{ 'x-api-key': 'nope' }, basic('nope')]) {
    assert.equal((await fetch(`${base}/apps/demo`, { headers })).status, 401);
  }
  for (const headers of [{ 'x-api-key': allowed }, basic(allowed)]) {
    assert.equal((await fetch(`${base}/apps/demo/private`, { headers })).status, 418);
  }
});

test('an unmounted app is a 404 problem, and a non-app path is left alone', async () => {
  const r = await fetch(`${base}/apps/nope/x`, { headers: as(allowed) });
  assert.equal(r.status, 404);
  assert.equal(((await r.json()) as { detail: string }).detail, 'no such app');
  assert.equal((await fetch(`${base}/apps/constructor`)).status, 404);
  assert.equal(await (await fetch(`${base}/sessions`)).text(), 'other');
});

// fetch would resolve `..` before sending; a raw request sends the path as an attacker would.
const rawGet = (path: string) => new Promise<number>((resolve, reject) => request(base + '/', { path, headers: as(allowed) }, (r) => (r.resume(), resolve(r.statusCode!))).on('error', reject).end());

test('a path that dot-segments out of /apps/<name> is a 404 and never reaches the app', async () => {
  seen.length = 0;
  for (const path of ['/apps/demo/../../git-credential', '/apps/demo/%2e%2e/%2E%2E/automations', '/apps/demo/../other/x', '/apps/demo/..']) {
    assert.equal(await rawGet(path), 404, path);
  }
  assert.equal(await rawGet('/apps/demo/a/../b'), 418);
  assert.deepEqual(seen.map((s) => s.url), ['/b']);
});

test('only extensions the deployment lists are mounted, and a listed name nothing mounts is refused', async () => {
  const built: string[] = [];
  const manifests: ExtensionManifest[] = ['a', 'b'].map((name) => ({ name, pages: [{ method: 'GET', path: '/' }], app: (ctx) => (built.push(`${name}:${ctx.dbPath}`), { ...demo }) }));
  const file: DeploymentFile = { extensions: { a: {} } };
  const apps = await mountApps(file, manifests, { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' } });
  assert.deepEqual([Object.keys(apps), built, apps.a.pages], [['a'], ['a:/data/a.db'], [{ method: 'GET', path: '/' }]]);
  await assert.rejects(mountApps({ extensions: { c: {} } }, manifests, { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' } }), /extensions\.c: no extension named c mounts an app/);
  const needy: ExtensionManifest = { name: 'n', peers: ['a'], app: () => ({ ...demo }) };
  await assert.rejects(mountApps({ extensions: { n: {} } }, [...manifests, needy], { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' } }), /extensions\.n: needs a listed too/);
  // n declares peers: ['a'], so topological load order mounts a before n even when the deployment lists n first.
  assert.deepEqual(Object.keys(await mountApps({ extensions: { n: {}, a: {} } }, [...manifests, needy], { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' } })), ['a', 'n']);
});

test('an app reaches the distributor and another app in process, with no socket or credential', async () => {
  const peer: App = { handle: async (req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ seen: req.url, auth: req.headers.authorization ?? null })) };
  let ctx: AppContext | undefined;
  const manifests: ExtensionManifest[] = [{ name: 'a', app: (c) => ((ctx = c), peer) }, { name: 'b', app: () => peer }];
  await mountApps({ extensions: { a: {}, b: {} } }, manifests, { distributorUrl: 'http://d', distributor: (req, res) => void res.writeHead(202).end(`${req.method} ${req.url}`), env: { QUACK_DATA_DIR: '/data' } });
  const sent = await ctx!.fetch('http://d/sessions/k/invocations?agent=x', { method: 'POST', body: '{}' });
  assert.deepEqual([sent.status, await sent.text()], [202, 'POST /sessions/k/invocations?agent=x']);
  assert.deepEqual(await (await ctx!.peerFetch('b')('http://d/items?x=1')).json(), { seen: '/items?x=1', auth: null });
  assert.equal((await ctx!.peerFetch('missing')('http://d/')).status, 404);
});

test('an app hears the core types its listen names from every session, and namespaced events only from sessions that have it', async () => {
  const stream = appStream(async (session) => new Set(session === 'mine' ? ['a', 'b'] : []));
  const heard: string[] = [];
  const manifests: ExtensionManifest[] = [
    { name: 'a', listen: ['run.ended', 'b.done'], app: (c) => (c.subscribe((s, e) => void heard.push(`a ${s} ${e.type}`)), { handle: async () => {} }) },
    { name: 'b', app: (c) => (c.subscribe((s, e) => void heard.push(`b ${s} ${e.type}`)), { handle: async () => {} }) },
  ];
  await mountApps({ extensions: { a: {}, b: {} } }, manifests, { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' }, stream });
  const ev = (type: string, extension?: true) => ({ seq: 1, id: type, at: 0, type, data: {}, ...(extension && { extension }) });
  await stream.publish('other', [ev('run.ended'), ev('run.started'), ev('b.done', true)]);
  await stream.publish('mine', [ev('b.done', true)]);
  // b has no listen, so its own namespace reaches it only where it is installed: in mine, not in other.
  assert.deepEqual(heard, ['a other run.ended', 'a mine b.done', 'b mine b.done']);
});

test('AppContext.emit fans domain events out to wildcard and prefix listeners with trust metadata', async () => {
  const stream = appStream(async () => new Set());
  const seen: string[] = [];
  let emitFn: ((ev: { id: string; type: string; trust?: 'public' | 'private'; data: Record<string, unknown> }) => void) | undefined;
  const manifests: ExtensionManifest[] = [
    { name: 'emitter', app: (c) => ((emitFn = (ev) => c.emit?.(ev)), { handle: async () => {} }) },
    { name: 'all', listen: ['*'], app: (c) => (c.subscribe((_s, e) => void seen.push(`all:${e.type}:${e.trust ?? 'none'}`)), { handle: async () => {} }) },
    { name: 'gh', listen: ['github.*'], app: (c) => (c.subscribe((_s, e) => void seen.push(`gh:${e.type}`)), { handle: async () => {} }) },
  ];
  await mountApps({ extensions: { emitter: {}, all: {}, gh: {} } }, manifests, { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' }, stream });
  emitFn!({ id: 'd1', type: 'github.pr.labeled', trust: 'public', data: { label: 'quack:review' } });
  emitFn!({ id: 'd2', type: 'artifact.approved', trust: 'private', data: { kind: 'implementation.plan' } });
  assert.deepEqual(seen, ['all:github.pr.labeled:public', 'gh:github.pr.labeled', 'all:artifact.approved:private']);
});

test('appStream.publish propagates the emitting session trust tier to subscribers', async () => {
  const seen: string[] = [];
  const trustOf = async (s: string) => (s.startsWith('pub:') ? 'public' as const : 'private' as const);
  const stream = appStream(async () => new Set(), trustOf);
  stream.subscriber('sched', ['*'])((s, e) => seen.push(`${s}:${e.type}:${e.trust ?? 'none'}`));
  const ev = (id: string, trust?: 'public' | 'private') => ({ seq: 1, id, at: 0, type: 'artifact.delivered', ...(trust && { trust }), data: { kind: 'github.pr' } });
  await stream.publish('pub:1', [ev('e1')]);
  await stream.publish('priv:1', [ev('e2'), ev('e3', 'public')]);
  assert.deepEqual(seen, ['pub:1:artifact.delivered:public', 'priv:1:artifact.delivered:private', 'priv:1:artifact.delivered:public']);
});

test('browser app manifest gates POST /interact, /screenshot, and /extract with 401 unauthenticated while allowing GET /status and granted sessions', async () => {
  const browserManifest = runtimeManifests.find((m) => m.name === 'browser')!;
  const mounted = await mountApps(
    { extensions: { browser: { settings: {} } } },
    [browserManifest],
    { distributorUrl: 'http://d', distributor: () => {}, env: { QUACK_DATA_DIR: '/data' } },
  );
  const gw = appsGateway(mounted, broker.sessionOf, async (key) => (key === 'allowed' ? new Set(['browser']) : new Set()));
  const gwFetch = inProcessFetch((req, res) => { void gw(req, res).then((hit) => { if (!hit) res.writeHead(404).end(); }); });

  const statusRes = await gwFetch('http://x/apps/browser/status');
  assert.equal(statusRes.status, 200);

  for (const path of ['/apps/browser/interact', '/apps/browser/screenshot', '/apps/browser/extract']) {
    const unauth = await gwFetch(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401, `expected 401 unauthenticated on ${path}`);
    assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');
  }

  // An authenticated session granted "browser" passes the gateway and reaches browserApp (503 when unconfigured).
  const authed = await gwFetch('http://x/apps/browser/interact', {
    method: 'POST',
    headers: { ...as(allowed), 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com', steps: [{ type: 'scroll', direction: 'bottom' }] }),
  });
  assert.equal(authed.status, 503);
});
