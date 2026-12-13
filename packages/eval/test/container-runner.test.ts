import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { dockerApi, dockerGate, sessionDirName, type SessionContainers } from '@quack/distributor/containers';
import { runContainerTrial } from '../src/container-runner.ts';

const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const fn of cleanups) await fn();
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}

async function fakeGate(policy: SessionContainers) {
  const created: Array<{ name: string; body: Record<string, unknown> }> = [];
  const waiters = new Map<string, () => void>();
  const containers = new Map<string, { Id: string; Name: string; Labels: Record<string, string> }>();
  let ids = 0;
  const dockerd = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> : undefined;
      const url = new URL(req.url!, 'http://d');
      const send = (status: number, json?: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(json === undefined ? undefined : JSON.stringify(json));
      if (url.pathname === '/containers/create') {
        const name = url.searchParams.get('name')!;
        const c = { Id: `id${++ids}`, Name: name, Labels: (body?.Labels as Record<string, string>) ?? {} };
        containers.set(c.Id, c);
        created.push({ name, body: body ?? {} });
        return send(201, { Id: c.Id });
      }
      const [, , ref, action] = url.pathname.split('/');
      const c = [...containers.values()].find((x) => x.Id === ref || x.Name === ref);
      if (!c) return send(404, { message: 'no such container' });
      if (action === 'json') return send(200, { Id: c.Id, Config: { Labels: c.Labels } });
      if (action === 'wait') return new Promise<void>((r) => waiters.set(c.Id, r)).then(() => send(200, { StatusCode: 0 }));
      if (action !== 'start') {
        containers.delete(c.Id);
        waiters.get(c.Id)?.();
      }
      return send(204);
    })();
  });
  const dPort = await listen(dockerd);
  const gPort = await listen(dockerGate(policy, dockerApi({ host: '127.0.0.1', port: dPort })));
  return { created, containers, api: dockerApi({ host: '127.0.0.1', port: gPort }) };
}

