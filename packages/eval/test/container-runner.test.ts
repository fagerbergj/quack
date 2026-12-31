import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { dockerApi, dockerGate, sessionDirName, type SessionContainers } from '@quack/distributor/containers';
import { listenServer, tempDirs } from '@quack/sdk/testing';
import { runContainerTrial } from '../src/container-runner.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  dirs.cleanup();
});

async function startGate(policy: SessionContainers) {
  const created: Array<{ name: string; body: Record<string, unknown> }> = [];
  const waiters = new Map<string, () => void>();
  const containers = new Map<string, { Id: string; Name: string; Labels: Record<string, string> }>();
  let seq = 0;

  const dockerd = await listenServer((req, res) => {
    void (async () => {
      const raw = Buffer.concat(await Array.fromAsync(req) as Buffer[]).toString();
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const url = new URL(req.url!, 'http://d');
      const reply = (status: number, json?: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(json === undefined ? undefined : JSON.stringify(json));
      if (url.pathname === '/containers/create') {
        const name = url.searchParams.get('name')!;
        const entry = { Id: `id${++seq}`, Name: name, Labels: (body?.Labels as Record<string, string>) ?? {} };
        containers.set(entry.Id, entry);
        created.push({ name, body: body ?? {} });
        return reply(201, { Id: entry.Id });
      }
      const [, , ref, op] = url.pathname.split('/');
      const entry = [...containers.values()].find((x) => x.Id === ref || x.Name === ref);
      if (!entry) return reply(404, { message: 'no such container' });
      if (op === 'json') return reply(200, { Id: entry.Id, Config: { Labels: entry.Labels } });
      if (op === 'wait') return new Promise<void>((r) => waiters.set(entry.Id, r)).then(() => reply(200, { StatusCode: 0 }));
      if (op !== 'start') {
        containers.delete(entry.Id);
        waiters.get(entry.Id)?.();
      }
      return reply(204);
    })();
  });
  cleanups.push(dockerd.close);
  const gateSrv = dockerGate(policy, dockerApi({ host: '127.0.0.1', port: dockerd.port }));
  await new Promise<void>((r) => gateSrv.listen(0, '127.0.0.1', r));
  const gPort = (gateSrv.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((r) => { gateSrv.closeAllConnections?.(); gateSrv.close(() => r()); }));
  return { created, containers, api: dockerApi({ host: '127.0.0.1', port: gPort }) };
}

const parseEnv = (env: string[]) => Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));

