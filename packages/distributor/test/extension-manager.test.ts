import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { inProcessFetch, type ExtensionManifest } from '@quack/sdk';
import { appStream } from '../src/apps.ts';
import { openConfigStore } from '../src/config-store.ts';
import { appManifestNames, createExtensionManager, detectInstalledPackageName, resolvePackageEntry, type PackageInstaller } from '../src/extension-manager.ts';

const JSON_HEADERS = { 'content-type': 'application/json' };

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('createExtensionManager mounts in topo order, guards unload on dependents, supports cascade/load, and installs/removes external packages', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quack-ext-mgr-'));
  dirs.push(dataDir);
  const events: string[] = [];

  const mkManifest = (name: string, extra: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
    name,
    ...extra,
    app: () => ({
      start: () => { events.push(`start:${name}`); },
      stop: () => { events.push(`stop:${name}`); },
      handle: async (_req, res) => { res.writeHead(200).end(name); },
    }),
  });

  const externalManifest = mkManifest('custom-ext', { requires: ['memory'] });
  const installer: PackageInstaller = {
    install: async (_dir, spec) => ({ packageName: 'quack-custom-ext', version: '1.2.3', entryPath: `/fake/${spec}` }),
    uninstall: async () => { events.push('uninstall:quack-custom-ext'); },
    loadManifest: async () => externalManifest,
  };

  const builtinManifests = [
    mkManifest('memory'),
    mkManifest('doctor', { requires: ['memory'] }),
    mkManifest('standalone'),
  ];

  const mgr = await createExtensionManager({
    dataDir,
    deployment: { extensions: { doctor: {}, memory: {} } },
    builtinManifests,
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
    now: () => new Date('2026-12-22T21:00:00Z'),
  });

  await mgr.startAll();
  assert.deepEqual(events, ['start:memory', 'start:doctor'], 'dependencies start before dependents');

  const fetchApi = inProcessFetch(async (req, res) => {
    const handled = await mgr.routes(req, res);
    if (!handled) res.writeHead(404).end('not found');
  });

  // GET /extensions exposes nodes, edges, state, and blockedBy.
  const listRes = await fetchApi('http://x/extensions');
  assert.equal(listRes.status, 200);
  const snap = (await listRes.json()) as { nodes: Array<{ name: string; state: string; blockedBy: string[]; source: string }>; edges: unknown[] };
  assert.equal(snap.nodes.find((n) => n.name === 'memory')?.state, 'loaded');
  assert.deepEqual(snap.nodes.find((n) => n.name === 'memory')?.blockedBy, ['doctor']);
  assert.equal(snap.nodes.find((n) => n.name === 'standalone')?.state, 'unloaded');

  // Unloading memory without cascade is refused with 409 naming doctor.
  const refused = await fetchApi('http://x/extensions/memory/unload', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(refused.status, 409);
  const refBody = (await refused.json()) as { blockedBy: string[] };
  assert.deepEqual(refBody.blockedBy, ['doctor']);

  // Cascade unload stops doctor before memory.
  const casc = await fetchApi('http://x/extensions/memory/unload', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ cascade: true }) });
  assert.equal(casc.status, 200);
  assert.deepEqual(events.slice(-2), ['stop:doctor', 'stop:memory']);
  assert.equal(mgr.apps.doctor, undefined);
  assert.equal(mgr.apps.memory, undefined);

  // Loading doctor automatically loads its required dependency memory first.
  const reload = await fetchApi('http://x/extensions/doctor/load', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(reload.status, 200);
  assert.ok(mgr.apps.memory && mgr.apps.doctor);

  // Installing an external package validates manifest, registers it, and optionally loads it.
  const instRes = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ spec: 'quack-custom-ext@1.2.3', load: true }),
  });
  assert.equal(instRes.status, 201);
  assert.ok(mgr.apps['custom-ext']);

  // Removing a built-in extension is refused with 403 problem+json; removing downloaded extension unloads and uninstalls it.
  const badDel = await fetchApi('http://x/extensions/memory', { method: 'DELETE' });
  assert.equal(badDel.status, 403);
  assert.equal(badDel.headers.get('content-type'), 'application/problem+json');
  const okDel = await fetchApi('http://x/extensions/custom-ext', { method: 'DELETE' });
  assert.equal(okDel.status, 200);
  assert.equal(mgr.apps['custom-ext'], undefined);
  assert.ok(events.includes('uninstall:quack-custom-ext'));

  await mgr.stopAll();
});

