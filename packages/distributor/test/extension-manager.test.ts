import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { inProcessFetch, type ExtensionManifest } from '@quack/sdk';
import { createJsonClient, tempDirs } from '@quack/sdk/testing';
import { appStream } from '../src/apps.ts';
import { openConfigStore } from '../src/config-store.ts';
import { appManifestNames, createExtensionManager, detectInstalledPackageName, resolvePackageEntry, type PackageInstaller } from '../src/extension-manager.ts';

const dirs = tempDirs();
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  dirs.cleanup();
});

const mkApp = (name: string, extra: Partial<ExtensionManifest> = {}, events?: string[]): ExtensionManifest => ({
  name,
  ...extra,
  app: () => ({
    ...(events ? { start: () => { events.push(`start:${name}`); }, stop: () => { events.push(`stop:${name}`); } } : {}),
    handle: async (_req, res) => { res.writeHead(200).end(name); },
  }),
});

type Mgr = Awaited<ReturnType<typeof createExtensionManager>>;
type MgrOpts = Partial<Parameters<typeof createExtensionManager>[0]>;

async function makeMgr(opts: MgrOpts = {}) {
  const dataDir = opts.dataDir ?? dirs.make('quack-ext-');
  const mgr = await createExtensionManager({
    dataDir,
    deployment: { extensions: {} },
    builtinManifests: [],
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    ...opts,
  });
  cleanups.push(() => mgr.stopAll());
  const api = createJsonClient('http://x', {
    fetch: inProcessFetch(async (req, res) => {
      if (!(await mgr.routes(req, res))) res.writeHead(404).end('not found');
    }),
  });
  return { dataDir, mgr, api };
}

function tableInstaller(
  pkgs: Map<string, { packageName: string; manifest: ExtensionManifest }>,
  onUninstall?: (pkg: string) => void | Promise<void>,
): PackageInstaller {
  const byEntry = new Map<string, ExtensionManifest>();
  return {
    install: async (_dir, spec) => {
      const entry = pkgs.get(spec);
      if (!entry) throw new Error(`unexpected spec: ${spec}`);
      byEntry.set(`/fake/${entry.packageName}`, entry.manifest);
      return { packageName: entry.packageName, version: '1.0.0', entryPath: `/fake/${entry.packageName}` };
    },
    uninstall: async (_dir, packageName) => { await onUninstall?.(packageName); },
    loadManifest: async (entryPath) => byEntry.get(entryPath)!,
  };
}

test('createExtensionManager mounts in topo order, guards unload on dependents, supports cascade/load, and installs/removes external packages', async () => {
  const events: string[] = [];
  const externalManifest = mkApp('custom-ext', { requires: ['memory'] }, events);
  const installer: PackageInstaller = {
    install: async (_dir, spec) => ({ packageName: 'quack-custom-ext', version: '1.2.3', entryPath: `/fake/${spec}` }),
    uninstall: async () => { events.push('uninstall:quack-custom-ext'); },
    loadManifest: async () => externalManifest,
  };

  const { mgr, api } = await makeMgr({
    deployment: { extensions: { doctor: {}, memory: {} } },
    builtinManifests: [mkApp('memory', {}, events), mkApp('doctor', { requires: ['memory'] }, events), mkApp('standalone', {}, events)],
    installer,
    now: () => new Date('2026-12-22T21:00:00Z'),
  });

  await mgr.startAll();
  assert.deepEqual(events, ['start:memory', 'start:doctor'], 'dependencies start before dependents');

  // GET /extensions exposes nodes, edges, state, and blockedBy.
  const list = await api.get<{ nodes: Array<{ name: string; state: string; blockedBy: string[]; source: string }>; edges: unknown[] }>('/extensions');
  assert.equal(list.status, 200);
  assert.equal(list.json.nodes.find((n) => n.name === 'memory')?.state, 'loaded');
  assert.deepEqual(list.json.nodes.find((n) => n.name === 'memory')?.blockedBy, ['doctor']);
  assert.equal(list.json.nodes.find((n) => n.name === 'standalone')?.state, 'unloaded');

  // Unloading memory without cascade is refused with 409 naming doctor.
  const refused = await api.post<{ blockedBy: string[] }>('/extensions/memory/unload', {});
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json.blockedBy, ['doctor']);

  // Cascade unload stops doctor before memory.
  assert.equal((await api.post('/extensions/memory/unload', { cascade: true })).status, 200);
  assert.deepEqual(events.slice(-2), ['stop:doctor', 'stop:memory']);
  assert.equal(mgr.apps.doctor, undefined);
  assert.equal(mgr.apps.memory, undefined);

  // Loading doctor automatically loads its required dependency memory first.
  assert.equal((await api.post('/extensions/doctor/load', {})).status, 200);
  assert.ok(mgr.apps.memory && mgr.apps.doctor);

  // Installing an external package validates manifest, registers it, and optionally loads it.
  assert.equal((await api.post('/extensions/install', { spec: 'quack-custom-ext@1.2.3', load: true })).status, 201);
  assert.ok(mgr.apps['custom-ext']);

  // Removing a built-in extension is refused with 403 problem+json; removing downloaded extension unloads and uninstalls it.
  const badDel = await api.del('/extensions/memory');
  assert.equal(badDel.status, 403);
  assert.equal(badDel.headers.get('content-type'), 'application/problem+json');
  assert.equal((await api.del('/extensions/custom-ext')).status, 200);
  assert.equal(mgr.apps['custom-ext'], undefined);
  assert.ok(events.includes('uninstall:quack-custom-ext'));
});

