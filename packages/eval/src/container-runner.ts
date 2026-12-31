import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import {
  credentialBroker,
  dockerApi,
  parseDockerHost,
  parseHostConfig,
  proxyProviders,
  SESSION_LABEL,
  SESSION_MOUNT,
  SESSION_PREFIX,
  sessionMount,
  type CredentialBroker,
  type DockerCall,
} from '@quack/distributor/containers';
import type { DeploymentFile } from '@quack/sdk';
import { shellEnv } from '@quack/session';
import { drive, type Answered } from './driver.ts';
import type { AgentCaseBody, EnvironmentProfile } from './types.ts';

const SESSION_PORT = 8080;
const STOP_GRACE_SECONDS = 10;
const ABORT_WAIT_MS = 2_000;
const PING_TIMEOUT_MS = 2_000;
const PROBE_PAUSE_MS = 50;
const LOOPBACK_URL = /^(http:\/\/127\.0\.0\.1:\d+)(.*)$/;
const COPIED_FILES = new Set(['QUACK_LAUNCH_TOKEN_FILE', 'QUACK_SLEEPER_FACTS_FILE']);

export type ContainerSeams = {
  api?: DockerCall;
  bindHost?: string;
  urlFor?: (name: string) => string;
  sleep?: (ms: number) => Promise<void>;
};

type ContainerTrialOptions = {
  sessionKey: string;
  sessionDir: string;
  body: AgentCaseBody;
  env: Record<string, string>;
  deployment: DeploymentFile;
  environment: EnvironmentProfile;
  writeAgent: (outDir: string) => void;
  deadline: number;
  now: () => number;
  signal?: AbortSignal;
  hostEnv?: NodeJS.ProcessEnv;
  seams?: ContainerSeams;
};

function forwardLoopback(req: IncomingMessage, res: ServerResponse, base: string, rest: string): Promise<void> {
  return new Promise((resolve) => {
    const target = new URL(`${base}${rest}`);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (k.toLowerCase() !== 'host' && v !== undefined) headers[k] = v;
    const fail = (err: Error) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }));
      resolve();
    };
    const up = httpRequest(target, { method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res).on('finish', resolve);
      r.on('error', fail);
    });
    up.on('error', fail);
    res.on('close', () => up.destroy());
    if (['GET', 'HEAD', 'DELETE'].includes(req.method ?? '')) up.end();
    else req.pipe(up);
  });
}

function buildEgressEnv(egressProxy: string | undefined, bindHost: string, networkMode: EnvironmentProfile['networkMode']): Record<string, string> {
  if (networkMode === 'strict-offline' || !egressProxy) return {};
  const direct = `${bindHost},localhost,127.0.0.1`;
  return { HTTP_PROXY: egressProxy, HTTPS_PROXY: egressProxy, http_proxy: egressProxy, https_proxy: egressProxy, NO_PROXY: direct, no_proxy: direct, NODE_USE_ENV_PROXY: '1' };
}

type BridgeContext = {
  sessionKey: string;
  sessionDir: string;
  env: Record<string, string>;
  deployment: DeploymentFile;
  networkMode: EnvironmentProfile['networkMode'];
  hostEnv: NodeJS.ProcessEnv;
  bindHost: string;
  egressProxy?: string;
};

function buildContainerEnv(
  o: BridgeContext,
  bridgeUrl: string,
  prefix: string,
  broker: CredentialBroker,
  brokerToken: string,
  doubles: Map<string, string>,
  tempPaths: string[],
  proxiedEnv: Record<string, string>,
): Record<string, string> {
  const containerEnv: Record<string, string> = { ...shellEnv(o.hostEnv), ...proxiedEnv, ...buildEgressEnv(o.egressProxy, o.bindHost, o.networkMode) };
  let nextIdx = 0;
  for (const [k, v] of Object.entries(o.env)) {
    const loop = LOOPBACK_URL.exec(v);
    if (loop) {
      const idx = String(nextIdx++);
      doubles.set(idx, loop[1]!);
      containerEnv[k] = `${bridgeUrl}${prefix}${idx}${loop[2]}`;
    } else if (COPIED_FILES.has(k)) {
      const fileName = `.eval-${k.toLowerCase()}`;
      const dest = join(o.sessionDir, fileName);
      writeFileSync(dest, readFileSync(v), { mode: k === 'QUACK_LAUNCH_TOKEN_FILE' ? 0o600 : 0o644 });
      tempPaths.push(dest);
      containerEnv[k] = `${SESSION_MOUNT}/${fileName}`;
    } else if (k === 'QUACK_GITHUB_GIT_BASE_URL' && v.startsWith(o.sessionDir)) {
      containerEnv[k] = `${SESSION_MOUNT}${v.slice(o.sessionDir.length)}`;
    } else if (k !== 'QUACK_EXA_API_KEY') {
      containerEnv[k] = v;
    }
  }
  if (o.networkMode === 'strict-offline') {
    containerEnv.QUACK_EXA_API_KEY = 'eval-vcr';
  } else if (!containerEnv.QUACK_EXA_URL && o.hostEnv.QUACK_EXA_API_KEY) {
    broker.register('exa', 'https://api.exa.ai', { 'x-api-key': o.hostEnv.QUACK_EXA_API_KEY });
    containerEnv.QUACK_EXA_URL = `${bridgeUrl}/proxy/exa`;
    containerEnv.QUACK_EXA_API_KEY = brokerToken;
  } else if (o.networkMode === 'record' && o.env.QUACK_EXA_API_KEY) {
    containerEnv.QUACK_EXA_API_KEY = o.env.QUACK_EXA_API_KEY;
  }
  return Object.assign(containerEnv, {
    PORT: String(SESSION_PORT),
    QUACK_SESSION_HOST: '0.0.0.0',
    QUACK_SESSION_DIR: SESSION_MOUNT,
    QUACK_SESSION_KEY: o.sessionKey,
    QUACK_SESSION_TOKEN_FILE: `${SESSION_MOUNT}/.launch-token`,
    QUACK_CONFIG: `${SESSION_MOUNT}/deployment.json`,
    QUACK_AGENT: `${SESSION_MOUNT}/.eval-agent/agent.json`,
  });
}

