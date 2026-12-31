import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { openCatalog, type CatalogEvent } from '@quack/catalog';
import { createDistributor, processDriver, sessionDirName, type HostDriver } from '../src/index.ts';
const servers: Array<() => void> = [];
after(() => servers.forEach((close) => close()));

const created = (key: string): CatalogEvent => ({ seq: 1, id: `session:${key}`, at: 0, type: 'session.created', data: { agent: 'a', createdAt: 0 } });

async function catalogOf(keys: string[]) {
  const catalog = openCatalog({ dataDir: await mkdtemp(join(tmpdir(), 'quack-retire-catalog-')) });
  servers.push(() => void catalog.close());
  for (const key of keys) await catalog.publish(key, [created(key)]);
  return catalog;
}

test('a session pinned before retention existed follows its agent current bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quack-ret-'));
  servers.push(() => void rm(root, { recursive: true, force: true }));
  const [agentsDir, dataDir] = [join(root, 'agents'), join(root, 'data')];
  await mkdir(join(agentsDir, 'reviewer'), { recursive: true });
  await writeFile(join(agentsDir, 'reviewer', 'agent.json'), JSON.stringify({ name: 'reviewer', version: 3, extensions: {}, retention: { idleDays: 14 } }));
  const pinned = join(dataDir, sessionDirName('old'), 'agent-def');
  await mkdir(pinned, { recursive: true });
  await writeFile(join(pinned, 'agent.json'), JSON.stringify({ name: 'reviewer', version: 2 }));
  await writeFile(join(dataDir, sessionDirName('old'), 'session-key'), 'old');
  await writeFile(join(dataDir, sessionDirName('old'), 'agent'), 'reviewer');
  assert.deepEqual(await processDriver({ command: [], dataDir, agentsDir }).pinned('old'), { version: 2, retention: { idleDays: 14 } });
});

test('an invocation racing a delete waits for it and then starts a fresh session', async () => {
  const log: string[] = [];
  let enteredRemove = () => {};
  const inRemove = new Promise<void>((r) => (enteredRemove = r));
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let sawInvoke = () => {};
  const seen = new Promise<void>((r) => (sawInvoke = r));
  const upstream = createServer((_req, res) => res.end('{}')).listen(0, '127.0.0.1');
  servers.push(() => upstream.close());
  await new Promise((r) => upstream.once('listening', r));
  const driver = {
    running: () => [], wakes: async () => [], stop: async () => {}, setWake: async () => {}, credential: () => undefined,
    remove: async () => { enteredRemove(); await gate; log.push('remove'); return true; },
    ensure: async () => { log.push('ensure'); return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`; },
  } as unknown as HostDriver;
  const server = createDistributor(driver, {
    catalog: await catalogOf(['old']),
    routes: async (req) => { if (req.method === 'POST') sawInvoke(); return false; },
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  servers.push(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sessions/old`;
  const deleted = fetch(url, { method: 'DELETE' });
  await inRemove;
  const invoked = fetch(`${url}/invocations`, { method: 'POST', body: '{}' });
  await seen;
  await new Promise((r) => setImmediate(r));
  release();
  assert.equal((await deleted).status, 200);
  assert.equal((await invoked).status, 200);
  assert.deepEqual(log, ['remove', 'ensure']);
});