test('resolvePackageEntry handles string exports, conditional exports objects, and main fallback', () => {
  const root = dirs.make('quack-ext-entry-');
  const writePkg = (name: string, pkg: Record<string, unknown>) => {
    const dir = join(root, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    return dir;
  };

  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['plain-exp', { version: '1.0.0', exports: './dist/plain.js' }, 'dist/plain.js', '1.0.0'],
    ['@acme/cond-exp', { version: '2.0.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.mjs', default: './dist/index.cjs' } } }, 'dist/index.mjs', '2.0.0'],
    ['nested-exp', { version: '3.0.0', exports: { '.': { node: { import: './esm/node.js' }, default: './cjs/index.cjs' } } }, 'esm/node.js', '3.0.0'],
    ['main-only', { version: '0.1.0', main: './lib/entry.js' }, 'lib/entry.js', '0.1.0'],
  ];
  for (const [name, pkg, rel, version] of cases) {
    const dir = writePkg(name, pkg);
    assert.deepEqual(resolvePackageEntry(root, name), { entryPath: join(dir, rel), version });
  }

  // Path traversal via exports, main, pkgName, or symlink escape is rejected.
  writePkg('evil-rel', { version: '1.0.0', main: '../../evil.js' });
  writePkg('evil-exp', { version: '1.0.0', exports: '../escape.js' });
  const outsideFile = join(root, 'secret-outside.js');
  writeFileSync(outsideFile, 'export default {};\n');
  const dSym = writePkg('evil-sym', { version: '1.0.0', main: './escape.js' });
  symlinkSync(outsideFile, join(dSym, 'escape.js'));
  for (const bad of ['evil-rel', 'evil-exp', '../../outside', 'evil-sym']) {
    assert.throws(() => resolvePackageEntry(root, bad), /escapes package directory/);
  }
});