test('resolvePackageEntry handles string exports, conditional exports objects, and main fallback', () => {
  const root = mkdtempSync(join(tmpdir(), 'quack-ext-entry-'));
  dirs.push(root);
  const writePkg = (name: string, pkg: Record<string, unknown>) => {
    const dir = join(root, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    return dir;
  };

  const d1 = writePkg('plain-exp', { version: '1.0.0', exports: './dist/plain.js' });
  assert.deepEqual(resolvePackageEntry(root, 'plain-exp'), { entryPath: join(d1, 'dist/plain.js'), version: '1.0.0' });

  const d2 = writePkg('@acme/cond-exp', {
    version: '2.0.0',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.mjs', default: './dist/index.cjs' } },
  });
  assert.deepEqual(resolvePackageEntry(root, '@acme/cond-exp'), { entryPath: join(d2, 'dist/index.mjs'), version: '2.0.0' });

  const d3 = writePkg('nested-exp', {
    version: '3.0.0',
    exports: { '.': { node: { import: './esm/node.js' }, default: './cjs/index.cjs' } },
  });
  assert.deepEqual(resolvePackageEntry(root, 'nested-exp'), { entryPath: join(d3, 'esm/node.js'), version: '3.0.0' });

  const d4 = writePkg('main-only', { version: '0.1.0', main: './lib/entry.js' });
  assert.deepEqual(resolvePackageEntry(root, 'main-only'), { entryPath: join(d4, 'lib/entry.js'), version: '0.1.0' });

  // Path traversal via exports, main, pkgName, or symlink escape is rejected.
  writePkg('evil-rel', { version: '1.0.0', main: '../../evil.js' });
  assert.throws(() => resolvePackageEntry(root, 'evil-rel'), /escapes package directory/);

  writePkg('evil-exp', { version: '1.0.0', exports: '../escape.js' });
  assert.throws(() => resolvePackageEntry(root, 'evil-exp'), /escapes package directory/);

  assert.throws(() => resolvePackageEntry(root, '../../outside'), /escapes package directory/);

  const outsideFile = join(root, 'secret-outside.js');
  writeFileSync(outsideFile, 'export default {};\n');
  const dSym = writePkg('evil-sym', { version: '1.0.0', main: './escape.js' });
  symlinkSync(outsideFile, join(dSym, 'escape.js'));
  assert.throws(() => resolvePackageEntry(root, 'evil-sym'), /escapes package directory/);
});

test('extension manager enforces manifest validation, scoped env, error sanitization, and route CSRF guards', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quack-ext-sec-'));
  dirs.push(dataDir);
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
    {
      name: 'broken',
      app: () => { throw new Error(`mount failed with ${secretValue}`); },
    },
  ];

  let nextPkg = { packageName: 'pkg-alpha', manifest: { name: 'alpha', configSchema: [{ key: 'apiKey', label: 'Key', kind: 'secret' as const, envVar: 'ALPHA_KEY' }] } as ExtensionManifest };
  const installer: PackageInstaller = {
    install: async () => ({ packageName: nextPkg.packageName, version: '1.0.0', entryPath: '/fake/entry.js' }),
    uninstall: async () => {},
    loadManifest: async () => nextPkg.manifest,
  };

  const mgr = await createExtensionManager({
    dataDir,
    deployment: { extensions: { github: {}, broken: {} } },
    builtinManifests,
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
    getExtensionEnv: (name) => (name === 'github' ? { GITHUB_TOKEN: 'only-gh' } : {}),
    sanitizeError: (msg) => msg.replaceAll(secretValue, '[REDACTED]'),
  });

  // Scoped env gives github only its own env vars.
  assert.equal(seenEnvs.github?.GITHUB_TOKEN, 'only-gh');
  assert.equal(seenEnvs.github?.ALPHA_KEY, undefined);

  // Boot error recorded in snapshot is sanitized.
  const brokenNode = mgr.snapshot().nodes.find((n) => n.name === 'broken');
  assert.ok(brokenNode?.error?.includes('[REDACTED]'));
  assert.ok(!brokenNode?.error?.includes(secretValue));

  // Valid install succeeds, then a different package claiming the same manifest.name is rejected with 409.
  await mgr.install('pkg-alpha');
  nextPkg = { packageName: 'pkg-hijack', manifest: { name: 'alpha' } };
  await assert.rejects(() => mgr.install('pkg-hijack'), /already owned by package/);

  // Reserved prototype keys, denied envVars, and duplicate envVars are rejected.
  nextPkg = { packageName: 'pkg-proto', manifest: { name: 'bad-proto', configSchema: [{ key: '__proto__', label: 'Bad', kind: 'string' }] } };
  await assert.rejects(() => mgr.install('pkg-proto'), /invalid config schema field key/);

  nextPkg = { packageName: 'pkg-denied', manifest: { name: 'bad-env', configSchema: [{ key: 'opts', label: 'Opts', kind: 'string', envVar: 'NODE_OPTIONS' }] } };
  await assert.rejects(() => mgr.install('pkg-denied'), /reserved/);

  nextPkg = { packageName: 'pkg-dup', manifest: { name: 'bad-dup', configSchema: [{ key: 'tok', label: 'Tok', kind: 'secret', envVar: 'GITHUB_TOKEN' }] } };
  await assert.rejects(() => mgr.install('pkg-dup'), /already claimed/);

  // Route CSRF and protocol-relative URL guards.
  const fetchApi = inProcessFetch(async (req, res) => {
    const handled = await mgr.routes(req, res);
    if (!handled) res.writeHead(404).end('not found');
  });
  const csPost = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ spec: 'pkg-alpha' }),
  });
  assert.equal(csPost.status, 403);

  const badCt = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ spec: 'pkg-alpha' }),
  });
  assert.equal(badCt.status, 415);

  const req = Object.assign(Readable.from([]), { method: 'GET', url: '//extensions', headers: {} }) as unknown as IncomingMessage;
  let status = 200;
  const res = Object.assign(new Writable({ write: (_c, _e, done) => done() }), {
    setHeader() {},
    writeHead(code: number) { status = code; return this; },
  }) as unknown as ServerResponse;
  assert.equal(await mgr.routes(req, res), true);
  assert.equal(status, 400);

  // Loading broken extension via HTTP sanitizes error message.
  const loadBroken = await fetchApi('http://x/extensions/broken/load', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(loadBroken.status, 500);
  const brokenText = await loadBroken.text();
  assert.ok(!brokenText.includes(secretValue));
  assert.ok(brokenText.includes('[REDACTED]'));

  await mgr.stopAll();
});

