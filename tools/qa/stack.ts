import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAutomationsService } from '@quack/automations';
import { inProcessFetch } from '@quack/sdk';
import { FAKE_MODEL, fakeModel, type FakeScript } from './fake-model.ts';
import { fakeRmfakecloud } from './fake-rmfakecloud.ts';
import { seedArtifacts } from './seed-artifacts.ts';
import { seedContracts } from './seed-contracts.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// One state file per checkout, so a stack another worktree brought up is not the one `down` stops.
const STATE = join(tmpdir(), `quack-qa-stack-${createHash('sha256').update(ROOT).digest('hex').slice(0, 12)}.json`);

export type StackOpts = {
  /** A built web dir, or `current` to build this tree's packages/web first. */
  web?: string;
  /** A directory of session data dirs to copy in, `demo` to create sessions through the fake model, `contracts` for two Studio contracts each with a version awaiting approval, `artifacts` for those plus a review, research reports and a Sleeper card, or `none`. */
  seed?: string;
  /** Extensions to mount in the distributor (listed under `extensions` in the deployment file); automations also gets two sample schedules in its database. */
  apps?: string[];
  /** `local` points the deployment at QA_MODEL_URL (default llm-swap); `none` and `fake` use a canned local endpoint. */
  model?: 'local' | 'none' | 'fake';
  /** What the fake model answers, picked per request; absent, it answers the demo review. */
  script?: FakeScript;
  /** The `local` provider's capacity (`providers.local.capacity`); absent, it is not gated. */
  capacity?: number;
  /** QA-only agents (agent.json and prompt), written beside a copy of agents/ so the shipped bundles stay untouched. */
  agents?: Record<string, { definition: object; prompt: string }>;
};
export type Stack = { url: string; dataDir: string; stop(): Promise<void> };

const SAMPLE_SCHEDULES = [
  { id: 'daily-digest', workflow: 'sleeper.digest', sessionKey: 'sched:daily-digest', input: 'Post the morning digest', cron: '0 8 * * *', tz: 'America/New_York' },
  { id: 'weekly-retro', workflow: 'sleeper.retro', sessionKey: 'sched:weekly-retro', input: 'Write the weekly retro', cron: '0 9 * * 1', tz: 'America/New_York' },
];

const DEMO_REVIEW = '# Review of PR 42\n\nApprove. The retry backoff now caps at 30 seconds and the tests cover the cap.\n\n- nit: rename `waitMs` to `backoffMs`\n';

/** Binds port 0 and releases it; a collision window remains, so callers start the listener immediately. */
export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** What QA signs github webhooks with. */
export const QA_WEBHOOK_SECRET = 'qa-webhook-secret';

// A throwaway app key: signed webhooks reach the github app, and anything it asks GitHub is refused.
function githubEnv(tmp: string): Record<string, string> {
  const key = join(tmp, 'github-app.pem');
  writeFileSync(key, generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
  return { QUACK_GH_APP_ID: '1', QUACK_GH_PRIVATE_KEY_FILE: key, QUACK_GH_WEBHOOK_SECRET: QA_WEBHOOK_SECRET };
}

function deployment(modelUrl: string, capacity?: number) {
  const limits = { contextWindow: 262144, maxTokens: 16384 };
  return {
    defaultModel: 'local/qwen3.8-flash-next',
    providers: {
      local: { baseUrl: modelUrl, hide: ['qwen3-embed'], models: { 'qwen3.8-27b': { ...limits, images: true }, 'qwen3.8-flash-next': { ...limits, images: true }, [FAKE_MODEL]: limits }, ...(capacity && { capacity }) },
      clef: { baseUrl: modelUrl, api: 'systemone', models: { clef: { contextWindow: 8192, maxTokens: 1024 } } },
    },
  };
}

export function buildWeb(): string {
  const r = spawnSync('npm', ['run', 'build'], { cwd: join(ROOT, 'packages/web'), stdio: 'inherit' });
  if (r.status !== 0) throw new Error('web build failed');
  return join(ROOT, 'packages/web/dist');
}

function agentsDir(tmp: string, extra: StackOpts['agents']): string {
  if (!extra) return join(ROOT, 'agents');
  const dir = join(tmp, 'agents');
  cpSync(join(ROOT, 'agents'), dir, { recursive: true });
  for (const [name, { definition, prompt }] of Object.entries(extra)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'agent.json'), JSON.stringify(definition));
    writeFileSync(join(dir, name, 'prompt.md'), prompt);
  }
  return dir;
}