test('extension manager enforces manifest validation, scoped env, error sanitization, and route CSRF guards', async () => {
  const seenEnvs: Record<string, NodeJS.ProcessEnv> = {};
  const secretValue = 'ghp_secret_leak_test_1234';

  const builtinManifests: ExtensionManifest[] = [
    {
      name: 'github',
      configSchema: [{ key: 'token', label: 'Token', kind: 'secret', envVar: 'GITHUB_TOKEN' }],
      app: (ctx) => {
        seenEnvs.github = { ...ctx.env };
        return { handle: async (_req, res) => { res.writeHead(200).end('ok'); } };
      },
    },
    { name: 'broken', app: () => { throw new Error(`mount failed with ${secretValue}`); } },
  ];

  let nextPkg = { packageName: 'pkg-alpha', manifest: { name: 'alpha', configSchema: [{ key: 'apiKey', label: 'Key', kind: 'secret' as const, envVar: 'ALPHA_KEY' }] } as ExtensionManifest };
  const installer: PackageInstaller = {
    install: async () => ({ packageName: nextPkg.packageName, version: '1.0.0', entryPath: '/fake/entry.js' }),
    uninstall: async () => {},
    loadManifest: async () => nextPkg.manifest,
  };

  const { mgr, api } = await makeMgr({
    deployment: { extensions: { github: {}, broken: {} } },
    builtinManifests,
    installer,
    getExtensionEnv: (name) => (name === 'github' ? { GITHUB_TOKEN: 'only-gh' } : {}),
    sanitizeError: (msg) => msg.replaceAll(secretValue, '[REDACTED]'),
  });

  assert.equal(seenEnvs.github?.GITHUB_TOKEN, 'only-gh');
  assert.equal(seenEnvs.github?.ALPHA_KEY, undefined);

  const brokenNode = mgr.snapshot().nodes.find((n) => n.name === 'broken');
  assert.ok(brokenNode?.error?.includes('[REDACTED]') && !brokenNode?.error?.includes(secretValue));

  // Valid install succeeds, then hijacks, reserved prototype keys, denied envVars, and duplicate envVars are rejected.
  await mgr.install('pkg-alpha');
  const badInstalls: Array<[string, ExtensionManifest, RegExp]> = [
    ['pkg-hijack', { name: 'alpha' }, /already owned by package/],
    ['pkg-proto', { name: 'bad-proto', configSchema: [{ key: '__proto__', label: 'Bad', kind: 'string' }] }, /invalid config schema field key/],
    ['pkg-denied', { name: 'bad-env', configSchema: [{ key: 'opts', label: 'Opts', kind: 'string', envVar: 'NODE_OPTIONS' }] }, /reserved/],
    ['pkg-dup', { name: 'bad-dup', configSchema: [{ key: 'tok', label: 'Tok', kind: 'secret', envVar: 'GITHUB_TOKEN' }] }, /already claimed/],
  ];
  for (const [packageName, manifest, pattern] of badInstalls) {
    nextPkg = { packageName, manifest };
    await assert.rejects(() => mgr.install(packageName), pattern);
  }

  // Route CSRF and protocol-relative URL guards.
  assert.equal((await api.post('/extensions/install', { spec: 'pkg-alpha' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await api.post('/extensions/install', JSON.stringify({ spec: 'pkg-alpha' }), { 'content-type': 'text/plain' })).status, 415);

  const req = Object.assign(Readable.from([]), { method: 'GET', url: '//extensions', headers: {} }) as unknown as IncomingMessage;
  let status = 200;
  const res = Object.assign(new Writable({ write: (_c, _e, done) => done() }), {
    setHeader() {},
    writeHead(code: number) { status = code; return this; },
  }) as unknown as ServerResponse;
  assert.equal(await mgr.routes(req, res), true);
  assert.equal(status, 400);

  // Loading broken extension via HTTP sanitizes error message.
  const loadBroken = await api.post('/extensions/broken/load', {});
  assert.equal(loadBroken.status, 500);
  assert.ok(!loadBroken.text.includes(secretValue) && loadBroken.text.includes('[REDACTED]'));
});

test('detectInstalledPackageName resolves fresh installs, upgrades, and repeated tarball or github installs', () => {
  assert.equal(detectInstalledPackageName({}, { 'quack-foo': '^1.0.0' }, 'quack-foo'), 'quack-foo');
  assert.equal(detectInstalledPackageName({ 'quack-foo': '^1.0.0' }, { 'quack-foo': '^2.0.0' }, 'quack-foo@2'), 'quack-foo');
  assert.equal(detectInstalledPackageName({ 'quack-gh': 'github:acme/quack-gh' }, { 'quack-gh': 'github:acme/quack-gh' }, 'github:acme/quack-gh'), 'quack-gh');
  assert.equal(detectInstalledPackageName({ 'quack-tgz': 'https://example.com/quack-tgz-1.0.0.tgz' }, { 'quack-tgz': 'https://example.com/quack-tgz-1.0.0.tgz' }, 'https://example.com/quack-tgz-1.0.0.tgz'), 'quack-tgz');
});

test('loadedNames includes session-only extensions alongside mounted apps', async () => {
  const { mgr } = await makeMgr({
    deployment: { extensions: { 'with-app': {} } },
    builtinManifests: [
      { name: 'session-only', description: 'Tools only', session: () => [] },
      { name: 'with-app', description: 'Has app', app: () => ({ handle: async () => false, stop: async () => {} }) },
    ],
  });
  const loaded = mgr.loadedNames();
  assert.equal(loaded.has('session-only'), true);
  assert.equal(loaded.has('with-app'), true);
});

test('first-time configuration reload mounts a deferred app extension with its newly saved settings', async () => {
  const dir = dirs.make('quack-ext-deferred-');
  const seenSettings: unknown[] = [];
  const deferredApp: ExtensionManifest = {
    name: 'deferred-app',
    description: 'Deferred until configured',
    configSchema: [{ key: 'league', label: 'League', kind: 'string', required: true }],
    settings: (raw) => (raw && typeof raw === 'object' && typeof (raw as { league?: unknown }).league === 'string' ? [] : ['league is required']),
    app: (ctx) => {
      seenSettings.push(ctx.settings);
      return { handle: async () => false, stop: async () => {} };
    },
  };
  const all: ExtensionManifest[] = [deferredApp, { name: 'session-only', description: 'Tools only', session: () => [] }];
  const store = openConfigStore({ dataDir: dir, manifests: () => all, env: {} });
  cleanups.push(() => store.close());
  let mgrRef: Mgr | undefined;
  const { mgr } = await makeMgr({
    dataDir: dir,
    getDeployment: () => store.toDeploymentFile(appManifestNames(mgrRef?.manifests ?? all)),
    builtinManifests: all,
  });
  mgrRef = mgr;
  assert.equal(mgr.loadedNames().has('deferred-app'), false);
  assert.equal(appManifestNames(all).has('session-only'), false);

  store.setExtensionConfig('deferred-app', { values: { league: '12345' } });
  await mgr.reload('deferred-app');
  assert.equal(mgr.loadedNames().has('deferred-app'), true);
  assert.deepEqual(seenSettings, [{ league: '12345' }]);
});

test('install restricts package spec schemes and remove enforces transitive/builtin guards with RFC 9457 problem+json', async () => {
  const uninstalled: string[] = [];
  const pkgTable = new Map<string, { packageName: string; manifest: ExtensionManifest }>([
    ['@scope/ext-base@^1.0.0', { packageName: '@scope/ext-base', manifest: mkApp('ext-base') }],
    ['https://example.com/ext-child-1.0.0.tgz', { packageName: 'ext-child-pkg', manifest: mkApp('ext-child', { requires: ['ext-base'] }) }],
    ['git+https://github.com/acme/ext-leaf.git#v1.0.0', { packageName: 'ext-leaf-pkg', manifest: mkApp('ext-leaf') }],
    ['github:acme/ext-pinned#main', { packageName: 'ext-pinned-pkg', manifest: mkApp('ext-pinned') }],
  ]);
  const installer = tableInstaller(pkgTable, (pkg) => void uninstalled.push(pkg));
  const builtinCore = mkApp('builtin-core', { requires: ['ext-pinned'] });
  const { dataDir, mgr, api } = await makeMgr({ builtinManifests: [mkApp('builtin-only')], installer });

  const rejectedSpecs = [
    'file:///etc/passwd', 'file:../local-ext', '/tmp/local-ext', './local-ext', '../local-ext',
    'ssh://git@github.com/acme/ext.git', 'git+ssh://git@github.com/acme/ext.git', 'http://example.com/ext.tgz',
    'git+http://example.com/ext.git', 'git://github.com/acme/ext.git', 'acme/ext', 'foo@file:../bar',
    'https://user:pass@example.com/ext.tgz', 'github:acme/..', 'github:acme/ext#../escape',
  ];
  for (const spec of rejectedSpecs) {
    const res = await api.post<{ type: string; status: number; detail: string }>('/extensions/install', { spec });
    assert.equal(res.status, 400, `spec ${spec} must be rejected`);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
    assert.equal(res.json.type, 'about:blank');
    assert.equal(res.json.status, 400);
    assert.match(res.json.detail, /invalid package specifier/);
  }

  for (const spec of pkgTable.keys()) {
    assert.equal((await api.post('/extensions/install', { spec })).status, 201, `allowed spec ${spec} must succeed`);
  }

  // Removing ext-base is blocked even though ext-child is unloaded; RFC 9457 body preserves blockedBy.
  const blocked = await api.del<{ type: string; status: number; blockedBy: string[] }>('/extensions/ext-base');
  assert.equal(blocked.status, 409);
  assert.equal(blocked.headers.get('content-type'), 'application/problem+json');
  assert.equal(blocked.json.type, 'about:blank');
  assert.equal(blocked.json.status, 409);
  assert.deepEqual(blocked.json.blockedBy, ['ext-child']);

  // Cascade removal uninstalls both unloaded dependent ext-child and ext-base cleanly.
  assert.equal((await api.del('/extensions/ext-base?cascade=true')).status, 200);
  assert.deepEqual(uninstalled, ['ext-child-pkg', '@scope/ext-base']);
  assert.equal(mgr.snapshot().nodes.some((n) => n.name === 'ext-base' || n.name === 'ext-child'), false);

  // Simulate a built-in dependent of ext-pinned; cascade removal must fail with 403 and keep ext-pinned intact.
  const { mgr: mgr2, api: api2 } = await makeMgr({ dataDir, builtinManifests: [mkApp('builtin-only'), builtinCore], installer });
  mgr2.manifests.push(mkApp('ext-pinned'));
  assert.equal((await api2.del('/extensions/ext-pinned')).status, 409);
  const builtinCascade = await api2.del<{ blockedBy: string[] }>('/extensions/ext-pinned?cascade=true');
  assert.equal(builtinCascade.status, 403);
  assert.equal(builtinCascade.headers.get('content-type'), 'application/problem+json');
  assert.deepEqual(builtinCascade.json.blockedBy, ['builtin-core']);
});

test('cascade remove saves state after each purged extension so partial failure keeps disk consistent', async () => {
  const pkgs = new Map<string, { packageName: string; manifest: ExtensionManifest }>([
    ['ext-base-pkg', { packageName: 'ext-base-pkg', manifest: mkApp('ext-base') }],
    ['ext-child-pkg', { packageName: 'ext-child-pkg', manifest: mkApp('ext-child', { requires: ['ext-base'] }) }],
  ]);
  const installer = tableInstaller(pkgs, (pkg) => {
    if (pkg === 'ext-base-pkg') throw new Error('disk busy during uninstall');
  });
  const { dataDir, mgr } = await makeMgr({ installer });

  await mgr.install('ext-base-pkg');
  await mgr.install('ext-child-pkg');
  await assert.rejects(() => mgr.remove('ext-base', { cascade: true }), /disk busy during uninstall/);

  const saved = JSON.parse(readFileSync(join(dataDir, 'extensions', 'state.json'), 'utf8')) as { downloaded: Record<string, unknown> };
  assert.equal('ext-child' in saved.downloaded, false, 'already purged dependent must be removed from disk state');
  assert.equal('ext-base' in saved.downloaded, true, 'failed target must remain in disk state');
});

test('POST /extensions/install supports Idempotency-Key and async 202 operations via Prefer: respond-async or ?async=true', async () => {
  let nowMs = Date.parse('2026-12-24T00:00:00Z');
  let installCalls = 0;
  let releasePending: (() => void) | undefined;
  let failNext = false;

  const byEntry = new Map<string, ExtensionManifest>();
  const installer: PackageInstaller = {
    install: async (_dir, spec) => {
      installCalls++;
      if (releasePending) {
        await new Promise<void>((r) => {
          const prev = releasePending;
          releasePending = () => { prev?.(); r(); };
        });
      }
      if (failNext) {
        failNext = false;
        throw new Error('registry failure with secret-tok-9999');
      }
      const pkgName = spec.split('@')[0]!;
      byEntry.set(`/fake/${pkgName}`, mkApp(pkgName.replace(/^quack-/, '')));
      return { packageName: pkgName, version: '1.0.0', entryPath: `/fake/${pkgName}` };
    },
    uninstall: async () => {},
    loadManifest: async (entryPath) => byEntry.get(entryPath)!,
  };

  const { mgr, api } = await makeMgr({
    installer,
    sanitizeError: (msg) => msg.replaceAll('secret-tok-9999', '[REDACTED]'),
    now: () => new Date((nowMs += 1_000)),
  });

  // Synchronous install with Idempotency-Key replays 201 and flags 409 on payload mismatch.
  const sync1 = await api.post('/extensions/install', { spec: 'quack-sync@1.0.0', load: true }, { 'idempotency-key': 'sync-k1' });
  assert.equal(sync1.status, 201);
  assert.equal(sync1.headers.get('idempotency-replayed'), null);
  assert.equal(installCalls, 1);

  const syncReplay = await api.post('/extensions/install', { load: true, spec: 'quack-sync@1.0.0' }, { 'idempotency-key': 'sync-k1' });
  assert.equal(syncReplay.status, 201);
  assert.equal(syncReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(installCalls, 1, 'replayed install must not re-run installer');

  const syncConflict = await api.post<{ code: string }>('/extensions/install', { spec: 'quack-sync@1.0.0', load: false }, { 'idempotency-key': 'sync-k1' });
  assert.equal(syncConflict.status, 409);
  assert.equal(syncConflict.headers.get('content-type'), 'application/problem+json');
  assert.equal(syncConflict.json.code, 'idempotency_conflict');

  // Async install via Prefer: respond-async returns 202 with Location and Retry-After while running.
  releasePending = () => {};
  const asyncRes = await api.post<{ id: string; status: string; spec: string; startedAt: string }>(
    '/extensions/install', { spec: 'quack-async@1.0.0', load: true }, { prefer: 'respond-async', 'idempotency-key': 'async-k1' },
  );
  assert.equal(asyncRes.status, 202);
  const location = asyncRes.headers.get('location')!;
  assert.match(location, /^\/extensions\/operations\/[0-9a-f-]+$/);
  assert.equal(asyncRes.headers.get('retry-after'), '2');
  assert.equal(asyncRes.json.status, 'running');
  assert.equal(asyncRes.json.spec, 'quack-async@1.0.0');
  assert.equal(location, `/extensions/operations/${asyncRes.json.id}`);

  // Retrying async install with same Idempotency-Key replays the same 202 operation without duplicate install.
  const asyncReplay = await api.post('/extensions/install', { spec: 'quack-async@1.0.0', load: true }, { prefer: 'respond-async', 'idempotency-key': 'async-k1' });
  assert.equal(asyncReplay.status, 202);
  assert.equal(asyncReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(asyncReplay.headers.get('location'), location);
  assert.equal(asyncReplay.headers.get('retry-after'), '2');
  assert.equal(installCalls, 2);

  // Polling while running returns 200 status=running.
  const pollRunning = await api.get<{ status: string }>(location);
  assert.equal(pollRunning.status, 200);
  assert.equal(pollRunning.json.status, 'running');

  type OpBody = { status: string; finishedAt?: string; error?: string; result?: { installed: string } };
  const pollUntil = async (loc: string, target: string) => {
    for (let i = 0; i < 20; i++) {
      const op = (await api.get<OpBody>(loc)).json;
      if (op.status === target) return op;
      await new Promise((r) => setImmediate(r));
    }
    return (await api.get<OpBody>(loc)).json;
  };

  // Unblock background install and verify operation transitions to succeeded with result.
  const unblock = releasePending;
  releasePending = undefined;
  unblock();
  const pollDone = await pollUntil(location, 'succeeded');
  assert.equal(pollDone.status, 'succeeded');
  assert.ok(pollDone.finishedAt);
  assert.equal(pollDone.result?.installed, 'async');
  assert.ok(mgr.apps.async);

  // Async install via ?async=true that fails records status=failed with sanitized error.
  failNext = true;
  const asyncFail = await api.post('/extensions/install?async=true', { spec: 'quack-broken@1.0.0' });
  assert.equal(asyncFail.status, 202);
  const failOp = await pollUntil(asyncFail.headers.get('location')!, 'failed');
  assert.equal(failOp.status, 'failed');
  assert.ok(failOp.finishedAt);
  assert.ok(failOp.error?.includes('[REDACTED]') && !failOp.error?.includes('secret-tok-9999'));

  // Unknown operation returns 404 problem+json; invalid spec in async mode fails fast with 400.
  const missingOp = await api.get('/extensions/operations/does-not-exist');
  assert.equal(missingOp.status, 404);
  assert.equal(missingOp.headers.get('content-type'), 'application/problem+json');
  assert.equal((await api.post('/extensions/install?async=true', { spec: 'file:///etc/passwd' })).status, 400);
});