test('detectInstalledPackageName resolves fresh installs, upgrades, and repeated tarball or github installs', () => {
  assert.equal(detectInstalledPackageName({}, { 'quack-foo': '^1.0.0' }, 'quack-foo'), 'quack-foo');
  assert.equal(detectInstalledPackageName({ 'quack-foo': '^1.0.0' }, { 'quack-foo': '^2.0.0' }, 'quack-foo@2'), 'quack-foo');
  assert.equal(
    detectInstalledPackageName(
      { 'quack-gh': 'github:acme/quack-gh' },
      { 'quack-gh': 'github:acme/quack-gh' },
      'github:acme/quack-gh',
    ),
    'quack-gh',
  );
  assert.equal(
    detectInstalledPackageName(
      { 'quack-tgz': 'https://example.com/quack-tgz-1.0.0.tgz' },
      { 'quack-tgz': 'https://example.com/quack-tgz-1.0.0.tgz' },
      'https://example.com/quack-tgz-1.0.0.tgz',
    ),
    'quack-tgz',
  );
});

test('loadedNames includes session-only extensions alongside mounted apps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ext-loaded-'));
  const sessionOnly: ExtensionManifest = { name: 'session-only', description: 'Tools only', session: () => [] };
  const appExt: ExtensionManifest = {
    name: 'with-app',
    description: 'Has app',
    app: () => ({ handle: async () => false, stop: async () => {} }),
  };
  const mgr = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: { 'with-app': {} } },
    builtinManifests: [sessionOnly, appExt],
    distributorUrl: 'http://distributor.local',
    distributor: async () => {},
    stream: appStream(async () => new Set()),
  });
  const loaded = mgr.loadedNames();
  assert.equal(loaded.has('session-only'), true);
  assert.equal(loaded.has('with-app'), true);
  await mgr.stopAll();
  rmSync(dir, { recursive: true, force: true });
});