test('runContainerTrial launches via docker-gate with eval-sessions subpath, proxies providers/doubles, and strips secrets', async () => {
  const dir = dirs.make('quack-eval-ctr-');
  const sessionKey = 'eval:run_1:case_1:0';
  const sessionDir = join(dir, 'eval-sessions', sessionDirName(sessionKey));
  mkdirSync(join(sessionDir, '.git-mirror'), { recursive: true });
  const hostTokenFile = join(dir, 'listener-token');
  writeFileSync(hostTokenFile, 'double-secret', { mode: 0o600 });

  let seenProviderAuth = '';
  const provider = await listenServer((req, res) => {
    seenProviderAuth = req.headers.authorization ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  let seenDoublePath = '';
  const dbl = await listenServer((req, res) => {
    seenDoublePath = req.url ?? '';
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"pr":1}');
  });
  cleanups.push(provider.close, dbl.close);

  let capturedEnv: Record<string, string> = {};
  const gate = await startGate({ image: 'quack:pinned', runtime: 'runsc', network: 'quack-sessions', data: { volume: 'quack-data' } });
  const runtime = await listenServer((req, res) => {
    void (async () => {
      if (req.url === '/ping') return void res.writeHead(200).end('ok');
      if (req.url === '/invocations') {
        capturedEnv = parseEnv(gate.created.at(-1)!.body.Env as string[]);
        const dep = JSON.parse(readFileSync(join(sessionDir, 'deployment.json'), 'utf8')) as { providers: { local: { baseUrl: string } } };
        await fetch(`${dep.providers.local.baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${capturedEnv.QUACK_LOCAL_API_KEY}` }, body: '{}' });
        await fetch(`${capturedEnv.QUACK_SESSION_LISTENER_URL}/apps/github/pulls/o/r/1`);
        if (capturedEnv.QUACK_LAUNCH_TOKEN_FILE) {
          assert.equal(statSync(join(sessionDir, '.eval-quack_launch_token_file')).mode & 0o777, 0o600);
        }
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"done","answer":"ok"}');
      }
      res.writeHead(404).end();
    })();
  });
  cleanups.push(runtime.close);

  const hostEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker', QUACK_SESSION_IMAGE: 'quack:pinned', QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions', QUACK_DATA_VOLUME: 'quack-data',
    QUACK_SESSION_DISTRIBUTOR_URL: 'http://127.0.0.1:8081', QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128',
    QUACK_LOCAL_API_KEY: 'real-provider-secret', QUACK_EXA_API_KEY: 'real-exa-secret',
  };
  const baseOpts = {
    sessionKey, sessionDir,
    body: { agentKind: 'reviewer', inputs: ['Review PR'], fixture: { docs: {} } },
    deployment: { providers: { local: { baseUrl: `${provider.url}/v1`, apiKeyEnv: 'QUACK_LOCAL_API_KEY' } } } as never,
    writeAgent: (outDir: string) => { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'agent.json'), '{}'); },
    deadline: Date.now() + 30_000, now: () => Date.now(), hostEnv,
    seams: { api: gate.api, bindHost: '127.0.0.1', urlFor: () => runtime.url, sleep: async () => {} },
  };

  const out = await runContainerTrial({
    ...baseOpts,
    env: { QUACK_SESSION_LISTENER_URL: dbl.url, QUACK_LAUNCH_TOKEN_FILE: hostTokenFile, QUACK_GITHUB_GIT_BASE_URL: join(sessionDir, '.git-mirror') },
    environment: { networkMode: 'live' },
  });
  assert.deepEqual([out.error, gate.created.length, gate.containers.size, seenProviderAuth, seenDoublePath], [undefined, 1, 0, 'Bearer real-provider-secret', '/apps/github/pulls/o/r/1']);
  assert.notEqual(capturedEnv.QUACK_LOCAL_API_KEY, 'real-provider-secret');
  assert.notEqual(capturedEnv.QUACK_EXA_API_KEY, 'real-exa-secret');
  assert.match(capturedEnv.QUACK_EXA_URL ?? '', /\/proxy\/exa$/);
  assert.deepEqual(
    [capturedEnv.QUACK_GITHUB_GIT_BASE_URL, capturedEnv.QUACK_LAUNCH_TOKEN_FILE, capturedEnv.HTTP_PROXY],
    ['/session/.git-mirror', '/session/.eval-quack_launch_token_file', 'http://10.213.0.3:3128'],
  );
  for (const temp of ['.launch-token', 'deployment.json', '.eval-agent']) assert.equal(existsSync(join(sessionDir, temp)), false);

  const offline = await runContainerTrial({
    ...baseOpts,
    env: { QUACK_SESSION_LISTENER_URL: dbl.url },
    environment: { networkMode: 'strict-offline' },
  });
  assert.equal(offline.error, undefined);
  const offlineEnv = parseEnv(gate.created[1]!.body.Env as string[]);
  assert.deepEqual([offlineEnv.HTTP_PROXY, offlineEnv.QUACK_EXA_API_KEY], [undefined, 'eval-vcr']);
});