function parseDoubleRoute(rawUrl: string, prefix: string): { idx: string; rest: string } | undefined {
  if (!rawUrl.startsWith(prefix)) return undefined;
  const tail = rawUrl.slice(prefix.length);
  const slash = tail.indexOf('/');
  const q = tail.indexOf('?');
  const cut = slash === -1 ? (q === -1 ? tail.length : q) : (q === -1 ? slash : Math.min(slash, q));
  return { idx: tail.slice(0, cut), rest: tail.slice(cut) || '/' };
}

async function startEvalBridge(o: BridgeContext) {
  const broker = credentialBroker();
  const brokerToken = broker.mint(o.sessionKey);
  const prefix = `/d/${randomBytes(12).toString('hex')}/`;
  const doubles = new Map<string, string>();
  const server = createServer((req, res) => {
    void (async () => {
      if (await broker.route(req, res)) return;
      const hit = parseDoubleRoute(req.url ?? '', prefix);
      const target = hit ? doubles.get(hit.idx) : undefined;
      if (target && hit) { await forwardLoopback(req, res, target, hit.rest); return; }
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
    })();
  });
  await new Promise<void>((r) => server.listen(0, o.bindHost, r));
  const bridgeUrl = `http://${o.bindHost}:${(server.address() as AddressInfo).port}`;
  const tempPaths = [join(o.sessionDir, 'deployment.json'), join(o.sessionDir, '.launch-token'), join(o.sessionDir, '.eval-agent')];
  const close = async () => {
    broker.revoke(brokerToken);
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    for (const p of tempPaths) rmSync(p, { recursive: true, force: true });
  };
  try {
    const proxied = proxyProviders(o.deployment as never, o.hostEnv, { broker, distributorUrl: bridgeUrl, token: brokerToken });
    writeFileSync(join(o.sessionDir, 'deployment.json'), JSON.stringify(proxied.config), 'utf8');
    const env = buildContainerEnv(o, bridgeUrl, prefix, broker, brokerToken, doubles, tempPaths, proxied.env);
    return { env, close };
  } catch (err) {
    await close();
    throw err;
  }
}

async function waitRemoved(api: DockerCall, name: string, sleep: (ms: number) => Promise<void>, stop: AbortSignal) {
  for (let pause = 100; !stop.aborted; pause = Math.min(pause * 2, 2_000)) {
    const res = await api('POST', `/containers/${name}/wait?condition=removed`).catch(() => undefined);
    if (res && res.status < 500) return;
    if (!stop.aborted) await sleep(pause);
  }
}

async function waitReady(url: string, token: string, name: string, deadline: number, now: () => number, gone: Promise<void>, sleep: (ms: number) => Promise<void>, signal: AbortSignal) {
  let dead = false;
  void gone.then(() => { dead = true; });
  while (!dead) {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('trial cancelled');
    if (await fetch(`${url}/ping`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(PING_TIMEOUT_MS) }).then((r) => r.ok, () => false)) return;
    if (now() > deadline) throw new Error(`eval container ${name} did not answer /ping`);
    await sleep(PROBE_PAUSE_MS);
  }
  throw new Error(`eval container ${name} exited during start`);
}

