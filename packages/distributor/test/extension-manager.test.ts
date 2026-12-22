import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { inProcessFetch, type ExtensionManifest } from '@quack/sdk';
import { appStream } from '../src/apps.ts';
import { createExtensionManager, type PackageInstaller } from '../src/extension-manager.ts';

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
  const refused = await fetchApi('http://x/extensions/memory/unload', { method: 'POST', body: '{}' });
  assert.equal(refused.status, 409);
  const refBody = (await refused.json()) as { blockedBy: string[] };
  assert.deepEqual(refBody.blockedBy, ['doctor']);

  // Cascade unload stops doctor before memory.
  const casc = await fetchApi('http://x/extensions/memory/unload', { method: 'POST', body: JSON.stringify({ cascade: true }) });
  assert.equal(casc.status, 200);
  assert.deepEqual(events.slice(-2), ['stop:doctor', 'stop:memory']);
  assert.equal(mgr.apps.doctor, undefined);
  assert.equal(mgr.apps.memory, undefined);

  // Loading doctor automatically loads its required dependency memory first.
  const reload = await fetchApi('http://x/extensions/doctor/load', { method: 'POST', body: '{}' });
  assert.equal(reload.status, 200);
  assert.ok(mgr.apps.memory && mgr.apps.doctor);

  // Installing an external package validates manifest, registers it, and optionally loads it.
  const instRes = await fetchApi('http://x/extensions/install', {
    method: 'POST',
    body: JSON.stringify({ spec: 'quack-custom-ext@1.2.3', load: true }),
  });
  assert.equal(instRes.status, 201);
  assert.ok(mgr.apps['custom-ext']);

  // Removing a built-in extension is refused; removing downloaded extension unloads and uninstalls it.
  const badDel = await fetchApi('http://x/extensions/memory', { method: 'DELETE' });
  assert.equal(badDel.status, 400);
  const okDel = await fetchApi('http://x/extensions/custom-ext', { method: 'DELETE' });
  assert.equal(okDel.status, 200);
  assert.equal(mgr.apps['custom-ext'], undefined);
  assert.ok(events.includes('uninstall:quack-custom-ext'));

  await mgr.stopAll();
});