function copySeed(from: string, dataDir: string): void {
  for (const name of readdirSync(from)) cpSync(join(from, name), join(dataDir, name), { recursive: true, filter: (src) => !/[\\/]workspace$/.test(src) });
}

export type Parts = { children: ChildProcess[]; servers: Server[]; tmp: string };

function launch(parts: Parts, args: string[], env: Record<string, string>): ChildProcess {
  // A process group lets teardown also reach the session processes the distributor spawned.
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
  parts.children.push(child);
  return child;
}

/** Writes the sample schedules into the automations database before the distributor opens it (the page cannot register). */
async function seedAutomations(dataDir: string): Promise<void> {
  const svc = createAutomationsService({ distributorUrl: 'http://unused', dbPath: join(dataDir, 'automations.db') });
  const post = inProcessFetch((req, res) => svc.handle(req, res));
  for (const { id, ...schedule } of SAMPLE_SCHEDULES) {
    const res = await post(`http://unused/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(schedule) });
    if (!res.ok) throw new Error(`schedule seed failed: ${res.status} ${await res.text()}`);
  }
  await svc.stop();
}

async function seedDemo(url: string): Promise<void> {
  const body = JSON.stringify({ input: 'Review PR 42: cap the retry backoff', wait: true });
  const res = await fetch(`${url}/sessions/qa-review/invocations?agent=quack`, { method: 'POST', body });
  if (!res.ok) throw new Error(`demo seed failed: ${res.status} ${await res.text()}`);
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try { if (child.pid) process.kill(-child.pid, signal); } catch { /* already gone */ }
}

export async function teardown(parts: Parts): Promise<void> {
  const exits = parts.children.map((c) => new Promise<void>((ok) => (c.exitCode !== null || c.signalCode ? ok() : c.once('exit', () => ok()))));
  for (const c of parts.children.slice().reverse()) c.kill('SIGTERM');
  await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 8_000))]);
  for (const c of parts.children) killGroup(c, 'SIGKILL');
  await Promise.all(parts.servers.map((s) => new Promise<void>((ok) => { s.closeAllConnections(); s.close(() => ok()); })));
  rmSync(parts.tmp, { recursive: true, force: true });
}

async function modelUrl(parts: Parts, opts: StackOpts): Promise<string> {
  const mode = opts.model ?? (opts.seed === 'demo' || opts.script ? 'fake' : 'none');
  if (mode === 'local') return process.env.QA_MODEL_URL ?? 'http://127.0.0.1:11436/v1';
  // Port 9 (discard) refuses connections, so a model-free stack fails fast if anything calls the model.
  if (mode === 'none') return 'http://127.0.0.1:9/v1';
  const fake = await fakeModel(opts.script ?? DEMO_REVIEW);
  parts.servers.push(fake.server);
  return fake.url;
}

/** The reMarkable app's login env, pointed at a canned rmfakecloud; empty unless the app is mounted. */
async function rmfakecloudEnv(parts: Parts, opts: StackOpts): Promise<Record<string, string>> {
  if (!opts.apps?.includes('remarkable')) return {};
  const rm = await fakeRmfakecloud();
  parts.servers.push(rm.server);
  return { RMFAKECLOUD_URL: rm.url, RMFAKECLOUD_EMAIL: 'qa@example.com', RMFAKECLOUD_PASSWORD: 'qa' };
}

const ATTEMPTS = 3;
// /version echoes QUACK_COMMIT, so a launch's own nonce tells its distributor from any other process that took the port.
export const probe = async (url: string, nonce: string) => ((await (await fetch(`${url}/version`, { signal: AbortSignal.timeout(1000) })).json()) as { commit?: string }).commit === nonce;
/** Seams so a test can drive the relaunch loop without a real port race: the port source, the process launch and the readiness probe. */
export type Seams = { next?: () => Promise<number>; start?: typeof launch; serving?: (url: string, nonce: string) => Promise<boolean> };

/** Launches the distributor on a free port and waits until that child serves; another process can still take either port between freePort and listen, so a child that exits first is relaunched on a new one. */
export async function startDistributor(parts: Parts, env: Record<string, string>, seams: Seams = {}): Promise<string> {
  const { next = freePort, start = launch, serving = probe } = seams;
  for (let attempt = 1; ; attempt++) {
    // The distributor defaults its session port to port+1, which nothing proved free, so both are drawn here.
    const port = await next();
    // A clash redraws: skipping the launch would still spend an attempt, and the `===` below would be passed over.
    let sessionPort = await next();
    while (sessionPort === port) sessionPort = await next();
    const url = `http://127.0.0.1:${port}`;
    const nonce = randomUUID();
    const child = start(parts, ['packages/distributor/src/main.ts'], { ...env, PORT: String(port), QUACK_SESSION_PORT: String(sessionPort), QUACK_COMMIT: nonce });
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    // Bounded: whatever holds the port may never answer, and the child's exit must still be noticed.
    await waitFor(async () => exited() || (await serving(url, nonce)), 'the distributor');
    if (!exited()) return url;
    if (attempt === ATTEMPTS) throw new Error(`the distributor exited before serving, ${ATTEMPTS} times`);
  }
}

/** Starts a distributor (and the apps it mounts) on free ports with a throwaway data dir; `stop` tears everything down. */
export async function startStack(opts: StackOpts = {}, seams: Seams = {}): Promise<Stack> {
  const parts: Parts = { children: [], servers: [], tmp: mkdtempSync(join(tmpdir(), 'quack-qa-')) };
  const stop = () => teardown(parts);
  const onExit = () => parts.children.forEach((c) => killGroup(c, 'SIGKILL'));
  process.once('exit', onExit);
  try {
    const web = !opts.web || opts.web === 'current' ? buildWeb() : resolve(opts.web);
    if (!existsSync(join(web, 'index.html'))) throw new Error(`no built web at ${web}`);
    const dataDir = join(parts.tmp, 'data');
    mkdirSync(dataDir);
    if (opts.seed === 'contracts' || opts.seed === 'artifacts') await seedContracts(dataDir);
    if (opts.seed === 'artifacts') await seedArtifacts(dataDir);
    else if (opts.seed && !['none', 'demo', 'contracts'].includes(opts.seed)) copySeed(resolve(opts.seed), dataDir);
    const config = join(parts.tmp, 'deployment.json');
    if (opts.apps?.includes('automations')) await seedAutomations(dataDir);
    const extensions = Object.fromEntries((opts.apps ?? []).map((name) => [name, {}]));
    writeFileSync(config, JSON.stringify({ ...deployment(await modelUrl(parts, opts), opts.capacity), extensions }));
    const rm = await rmfakecloudEnv(parts, opts);
    const url = await startDistributor(parts, {
      QUACK_DATA_DIR: dataDir, QUACK_AGENTS_DIR: agentsDir(parts.tmp, opts.agents), QUACK_CONFIG: config, QUACK_WEB_DIR: web,
      QUACK_LOCAL_API_KEY: 'x', QUACK_CLEF_API_KEY: 'x', ...(opts.apps?.includes('github') && githubEnv(parts.tmp)),
      ...rm,
    }, seams);
    if (opts.seed === 'demo') await seedDemo(url);
    return { url, dataDir, stop: async () => { process.off('exit', onExit); await stop(); } };
  } catch (err) {
    onExit();
    await stop();
    throw err;
  }
}

function parseArgs(argv: string[]): StackOpts {
  const flag = (name: string) => argv[argv.indexOf(`--${name}`) + 1];
  const has = (name: string) => argv.includes(`--${name}`);
  const apps = has('apps') ? flag('apps').split(',') : undefined;
  return { web: has('web') ? flag('web') : undefined, seed: has('seed') ? flag('seed') : undefined, apps, model: has('model') ? (flag('model') as StackOpts['model']) : undefined };
}

async function up(argv: string[]): Promise<void> {
  const stack = await startStack(parseArgs(argv));
  writeFileSync(STATE, JSON.stringify({ pid: process.pid, url: stack.url }));
  console.log(stack.url);
  const quit = () => void stack.stop().finally(() => { rmSync(STATE, { force: true }); process.exit(0); });
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

async function down(): Promise<void> {
  if (!existsSync(STATE)) return console.log('no stack is up');
  const { pid } = JSON.parse(readFileSync(STATE, 'utf8')) as { pid: number };
  try { process.kill(pid, 'SIGINT'); } catch { rmSync(STATE, { force: true }); }
  await waitFor(async () => !existsSync(STATE), 'the stack to stop', 20_000);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'up') await up(rest);
  else if (cmd === 'down') await down();
  else console.error('usage: node tools/qa/stack.ts up [--web <dir|current>] [--seed <dir|demo|contracts|artifacts|none>] [--apps automations,capacity] [--model local|none|fake] | down');
}