test('first-time configuration reload mounts a deferred app extension with its newly saved settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ext-deferred-'));
  dirs.push(dir);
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
  const sessionOnly: ExtensionManifest = { name: 'session-only', description: 'Tools only', session: () => [] };
  const all = [deferredApp, sessionOnly];
  const store = openConfigStore({ dataDir: dir, manifests: () => all, env: {} });
  let mgrRef: Awaited<ReturnType<typeof createExtensionManager>> | undefined;
  const appDeployment = () => store.toDeploymentFile(appManifestNames(mgrRef?.manifests ?? all));
  // Initial boot: deferred-app is absent from deployment.extensions (unconfigured) and not explicitly unloaded.
  const mgr = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: {} },
    getDeployment: appDeployment,
    builtinManifests: all,
    distributorUrl: 'http://distributor.local',
    distributor: async () => {},
    stream: appStream(async () => new Set()),
  });
  mgrRef = mgr;
  assert.equal(mgr.loadedNames().has('deferred-app'), false);
  assert.equal(appManifestNames(all).has('session-only'), false);

  // Saving config for the first time and triggering reload must supply the new settings and mount the app.
  store.setExtensionConfig('deferred-app', { values: { league: '12345' } });
  await mgr.reload('deferred-app');
  assert.equal(mgr.loadedNames().has('deferred-app'), true);
  assert.deepEqual(seenSettings, [{ league: '12345' }]);

  await mgr.stopAll();
  store.close();
});