test('runContainerTrial launches via docker-gate with eval-sessions subpath, proxies providers/doubles, and strips secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-ctr-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const sessionKey = 'eval:run_1:case_1:0';
  const sessionDir = join(dir, 'eval-sessions', sessionDirName(sessionKey));
  mkdirSync(join(sessionDir, '.git-mirror'), { recursive: true });
  const hostTokenFile = join(dir, 'listener-token');
  writeFileSync(hostTokenFile, 'double-secret', { mode: 0o600 });

  let seenProviderAuth = '';
  const providerPort = await listen(createServer((req, res) => {
    seenProviderAuth = req.headers.authorization ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  }));
  let seenDoublePath = '';
  const doublePort = await listen(createServer((req, res) => {
    seenDoublePath = req.url ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pr: 1 }));
  }));

  let capturedEnv: Record<string, string> = {};
  const policy: SessionContainers = { image: 'quack:pinned', runtime: 'runsc', network: 'quack-sessions', data: { volume: 'quack-data' } };
  const gate = await fakeGate(policy);

  const runtimePort = await listen(createServer((req, res) => {
    void (async () => {
      if (req.url === '/ping') return void res.writeHead(200).end('ok');
      if (req.url === '/invocations') {
        // Simulate the sandboxed container calling both the proxied model provider and the bridged eval double.
        const envEntries = (gate.created.at(-1)!.body.Env as string[]).map((e) => {
          const i = e.indexOf('=');
          return [e.slice(0, i), e.slice(i + 1)] as const;
        });
        capturedEnv = Object.fromEntries(envEntries);
        const dep = JSON.parse(readFileSync(join(sessionDir, 'deployment.json'), 'utf8')) as { providers: { local: { baseUrl: string } } };
        await fetch(`${dep.providers.local.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${capturedEnv.QUACK_LOCAL_API_KEY}` }, body: '{}' });
        await fetch(`${capturedEnv.QUACK_SESSION_LISTENER_URL}/apps/github/pulls/o/r/1`);
        if (capturedEnv.QUACK_LAUNCH_TOKEN_FILE) {
          const mode = statSync(join(sessionDir, '.eval-quack_launch_token_file')).mode & 0o777;
          assert.equal(mode, 0o600);
        }
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'done', answer: 'ok' }));
      }
      res.writeHead(404).end();
    })();
  }));

  const hostEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker',
    QUACK_SESSION_IMAGE: 'quack:pinned',
    QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions',
    QUACK_DATA_VOLUME: 'quack-data',
    QUACK_SESSION_DISTRIBUTOR_URL: 'http://127.0.0.1:8081',
    QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128',
    QUACK_LOCAL_API_KEY: 'real-provider-secret',
    QUACK_EXA_API_KEY: 'real-exa-secret',
  };
  const deployment = { providers: { local: { baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKeyEnv: 'QUACK_LOCAL_API_KEY' } } };

  const out = await runContainerTrial({
    sessionKey,
    sessionDir,
    body: { agentKind: 'reviewer', inputs: ['Review PR'], fixture: { docs: {} } },
    env: {
      QUACK_SESSION_LISTENER_URL: `http://127.0.0.1:${doublePort}`,
      QUACK_LAUNCH_TOKEN_FILE: hostTokenFile,
      QUACK_GITHUB_GIT_BASE_URL: join(sessionDir, '.git-mirror'),
    },
    deployment: deployment as never,
    environment: { networkMode: 'live' },
    writeAgent: (outDir) => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'agent.json'), '{}');
    },
    deadline: Date.now() + 30_000,
    now: () => Date.now(),
    hostEnv,
    seams: { api: gate.api, bindHost: '127.0.0.1', urlFor: () => `http://127.0.0.1:${runtimePort}`, sleep: async () => {} },
  });

  assert.equal(out.error, undefined);
  assert.equal(gate.created.length, 1);
  assert.equal(gate.containers.size, 0, 'container is stopped after trial finishes');
  assert.equal(seenProviderAuth, 'Bearer real-provider-secret', 'bridge injects real provider key server-side');
  assert.equal(seenDoublePath, '/apps/github/pulls/o/r/1', 'bridge forwards eval double requests');
  assert.notEqual(capturedEnv.QUACK_LOCAL_API_KEY, 'real-provider-secret', 'container never receives real provider key');
  assert.notEqual(capturedEnv.QUACK_EXA_API_KEY, 'real-exa-secret', 'container never receives real Exa key');
  assert.match(capturedEnv.QUACK_EXA_URL ?? '', /\/proxy\/exa$/);
  assert.equal(capturedEnv.QUACK_GITHUB_GIT_BASE_URL, '/session/.git-mirror');
  assert.equal(capturedEnv.QUACK_LAUNCH_TOKEN_FILE, '/session/.eval-quack_launch_token_file');
  assert.equal(capturedEnv.HTTP_PROXY, 'http://10.213.0.3:3128');
  assert.equal(existsSync(join(sessionDir, '.launch-token')), false, 'temporary launch token cleaned up');
  assert.equal(existsSync(join(sessionDir, 'deployment.json')), false, 'temporary deployment cleaned up');
  assert.equal(existsSync(join(sessionDir, '.eval-agent')), false, 'temporary agent dir cleaned up');

  // Strict-offline mode must omit egress proxy env so the internal Docker network enforces zero internet access.
  const offline = await runContainerTrial({
    sessionKey,
    sessionDir,
    body: { agentKind: 'reviewer', inputs: ['Review PR'], fixture: { docs: {} } },
    env: { QUACK_SESSION_LISTENER_URL: `http://127.0.0.1:${doublePort}` },
    deployment: deployment as never,
    environment: { networkMode: 'strict-offline' },
    writeAgent: (outDir) => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'agent.json'), '{}');
    },
    deadline: Date.now() + 30_000,
    now: () => Date.now(),
    hostEnv,
    seams: { api: gate.api, bindHost: '127.0.0.1', urlFor: () => `http://127.0.0.1:${runtimePort}`, sleep: async () => {} },
  });
  assert.equal(offline.error, undefined);
  const offlineEnv = Object.fromEntries((gate.created[1]!.body.Env as string[]).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  assert.equal(offlineEnv.HTTP_PROXY, undefined);
  assert.equal(offlineEnv.QUACK_EXA_API_KEY, 'eval-vcr');
});