test('runContainerTrial measures activeMs strictly around drive() excluding container boot and stop teardown', async () => {
  const dir = dirs.make('quack-eval-timing-');
  const sessionKey = 'eval:run_timing:case_1:0';
  const sessionDir = join(dir, 'eval-sessions', sessionDirName(sessionKey));
  mkdirSync(sessionDir, { recursive: true });

  let clock = Date.now();
  const gate = await startGate({ image: 'quack:pinned', runtime: 'runsc', network: 'quack-sessions', data: { volume: 'quack-data' } });
  const timedApi: typeof gate.api = async (method, path, body) => {
    if (path.startsWith('/containers/create')) clock += 3_000; // 3s container create/boot
    if (path.includes('/stop')) clock += 10_000; // 10s stop?t=10 teardown
    return gate.api(method, path, body);
  };
  let pingCalls = 0;
  const runtime = await listenServer((req, res) => {
    if (req.url === '/ping') {
      pingCalls++;
      if (pingCalls === 1) { clock += 2_000; return void res.writeHead(503).end(); }
      return void res.writeHead(200).end('ok');
    }
    if (req.url === '/invocations') {
      clock += 1_500; // 1.5s actual drive() execution
      return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"done","answer":"ok"}');
    }
    res.writeHead(404).end();
  });
  cleanups.push(runtime.close);

  const hostEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker', QUACK_SESSION_IMAGE: 'quack:pinned', QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions', QUACK_DATA_VOLUME: 'quack-data',
    QUACK_SESSION_DISTRIBUTOR_URL: 'http://127.0.0.1:8081', QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128',
  };
  const out = await runContainerTrial({
    sessionKey, sessionDir,
    body: { agentKind: 'reviewer', inputs: ['Go'], fixture: { docs: {} } },
    env: {},
    deployment: { providers: { local: { baseUrl: 'http://127.0.0.1:1/v1' } } } as never,
    environment: { networkMode: 'strict-offline' },
    writeAgent: (outDir) => { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'agent.json'), '{}'); },
    deadline: clock + 60_000, now: () => clock, hostEnv,
    seams: { api: timedApi, bindHost: '127.0.0.1', urlFor: () => runtime.url, sleep: async () => {} },
  });
  assert.equal(out.error, undefined);
  assert.equal(out.activeMs, 1_500, 'activeMs excludes 5s boot and 10s stop teardown');
  assert.equal(out.wallMs, 16_500, 'wallMs preserves full boot + drive + teardown duration');
});

test('runContainerTrial force-deletes container on abort and bails before createAndStart when pre-aborted', async () => {
  const dir = dirs.make('quack-eval-abort-');
  const sessionKey = 'eval:run_abort:case_1:0';
  const sessionDir = join(dir, 'eval-sessions', sessionDirName(sessionKey));
  mkdirSync(sessionDir, { recursive: true });

  const calls: Array<{ method: string; path: string }> = [];
  const gate = await startGate({ image: 'quack:pinned', runtime: 'runsc', network: 'quack-sessions', data: { volume: 'quack-data' } });
  const spyApi: typeof gate.api = async (method, path, body) => {
    calls.push({ method, path });
    return gate.api(method, path, body);
  };

  let onInvoke!: () => void;
  const invoked = new Promise<void>((r) => { onInvoke = r; });
  const runtime = await listenServer((req, res) => {
    if (req.url === '/ping') return void res.writeHead(200).end('ok');
    if (req.url === '/invocations') {
      onInvoke();
      return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"running"}');
    }
    res.writeHead(404).end();
  });
  cleanups.push(runtime.close);

  const hostEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker', QUACK_SESSION_IMAGE: 'quack:pinned', QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions', QUACK_DATA_VOLUME: 'quack-data',
    QUACK_SESSION_DISTRIBUTOR_URL: 'http://127.0.0.1:8081', QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128',
  };
  const baseOpts = {
    sessionKey, sessionDir,
    body: { agentKind: 'reviewer', inputs: ['Go'], fixture: { docs: {} } },
    env: {},
    deployment: { providers: { local: { baseUrl: 'http://127.0.0.1:1/v1' } } } as never,
    environment: { networkMode: 'strict-offline' as const },
    writeAgent: (outDir: string) => { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'agent.json'), '{}'); },
    deadline: Date.now() + 60_000, now: () => Date.now(), hostEnv,
    seams: { api: spyApi, bindHost: '127.0.0.1', urlFor: () => runtime.url, sleep: async () => {} },
  };

  // Pre-aborted signal bails before touching Docker API.
  const preAc = new AbortController();
  preAc.abort(new Error('already stopped'));
  const preOut = await runContainerTrial({ ...baseOpts, signal: preAc.signal });
  assert.match(preOut.error ?? '', /already stopped/);
  assert.equal(calls.length, 0);

  // Mid-flight abort tears down with DELETE ?force=1 instead of POST /stop?t=10.
  const ac = new AbortController();
  const running = runContainerTrial({ ...baseOpts, signal: ac.signal });
  await invoked;
  ac.abort(new Error('scheduler stopped'));
  const aborted = await running;
  assert.match(aborted.error ?? '', /scheduler stopped/);
  const teardownCalls = calls.slice(calls.findIndex((c) => c.path.endsWith('/start')) + 1);
  assert.ok(teardownCalls.some((c) => c.method === 'DELETE' && c.path.includes('?force=1')));
  assert.equal(teardownCalls.some((c) => c.path.includes('/stop')), false);
  assert.equal(gate.containers.size, 0);
});