async function raceBounded(p: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function createAndStart(
  api: DockerCall,
  name: string,
  sessionKey: string,
  dir: string,
  env: Record<string, string>,
  config: Extract<ReturnType<typeof parseHostConfig>, { driver: 'docker' }>,
  sleep: (ms: number) => Promise<void>,
  trialAbort: AbortController,
  waitStop: AbortSignal,
): Promise<{ gone: Promise<void> }> {
  await api('DELETE', `/containers/${name}?force=1`);
  const created = await api('POST', `/containers/create?name=${name}`, {
    Image: config.image,
    Cmd: ['node', 'packages/runtime/src/main.ts'],
    WorkingDir: '/app',
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: { [SESSION_LABEL]: sessionKey },
    HostConfig: {
      Runtime: config.runtime,
      NetworkMode: config.network,
      ...sessionMount(config.data, `eval-sessions/${dir}`),
      AutoRemove: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
    },
  });
  if (created.status !== 201) throw new Error(`docker create ${name} answered ${created.status}: ${JSON.stringify(created.body)}`);
  const gone = waitRemoved(api, name, sleep, waitStop);
  void gone.then(() => { if (!trialAbort.signal.aborted && !waitStop.aborted) trialAbort.abort(new Error(`eval container ${name} exited`)); });
  const startedRes = await api('POST', `/containers/${name}/start`);
  if (startedRes.status !== 204) throw new Error(`docker start ${name} answered ${startedRes.status}: ${JSON.stringify(startedRes.body)}`);
  return { gone };
}

async function stopContainer(api: DockerCall, name: string, gone: Promise<void> | undefined, aborted: boolean) {
  const path = aborted ? `/containers/${name}?force=1` : `/containers/${name}/stop?t=${STOP_GRACE_SECONDS}`;
  await api(aborted ? 'DELETE' : 'POST', path).catch(() => undefined);
  if (gone) await raceBounded(gone, aborted ? ABORT_WAIT_MS : (STOP_GRACE_SECONDS + 2) * 1000);
}

const abortError = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : new Error('trial cancelled'));

/** Runs one Agent Track trial inside an isolated session container via quack-docker-gate (runsc). */
export async function runContainerTrial(o: ContainerTrialOptions): Promise<{ wallMs: number; activeMs: number; error?: string }> {
  const hostEnv = o.hostEnv ?? process.env;
  const config = parseHostConfig(hostEnv);
  if (config.driver !== 'docker') throw new Error('runContainerTrial requires QUACK_SESSION_DRIVER=docker');
  const api = o.seams?.api ?? dockerApi(parseDockerHost(config.dockerHost));
  const sleep = o.seams?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const bindHost = o.seams?.bindHost ?? new URL(config.distributorUrl).hostname;
  const dir = basename(o.sessionDir);
  const name = `${SESSION_PREFIX}${dir}`;
  const started = o.now();

  o.writeAgent(join(o.sessionDir, '.eval-agent'));
  const bridge = await startEvalBridge({
    sessionKey: o.sessionKey, sessionDir: o.sessionDir, env: o.env, deployment: o.deployment,
    networkMode: o.environment.networkMode, hostEnv, bindHost, egressProxy: config.egressProxy,
  });
  const serverToken = randomUUID();
  const trialAbort = new AbortController();
  const waitStop = new AbortController();
  const onParentAbort = () => trialAbort.abort(o.signal ? abortError(o.signal) : new Error('trial cancelled'));
  if (o.signal?.aborted) onParentAbort();
  else o.signal?.addEventListener('abort', onParentAbort, { once: true });

  let gone: Promise<void> | undefined;
  let startedContainer = false;
  let error: string | undefined;
  let activeMs = 0;
  try {
    if (trialAbort.signal.aborted) throw abortError(trialAbort.signal);
    writeFileSync(join(o.sessionDir, '.launch-token'), serverToken, { mode: 0o600 });
    startedContainer = true;
    ({ gone } = await createAndStart(api, name, o.sessionKey, dir, bridge.env, config, sleep, trialAbort, waitStop.signal));
    const url = (o.seams?.urlFor ?? ((n) => `http://${n}:${SESSION_PORT}`))(name);
    await waitReady(url, serverToken, name, o.deadline, o.now, gone, sleep, trialAbort.signal);
    const driveStarted = o.now();
    try {
      await drive({ url, token: serverToken }, o.body.inputs, o.body.userScript ?? {}, [] as Answered[], o.deadline, undefined, undefined, trialAbort.signal);
    } finally {
      activeMs = Math.max(0, o.now() - driveStarted);
    }
  } catch (err) {
    error = (err as Error).message;
  } finally {
    o.signal?.removeEventListener('abort', onParentAbort);
    if (startedContainer) await stopContainer(api, name, gone, trialAbort.signal.aborted);
    waitStop.abort();
    await bridge.close();
  }
  return { wallMs: Math.max(0, o.now() - started), activeMs, error };
}