test('install restricts package spec schemes and remove enforces transitive/builtin guards with RFC 9457 problem+json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ext-hardening-'));
  dirs.push(dir);
  const uninstalled: string[] = [];
  const mkApp = (name: string, extra: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
    name,
    ...extra,
    app: () => ({ handle: async (_req, res) => { res.writeHead(200).end(name); } }),
  });

  const pkgTable = new Map<string, { packageName: string; manifest: ExtensionManifest }>([
    ['@scope/ext-base@^1.0.0', { packageName: '@scope/ext-base', manifest: mkApp('ext-base') }],
    ['https://example.com/ext-child-1.0.0.tgz', { packageName: 'ext-child-pkg', manifest: mkApp('ext-child', { requires: ['ext-base'] }) }],
    ['git+https://github.com/acme/ext-leaf.git#v1.0.0', { packageName: 'ext-leaf-pkg', manifest: mkApp('ext-leaf') }],
    ['github:acme/ext-pinned#main', { packageName: 'ext-pinned-pkg', manifest: mkApp('ext-pinned') }],
  ]);
  const byEntry = new Map<string, ExtensionManifest>();
  const installer: PackageInstaller = {
    install: async (_dir, spec) => {
      const entry = pkgTable.get(spec);
      if (!entry) throw new Error(`unexpected spec: ${spec}`);
      byEntry.set(`/fake/${entry.packageName}`, entry.manifest);
      return { packageName: entry.packageName, version: '1.0.0', entryPath: `/fake/${entry.packageName}` };
    },
    uninstall: async (_dir, packageName) => { uninstalled.push(packageName); },
    loadManifest: async (entryPath) => byEntry.get(entryPath)!,
  };

  // Built-in extension depends on downloaded `ext-pinned` once installed (simulated via optional -> hard dep test).
  const builtinCore = mkApp('builtin-core', { requires: ['ext-pinned'] });
  const mgr = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: {} },
    builtinManifests: [mkApp('builtin-only')],
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
  });

  const fetchApi = inProcessFetch(async (req, res) => {
    const handled = await mgr.routes(req, res);
    if (!handled) res.writeHead(404).end('not found');
  });

  const rejectedSpecs = [
    'file:///etc/passwd',
    'file:../local-ext',
    '/tmp/local-ext',
    './local-ext',
    '../local-ext',
    'ssh://git@github.com/acme/ext.git',
    'git+ssh://git@github.com/acme/ext.git',
    'http://example.com/ext.tgz',
    'git+http://example.com/ext.git',
    'git://github.com/acme/ext.git',
    'acme/ext',
    'foo@file:../bar',
    'https://user:pass@example.com/ext.tgz',
    'github:acme/..',
    'github:acme/ext#../escape',
  ];
  for (const spec of rejectedSpecs) {
    const res = await fetchApi('http://x/extensions/install', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ spec }),
    });
    assert.equal(res.status, 400, `spec ${spec} must be rejected`);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
    const problem = (await res.json()) as { type: string; status: number; detail: string };
    assert.equal(problem.type, 'about:blank');
    assert.equal(problem.status, 400);
    assert.match(problem.detail, /invalid package specifier/);
  }

  for (const spec of pkgTable.keys()) {
    const res = await fetchApi('http://x/extensions/install', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ spec }),
    });
    assert.equal(res.status, 201, `allowed spec ${spec} must succeed`);
  }

  // Removing ext-base is blocked even though ext-child is unloaded; RFC 9457 body preserves blockedBy.
  const blocked = await fetchApi('http://x/extensions/ext-base', { method: 'DELETE' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.headers.get('content-type'), 'application/problem+json');
  const blockedBody = (await blocked.json()) as { type: string; status: number; blockedBy: string[] };
  assert.equal(blockedBody.type, 'about:blank');
  assert.equal(blockedBody.status, 409);
  assert.deepEqual(blockedBody.blockedBy, ['ext-child']);

  // Cascade removal uninstalls both unloaded dependent ext-child and ext-base cleanly.
  const cascaded = await fetchApi('http://x/extensions/ext-base?cascade=true', { method: 'DELETE' });
  assert.equal(cascaded.status, 200);
  assert.deepEqual(uninstalled, ['ext-child-pkg', '@scope/ext-base']);
  assert.equal(mgr.snapshot().nodes.some((n) => n.name === 'ext-base' || n.name === 'ext-child'), false);

  // Simulate a built-in dependent of ext-pinned; cascade removal must fail with 403 and keep ext-pinned intact.
  const mgr2 = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: {} },
    builtinManifests: [mkApp('builtin-only'), builtinCore],
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
  });
  const fetchApi2 = inProcessFetch(async (req, res) => {
    const handled = await mgr2.routes(req, res);
    if (!handled) res.writeHead(404).end('not found');
  });
  // Restore ext-pinned into mgr2's manifests for the built-in dependent guard test.
  mgr2.manifests.push(mkApp('ext-pinned'));

  const noCascade = await fetchApi2('http://x/extensions/ext-pinned', { method: 'DELETE' });
  assert.equal(noCascade.status, 409);
  const builtinCascade = await fetchApi2('http://x/extensions/ext-pinned?cascade=true', { method: 'DELETE' });
  assert.equal(builtinCascade.status, 403);
  assert.equal(builtinCascade.headers.get('content-type'), 'application/problem+json');
  const bcBody = (await builtinCascade.json()) as { blockedBy: string[] };
  assert.deepEqual(bcBody.blockedBy, ['builtin-core']);

  await mgr.stopAll();
  await mgr2.stopAll();
});

test('cascade remove saves state after each purged extension so partial failure keeps disk consistent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ext-partial-cascade-'));
  dirs.push(dir);
  const mkApp = (name: string, extra: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
    name,
    ...extra,
    app: () => ({ handle: async (_req, res) => { res.writeHead(200).end(name); } }),
  });
  const pkgs = new Map<string, { packageName: string; manifest: ExtensionManifest }>([
    ['ext-base-pkg', { packageName: 'ext-base-pkg', manifest: mkApp('ext-base') }],
    ['ext-child-pkg', { packageName: 'ext-child-pkg', manifest: mkApp('ext-child', { requires: ['ext-base'] }) }],
  ]);
  const byEntry = new Map<string, ExtensionManifest>();
  const installer: PackageInstaller = {
    install: async (_dir, spec) => {
      const entry = pkgs.get(spec)!;
      byEntry.set(`/fake/${entry.packageName}`, entry.manifest);
      return { packageName: entry.packageName, version: '1.0.0', entryPath: `/fake/${entry.packageName}` };
    },
    uninstall: async (_dir, packageName) => {
      if (packageName === 'ext-base-pkg') throw new Error('disk busy during uninstall');
    },
    loadManifest: async (entryPath) => byEntry.get(entryPath)!,
  };
  const mgr = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: {} },
    builtinManifests: [],
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
  });

  await mgr.install('ext-base-pkg');
  await mgr.install('ext-child-pkg');
  await assert.rejects(() => mgr.remove('ext-base', { cascade: true }), /disk busy during uninstall/);

  const saved = JSON.parse(readFileSync(join(dir, 'extensions', 'state.json'), 'utf8')) as { downloaded: Record<string, unknown> };
  assert.equal('ext-child' in saved.downloaded, false, 'already purged dependent must be removed from disk state');
  assert.equal('ext-base' in saved.downloaded, true, 'failed target must remain in disk state');

  await mgr.stopAll();
});

test('POST /extensions/install supports Idempotency-Key and async 202 operations via Prefer: respond-async or ?async=true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ext-async-'));
  dirs.push(dir);
  let nowMs = Date.parse('2026-12-24T00:00:00Z');
  let installCalls = 0;
  let releasePending: (() => void) | undefined;
  let failNext = false;

  const mkApp = (name: string): ExtensionManifest => ({
    name,
    app: () => ({ handle: async (_req, res) => { res.writeHead(200).end(name); } }),
  });
  const byEntry = new Map<string, ExtensionManifest>();
  const installer: PackageInstaller = {
    install: async (_dir, spec) => {
      installCalls++;
      if (releasePending) {
        const wait = new Promise<void>((r) => {
          const prev = releasePending;
          releasePending = () => { prev?.(); r(); };
        });
        await wait;
      }
      if (failNext) {
        failNext = false;
        throw new Error('registry failure with secret-tok-9999');
      }
      const pkgName = spec.split('@')[0]!;
      const extName = pkgName.replace(/^quack-/, '');
      byEntry.set(`/fake/${pkgName}`, mkApp(extName));
      return { packageName: pkgName, version: '1.0.0', entryPath: `/fake/${pkgName}` };
    },
    uninstall: async () => {},
    loadManifest: async (entryPath) => byEntry.get(entryPath)!,
  };

  const mgr = await createExtensionManager({
    dataDir: dir,
    deployment: { extensions: {} },
    builtinManifests: [],
    distributorUrl: 'http://dist.local',
    distributor: (_req, res) => { res.writeHead(200).end('{}'); },
    stream: appStream(async () => new Set()),
    installer,
    sanitizeError: (msg) => msg.replaceAll('secret-tok-9999', '[REDACTED]'),
    now: () => new Date((nowMs += 1_000)),
  });
  const fetchApi = inProcessFetch(async (req, res) => {
    const handled = await mgr.routes(req, res);
    if (!handled) res.writeHead(404).end('not found');
  });

  // Synchronous install with Idempotency-Key replays 201 and flags 409 on payload mismatch.
  const sync1 = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'sync-k1' },
    body: JSON.stringify({ spec: 'quack-sync@1.0.0', load: true }),
  });
  assert.equal(sync1.status, 201);
  assert.equal(sync1.headers.get('idempotency-replayed'), null);
  assert.equal(installCalls, 1);

  const syncReplay = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'sync-k1' },
    body: JSON.stringify({ load: true, spec: 'quack-sync@1.0.0' }),
  });
  assert.equal(syncReplay.status, 201);
  assert.equal(syncReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(installCalls, 1, 'replayed install must not re-run installer');

  const syncConflict = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'sync-k1' },
    body: JSON.stringify({ spec: 'quack-sync@1.0.0', load: false }),
  });
  assert.equal(syncConflict.status, 409);
  assert.equal(syncConflict.headers.get('content-type'), 'application/problem+json');
  assert.equal(((await syncConflict.json()) as { code: string }).code, 'idempotency_conflict');

  // Async install via Prefer: respond-async returns 202 with Location and Retry-After while running.
  releasePending = () => {};
  const asyncRes = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, prefer: 'respond-async', 'idempotency-key': 'async-k1' },
    body: JSON.stringify({ spec: 'quack-async@1.0.0', load: true }),
  });
  assert.equal(asyncRes.status, 202);
  const location = asyncRes.headers.get('location')!;
  assert.match(location, /^\/extensions\/operations\/[0-9a-f-]+$/);
  assert.equal(asyncRes.headers.get('retry-after'), '2');
  const opInit = (await asyncRes.json()) as { id: string; status: string; spec: string; startedAt: string };
  assert.equal(opInit.status, 'running');
  assert.equal(opInit.spec, 'quack-async@1.0.0');
  assert.equal(location, `/extensions/operations/${opInit.id}`);

  // Retrying async install with same Idempotency-Key replays the same 202 operation without duplicate install.
  const asyncReplay = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    headers: { ...JSON_HEADERS, prefer: 'respond-async', 'idempotency-key': 'async-k1' },
    body: JSON.stringify({ spec: 'quack-async@1.0.0', load: true }),
  });
  assert.equal(asyncReplay.status, 202);
  assert.equal(asyncReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(asyncReplay.headers.get('location'), location);
  assert.equal(asyncReplay.headers.get('retry-after'), '2');
  assert.equal(installCalls, 2);

  // Polling while running returns 200 status=running.
  const pollRunning = await fetchApi(`http://x${location}`);
  assert.equal(pollRunning.status, 200);
  assert.equal(((await pollRunning.json()) as { status: string }).status, 'running');

  // Unblock background install and verify operation transitions to succeeded with result.
  const unblock = releasePending;
  releasePending = undefined;
  unblock();
  for (let i = 0; i < 20; i++) {
    const check = await fetchApi(`http://x${location}`);
    const body = (await check.json()) as { status: string; finishedAt?: string; result?: { installed: string } };
    if (body.status === 'succeeded') {
      assert.ok(body.finishedAt);
      assert.equal(body.result?.installed, 'async');
      break;
    }
    await new Promise((r) => setImmediate(r));
  }
  const pollDone = (await (await fetchApi(`http://x${location}`)).json()) as { status: string; result?: { installed: string } };
  assert.equal(pollDone.status, 'succeeded');
  assert.equal(pollDone.result?.installed, 'async');
  assert.ok(mgr.apps.async);

  // Async install via ?async=true that fails records status=failed with sanitized error.
  failNext = true;
  const asyncFail = await fetchApi('http://x/extensions/install?async=true', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ spec: 'quack-broken@1.0.0' }),
  });
  assert.equal(asyncFail.status, 202);
  const failLoc = asyncFail.headers.get('location')!;
  for (let i = 0; i < 20; i++) {
    const check = (await (await fetchApi(`http://x${failLoc}`)).json()) as { status: string; error?: string; finishedAt?: string };
    if (check.status === 'failed') break;
    await new Promise((r) => setImmediate(r));
  }
  const failOp = (await (await fetchApi(`http://x${failLoc}`)).json()) as { status: string; error?: string; finishedAt?: string };
  assert.equal(failOp.status, 'failed');
  assert.ok(failOp.finishedAt);
  assert.ok(failOp.error?.includes('[REDACTED]'));
  assert.ok(!failOp.error?.includes('secret-tok-9999'));

  // Unknown operation returns 404 problem+json; invalid spec in async mode fails fast with 400.
  const missingOp = await fetchApi('http://x/extensions/operations/does-not-exist');
  assert.equal(missingOp.status, 404);
  assert.equal(missingOp.headers.get('content-type'), 'application/problem+json');

  const badAsync = await fetchApi('http://x/extensions/install?async=true', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ spec: 'file:///etc/passwd' }),
  });
  assert.equal(badAsync.status, 400);

  await mgr.stopAll();
});
