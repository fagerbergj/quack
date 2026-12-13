import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { SESSION_KEY } from '@quack/catalog';
import { duplicateTargetProblems, expandBundleProfiles, resolveTargetBundle, type TrustLevel, type WorkflowBundle } from '@quack/sdk';
import { bundleProblems, CURRENT_AGENT_FILE, childPort, DEFAULT_MODEL_FILE, readExport, shellEnv, snapshotFrames, unrefTimer, type SessionExport, type SetTimer } from '@quack/session';
import type { CredentialBroker } from './credentials.ts';
import { forgetProcess, recordProcess } from './orphans.ts';
import { keepVersion, readBundle, SAFE_NAME, STORE, versionDir, type AgentDetail, type RubricFor } from './agent-bundle.ts';

export type AgentStatus = 'draft' | 'promoted';
export type AgentInfo = { name: string; version: number; status: AgentStatus; model?: string; description?: string; profiles?: string[] };
export type WorkflowInfo = { name: string; description?: string; retention?: { idleDays: number }; aliases?: readonly string[] };
export type AgentView = AgentDetail & { /** Every version the host holds a copy of, newest first: those it has loaded since the version store began, and those sessions pinned. */ versions: Array<{ version: number; status: AgentStatus }> };

/** A request the agent registry refuses: 404 for an unknown agent, 409 for a switch while a run is active or an agent named on a non-submission request. */
export class AgentError extends Error {
  status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export type HostDriver = {
  /** Starts the session's process if it is not running and returns its base URL. A new session is bound to `agent` (default: the deployment's) and `trust` (default: `'private'`). */
  ensure(key: string, agent?: string, trust?: TrustLevel): Promise<string>;
  /** The agent the session is bound to; undefined for a session that does not exist yet. */
  agentOf(key: string): Promise<string | undefined>;
  /** Binds an existing session to `agent` from its next start; the caller has checked no run is active and stops the process. 404 for an unknown agent. */
  rebind(key: string, agent: string): Promise<void>;
  /** Whether two agent or workflow names (including legacy aliases) resolve to the same canonical target. */
  sameAgent(a: string, b: string): Promise<boolean>;
  agents(): Promise<AgentInfo[]>;
  /** Contributed workflows runnable directly without a bundle under agents/. */
  workflows(): Promise<WorkflowInfo[]>;
  /** One agent's definition, prompt and rubric at `version` (default: current); undefined when the host holds no such copy. */
  agent(name: string, version?: number): Promise<AgentView | undefined>;
  /** Marks the agent's current definition promoted; refused (409) when `version` is not the current one. */
  promote(name: string, version: number): Promise<AgentStatus>;
  /** The agent version the session is pinned to and its retention (the pinned bundle's, else its agent's current one). */
  pinned(key: string): Promise<{ version?: number; retention?: { idleDays: number } }>;
  /** The session's export read from its store on disk, starting nothing; rejects when the store cannot be read. */
  exported(key: string): Promise<SessionExport>;
  /** The frames a page socket on the session opens with, from its store on disk or a cache of it, starting nothing; shared between callers, so never mutated. */
  snapshot(key: string): Promise<object[]>;
  /** Stops the session's process; a start in flight is waited out and then stopped. */
  stop(key: string): Promise<void>;
  /** Stops any process the session has, starting ones included, then deletes its directory (log, workspace, snapshot); false when no such session exists. The caller has checked it has no work. */
  remove(key: string): Promise<boolean>;
  /** Records when a stopped session next needs a process (its earliest sleep); undefined clears it. */
  setWake(key: string, at: number | undefined): Promise<void>;
  /** Every session with a recorded wake time. */
  wakes(): Promise<Array<{ key: string; at: number }>>;
  running(): string[];
  pid(key: string): number | undefined;
  /** The bearer the session's running server requires; undefined when none runs. */
  credential(key: string): string | undefined;
};

/** A session's running process or container, as its launcher reports it. */
export type Launched = { url: string; /** The bearer its server requires, minted for this launch. */ token: string; pid?: number; stop(): Promise<void>; onExit(cb: () => void): void };
/** Starts one session: `dir` is its data directory and `agentPath` its pinned definition. Rejects when it cannot come up. */
export type Launch = (spec: { key: string; dir: string; agentPath: string | undefined }) => Promise<Launched>;

type Child = { launched: Launched; stopping: boolean };

/** Where in its directory a session finds its launch's server token, which it reads and removes at boot. */
export const LAUNCH_TOKEN_FILE = '.launch-token';
export async function writeLaunchToken(dir: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await writeFile(join(dir, LAUNCH_TOKEN_FILE), token, { mode: 0o600 });
  return token;
}

/** Where a session finds the outbound credential it presents to the session listener (QUACK_LAUNCH_TOKEN_FILE); also read and removed at boot. */
export const LISTENER_TOKEN_FILE = '.listener-token';
export const writeListenerToken = (dir: string, token: string) => writeFile(join(dir, LISTENER_TOKEN_FILE), token, { mode: 0o600 });

// The store and its write-ahead log: a write not yet in the store moves the log's stat. The read itself leaves an empty log, which holds nothing.
const STORE_FILES = ['session.sqlite', 'session.sqlite-wal'];
// shortcut: the most recently opened stopped sessions' frames stay in memory, 460 KB for prod's largest store; raise if reopens miss.
const PAGE_CACHE = 16;
export const sessionDirName = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

/** The agent definition a session was pinned to; the file does not exist for a session with no agent. */
export const pinnedAgentPath = (dataDir: string, key: string) => join(dataDir, sessionDirName(key), SNAPSHOT, 'agent.json');

const LEGACY_PUBLIC_AGENTS = new Set(['public', 'quack.public']);

/** Reads a session's persisted trust tier; pre-upgrade legacy public profile sessions without a `trust` file stay `'public'`. */
export async function readSessionTrust(dataDir: string, key: string): Promise<TrustLevel> {
  const dir = join(dataDir, sessionDirName(key));
  if ((await readText(join(dir, 'trust'))) === 'public') return 'public';
  const recorded = await readText(join(dir, 'agent'));
  return recorded && LEGACY_PUBLIC_AGENTS.has(recorded) ? 'public' : 'private';
}

const exists = (path: string) => stat(path).then(() => true, () => false);
const readText = (path: string) => readFile(path, 'utf8').catch(() => undefined);
const readJson = async (path: string) => JSON.parse((await readText(path)) ?? 'null') as { name?: unknown; version?: unknown; status?: unknown; aliases?: unknown; model?: unknown; description?: unknown; prompt?: unknown; profiles?: unknown; retention?: { idleDays?: unknown } } | null;

// Content hash of a bundle directory (minus its version.lock), so two copies of one agent version can be compared.
export async function digest(dir: string): Promise<string> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && e.name !== 'version.lock').map((e) => join(e.parentPath, e.name)).sort();
  const hash = createHash('sha256');
  for (const f of files) {
    const bytes = await readFile(f);
    // status is a lifecycle state of the version, not part of its definition (DEP-6).
    const content = f === join(dir, 'agent.json') ? JSON.stringify({ ...JSON.parse(bytes.toString()), status: undefined }) : bytes;
    hash.update(f.slice(dir.length)).update(content);
  }
  return hash.digest('hex');
}

const SNAPSHOT = 'agent-def';

const OUTPUT_TAIL = 4096;
const LINE_MAX = 64 * 1024;

// Each live session writes to the sink, so its listeners are added once per sink, not once per session, to stay under MaxListeners.
const writersOf = new WeakMap<Writable, Set<Readable>>();
function writers(dst: Writable): Set<Readable> {
  let set = writersOf.get(dst);
  if (set) return set;
  writersOf.set(dst, (set = new Set()));
  // A dead sink never drains, so on close the children's pipes are drained into the void rather than left to fill and block them.
  const resume = () => { for (const src of set) src.resume(); };
  dst.on('error', () => {}).on('close', resume).on('drain', resume);
  return set;
}

// A broken sink (closed terminal, dead pipe) must never take the distributor down, so its errors are dropped.
// Every session shares the sink, so each line carries `prefix` (the session key) to be attributable.
export function forwardOutput(src: Readable, dst: Writable, tap: (b: Buffer) => void, prefix = '') {
  const live = writers(dst).add(src);
  src.once('close', () => live.delete(src));
  const write = (text: string) => {
    if (dst.writable && !dst.write(text)) src.pause();
  };
  const decoder = new StringDecoder('utf8');
  let partial = '';
  src.on('data', (b: Buffer) => {
    tap(b);
    const lines = (partial + decoder.write(b)).split('\n');
    partial = lines.pop()!;
    // A line that never ends is cut, so a child cannot grow the buffer without bound.
    if (partial.length > LINE_MAX) {
      lines.push(partial);
      partial = '';
    }
    if (lines.length) write(lines.map((l) => `${prefix}${l}\n`).join(''));
  });
  src.once('end', () => { if (partial) write(`${prefix}${partial}\n`); });
}

// Runs `fn` after every earlier call for `key` in `chains` has settled.
function inTurn<T>(chains: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  chains.set(key, next);
  void next.finally(() => chains.get(key) === next && chains.delete(key)).catch(() => {});
  return next;
}

const CRASH_BUDGET = 3;
const CRASH_WINDOW_MS = 60_000;

// Shared host-driver logic: the session registry, directories and lifecycle bookkeeping; `launch` is the part that differs per host.
export function sessionHost(opts: { dataDir: string; agentsDir?: string; workflows?: readonly WorkflowBundle[]; defaultAgent?: string; /** The rubric each agent runs with, stored beside each version so diffs cover it. */ rubricFor?: RubricFor; /** The Settings default model, written into the session dir before each start. */ defaultModel?: () => Promise<string | undefined>; /** Extensions safe for `trust: 'public'` sessions; all others are stripped at pin time. */ publicExtensions?: ReadonlySet<string>; /** Hears every session process that exits, stopped or crashed. */ onExit?: (key: string) => void }, launch: Launch): HostDriver {
  const workflowList = opts.workflows ?? [];
  const children = new Map<string, Child>();
  const starting = new Map<string, Promise<string>>();
  const crashes = new Map<string, number[]>();
  // Binding, stopping and removing one session run in turn, so two first requests never copy its bundle at once
  // and a delete never races a start.
  const lifecycle = new Map<string, Promise<unknown>>();

  const sessionDir = (key: string) => join(opts.dataDir, sessionDirName(key));

  // Each agent.json is read fresh, so a new session binds to the newest definition; bind() then snapshots it for that session (DEP-3).
  // Each version is copied once into the data dir (every registry run awaits that one copy), so history outlives the image's agents dir; its promotion marker lives there too.
  const kept = new Map<string, Promise<void>>();
  async function store(name: string, version: number, dir: string) {
    await keepVersion(opts.dataDir, dir, opts.rubricFor);
    await firstDigest(name, version, await digest(dir));
  }
  type RegistryEntry = AgentInfo & { path: string; retention?: unknown; aliases?: string[]; profileBundles?: WorkflowBundle[] };

  const toTargets = (all: readonly RegistryEntry[]) => all.map((entry) => ({ name: entry.name, aliases: entry.aliases, profiles: entry.profileBundles, entry }));
  let lastDuplicateWarning = '';

  function warnDuplicates(entries: readonly RegistryEntry[]) {
    const problems = duplicateTargetProblems(toTargets(entries), workflowList);
    const msg = problems.length ? `agent registry target collisions:\n- ${problems.join('\n- ')}` : '';
    if (msg && msg !== lastDuplicateWarning) console.error(msg);
    lastDuplicateWarning = msg;
  }

  async function registry(): Promise<RegistryEntry[]> {
    const dirs = (opts.agentsDir ? await readdir(opts.agentsDir, { withFileTypes: true }).catch(() => []) : [])
      .filter((d) => d.isDirectory())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const found = await Promise.all(dirs.map(async (d) => {
      const dir = join(opts.agentsDir!, d.name);
      const path = join(dir, 'agent.json');
      const def = await readJson(path).catch(() => null);
      if (typeof def?.name !== 'string' || typeof def.version !== 'number' || !SAFE_NAME.test(def.name)) return undefined;
      // A repo bundle is held to the strict contract before it is first pinned; stored versions are never re-checked.
      const bad = bundleProblems(def);
      if (bad.length) { console.error(`agent bundle ${path} is invalid and not offered:\n- ${bad.join('\n- ')}`); return undefined; }
      const id = `${def.name}@${def.version}`;
      if (!kept.has(id)) kept.set(id, store(def.name, def.version, dir).catch(() => void kept.delete(id)));
      await kept.get(id);
      const status: AgentStatus = def.status === 'promoted' || (await exists(join(versionDir(opts.dataDir, def.name, def.version), 'promoted'))) ? 'promoted' : 'draft';
      const aliases = Array.isArray(def.aliases) ? def.aliases.filter((a: unknown): a is string => typeof a === 'string') : undefined;
      const profileBundles = expandBundleProfiles(dir, def as Record<string, unknown>, status);
      return {
        name: def.name, version: def.version, status, path, retention: def.retention?.idleDays,
        ...(aliases?.length && { aliases }),
        ...(profileBundles.length && { profiles: profileBundles.map((p) => p.name), profileBundles }),
        ...(typeof def.model === 'string' && { model: def.model }),
        ...(typeof def.description === 'string' && { description: def.description }),
      };
    }));
    const valid = found.filter((a) => a !== undefined);
    warnDuplicates(valid);
    const seen = new Set<string>();
    return valid.filter((a) => !seen.has(a.name) && Boolean(seen.add(a.name)));
  }
  void registry();

  const defaultPath = opts.defaultAgent ?? process.env.QUACK_AGENT;
  async function defaultName() {
    return defaultPath ? ((await readJson(defaultPath).catch(() => null))?.name as string | undefined) ?? '' : '';
  }

  // A version is immutable: its content hash is recorded beside the stored version when it is first stored or pinned, and a source that differs is refused.
  // Recording at store time matters for a mounted agents dir, edited while the host runs: the stored copy and the pinned one must agree.
  async function assertUnforked(name: string, source: string) {
    const version = (await readJson(source).catch(() => null))?.version;
    if (typeof version !== 'number') return;
    const want = await digest(dirname(source));
    if ((await firstDigest(name, version, want)) !== want) throw new AgentError(409, `agent ${name} version ${version} changed since it was first used; bump its version`);
  }

  async function firstDigest(name: string, version: number, want: string): Promise<string> {
    const record = join(versionDir(opts.dataDir, name, version), 'digest');
    return (await readText(record)) ?? (await recordDigest(record, want));
  }

  // `wx` keeps the first writer's hash when two sessions race.
  async function recordDigest(record: string, want: string): Promise<string> {
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, want, { flag: 'wx' }).catch(() => undefined);
    return (await readText(record)) ?? want;
  }

  // Copies the agent's bundle into the session dir; every later start loads that copy, never the agents dir (DEP-3).
  async function snapshot(name: string, source: string, dir: string, isNew: boolean) {
    if (isNew) await assertUnforked(name, source);
    // A previous role's files must not linger beside the new bundle.
    await rm(join(dir, SNAPSHOT), { recursive: true, force: true });
    await cp(dirname(source), join(dir, SNAPSHOT), { recursive: true });
  }

  async function writeWorkflowSnapshot(wf: WorkflowBundle, dir: string) {
    const dest = join(dir, SNAPSHOT);
    await rm(dest, { recursive: true, force: true });
    await mkdir(dest, { recursive: true });
    if (typeof wf.definition.prompt === 'string') await writeFile(join(dest, wf.definition.prompt), wf.prompt);
    await writeFile(join(dest, 'agent.json'), JSON.stringify(wf.definition, null, 2));
  }

  type ResolvedTarget = { name: string; path?: string; workflow?: WorkflowBundle; retention?: number };

  async function resolveTarget(name: string): Promise<ResolvedTarget | undefined> {
    const target = resolveTargetBundle(toTargets(await registry()), workflowList, name);
    if (!target) return undefined;
    if (target.kind === 'agent') {
      const { entry } = target.bundle;
      return { name: entry.name, path: entry.path, retention: typeof entry.retention === 'number' ? entry.retention : undefined };
    }
    return { name: target.name, workflow: target.bundle, retention: target.bundle.retention?.idleDays };
  }

  async function source(name: string, fallback: string): Promise<ResolvedTarget> {
    const entry = name ? await resolveTarget(name) : undefined;
    if (entry) return entry;
    if (name === fallback && defaultPath) return { name, path: defaultPath };
    if (name) throw new AgentError(404, `unknown agent ${name}`);
    return { name: '', path: defaultPath };
  }

  async function sameAgent(a: string, b: string): Promise<boolean> {
    if (a === b) return true;
    const [ra, rb] = await Promise.all([resolveTarget(a), resolveTarget(b)]);
    return Boolean(ra && rb && ra.name === rb.name);
  }

  function filterDefByTrust(def: Record<string, unknown>, trust: TrustLevel | undefined): Record<string, unknown> {
    if (trust !== 'public' || !opts.publicExtensions || !def.extensions || typeof def.extensions !== 'object') return def;
    const filtered = Object.fromEntries(Object.entries(def.extensions as Record<string, unknown>).filter(([k]) => opts.publicExtensions!.has(k)));
    return { ...def, extensions: filtered };
  }

  async function applyPublicFilter(jsonPath: string, trust: TrustLevel | undefined) {
    if (trust !== 'public' || !opts.publicExtensions) return;
    const def = await readJson(jsonPath).catch(() => null);
    if (!def || typeof def !== 'object') return;
    await writeFile(jsonPath, JSON.stringify(filterDefByTrust(def as Record<string, unknown>, trust), null, 2));
  }

  async function pinTarget(resolved: ResolvedTarget, dir: string, isNew: boolean, trust?: TrustLevel): Promise<boolean> {
    if (resolved.workflow) {
      await writeWorkflowSnapshot({ ...resolved.workflow, definition: filterDefByTrust(resolved.workflow.definition, trust) }, dir);
      return true;
    }
    if (resolved.path) {
      await snapshot(resolved.name, resolved.path, dir, isNew);
      await applyPublicFilter(join(dir, SNAPSHOT, 'agent.json'), trust);
      return true;
    }
    return false;
  }

  const trustOf = (key: string): Promise<TrustLevel> => readSessionTrust(opts.dataDir, key);

  async function assertBindAllowed(key: string, recorded: string | undefined, requested: string | undefined, trust: TrustLevel | undefined) {
    if (recorded === undefined) {
      if (!SESSION_KEY.test(key)) throw new AgentError(400, 'a session key is 1 to 200 of A-Z a-z 0-9 : / # . _ @ -');
      return;
    }
    // Monotonic trust: a public event cannot enter a private session; a public session stays public on later calls/rebinds.
    if (trust === 'public' && (await trustOf(key)) !== 'public') {
      throw new AgentError(409, `public event cannot target private session ${key}`);
    }
    if (requested && !(await sameAgent(recorded, requested))) {
      throw new AgentError(409, `session runs agent ${recorded}, not ${requested}`);
    }
  }

  // Only a submission that starts a run may change the role (see rebind); any other request must agree with the record.
  async function bind(key: string, requested?: string, trust?: TrustLevel): Promise<{ name: string; path: string | undefined }> {
    const dir = sessionDir(key);
    const snapshotDir = join(dir, SNAPSHOT);
    const recorded = await readText(join(dir, 'agent'));
    await assertBindAllowed(key, recorded, requested, trust);
    // A recorded session with no snapshot (pre-upgrade, or a lost copy) deliberately re-pins to the current definition once.
    if (recorded !== undefined && (await stat(snapshotDir).catch(() => null))) return { name: recorded, path: join(snapshotDir, 'agent.json') };
    const effectiveTrust: TrustLevel = recorded !== undefined ? await trustOf(key) : (trust ?? 'private');
    const fallback = await defaultName();
    const rawName = recorded ?? requested ?? fallback;
    const resolved = await source(rawName, fallback);
    const pinned = await pinTarget(resolved, dir, recorded === undefined, effectiveTrust);
    if (recorded === undefined) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'session-key'), key);
      await writeFile(join(dir, 'agent'), resolved.name);
      if (effectiveTrust === 'public') await writeFile(join(dir, 'trust'), 'public');
      await writeFile(join(dir, 'created'), String(Date.now()));
    }
    return { name: recorded ?? resolved.name, path: pinned ? join(snapshotDir, 'agent.json') : undefined };
  }

  const agentOf = (key: string) => readText(join(sessionDir(key), 'agent'));

  // Before each start the session gets its agent's current agent.json for extensions with configSource: 'current' (withCurrentExtensions).
  // Standing home: sessions refresh their full bundle snapshot so new extensions, prompts and compaction settings reach them on restart.
  async function followCurrent(key: string) {
    const dir = sessionDir(key);
    const name = await agentOf(key);
    if (!name || !(await exists(join(dir, SNAPSHOT)))) return;
    const resolved = await source(name, await defaultName()).catch(() => undefined);
    if (!resolved?.path && !resolved?.workflow) {
      throw new AgentError(409, `session ${key} runs agent ${name}, which is no longer installed, so it has no current bundle to read live extension config from`);
    }
    const trust = await trustOf(key);
    if (resolved.workflow) {
      await writeFile(join(dir, CURRENT_AGENT_FILE), JSON.stringify(filterDefByTrust(resolved.workflow.definition, trust), null, 2));
      return;
    }
    if (key.startsWith('home:')) {
      await snapshot(resolved.name, resolved.path!, dir, true);
      await applyPublicFilter(join(dir, SNAPSHOT, 'agent.json'), trust);
    }
    await cp(resolved.path!, join(dir, CURRENT_AGENT_FILE));
    await applyPublicFilter(join(dir, CURRENT_AGENT_FILE), trust);
  }

  // A Settings default changed later reaches a running session at its next start.
  async function writeDefault(key: string) {
    const model = await opts.defaultModel?.();
    const path = join(sessionDir(key), DEFAULT_MODEL_FILE);
    await (model ? writeFile(path, model) : rm(path, { force: true }));
  }

  // Rewrites the snapshot and record the next start reads, preserving the session's trust tier across role switches.
  const rebind = (key: string, name: string) => inTurn(lifecycle, key, async () => {
    const resolved = await source(name, await defaultName());
    await pinTarget(resolved, sessionDir(key), true, await trustOf(key));
    await writeFile(join(sessionDir(key), 'agent'), resolved.name);
  });

  async function start(key: string, agentPath: string | undefined): Promise<string> {
    const launched = await launch({ key, dir: sessionDir(key), agentPath });
    const child: Child = { launched, stopping: false };
    // A crash after startup restarts from the log, up to a budget so a process-level crash cannot loop;
    // past it the next request restarts the session. Startup crashes are reported to the caller instead.
    launched.onExit(() => {
      opts.onExit?.(key);
      if (children.get(key) !== child) return;
      children.delete(key);
      if (child.stopping) return;
      const recent = (crashes.get(key) ?? []).filter((t) => Date.now() - t < CRASH_WINDOW_MS).concat(Date.now());
      crashes.set(key, recent);
      if (recent.length <= CRASH_BUDGET) void ensure(key).catch(() => {});
    });
    children.set(key, child);
    return launched.url;
  }

  // The start itself runs outside the turn (wrapped, so the turn does not wait on it), and every caller shares it, failure included.
  async function ensure(key: string, agent?: string, trust?: TrustLevel): Promise<string> {
    const { url } = await inTurn(lifecycle, key, async () => {
      const { path } = await bind(key, agent, trust);
      const live = children.get(key);
      if (live) return { url: Promise.resolve(live.launched.url) };
      let pending = starting.get(key);
      if (!pending) {
        await followCurrent(key);
        await writeDefault(key);
        pending = start(key, path).finally(() => starting.delete(key));
        starting.set(key, pending);
      }
      return { url: pending };
    });
    return url;
  }

  const agents = async () => (await registry()).map(({ name, version, status, model, description, profiles }) => ({ name, version, status, ...(model && { model }), ...(description && { description }), ...(profiles?.length && { profiles }) }));
  const workflows = async (): Promise<WorkflowInfo[]> => workflowList.map(({ name, description, retention, aliases }) => ({ name, ...(description && { description }), ...(retention && { retention }), ...(aliases?.length && { aliases: [...aliases] }) }));

  function synthesizedView(wf: WorkflowBundle, version?: number): AgentView | undefined {
    const defVersion = typeof wf.definition.version === 'number' ? wf.definition.version : 1;
    if (version !== undefined && version !== defVersion) return undefined;
    const status: AgentStatus = wf.definition.status === 'promoted' ? 'promoted' : 'draft';
    const rubric = opts.rubricFor?.(Object.keys((wf.definition.extensions as object | undefined) ?? {}));
    return { name: wf.name, version: defVersion, status, definition: wf.definition, prompt: wf.prompt, ...(rubric ? { rubric } : {}), versions: [{ version: defVersion, status }] };
  }

  // Stored versions come first (they carry the rubric); a version only a session pinned fills in beneath.
  // An unversioned lookup of a retired alias, profile, or workflow resolves to its canonical target so retention and promotion checks follow it.
  async function agent(name: string, version?: number): Promise<AgentView | undefined> {
    if (!SAFE_NAME.test(name)) return undefined;
    const exact = (await registry()).find((a) => a.name === name);
    if (!exact) {
      const target = await resolveTarget(name);
      const view = target?.workflow ? synthesizedView(target.workflow, version) : undefined;
      if (view) return view;
      if (version === undefined && target && target.name !== name) return agent(target.name);
    }
    const stored = await readdir(join(opts.dataDir, STORE, name)).catch(() => []);
    const pinned = (await readdir(opts.dataDir).catch(() => [])).filter((d) => d !== STORE).map((d) => join(opts.dataDir, d, SNAPSHOT));
    const dirs = [...stored.map((v) => join(opts.dataDir, STORE, name, v)), ...pinned];
    const held = (await Promise.all(dirs.map((d) => readBundle(d).catch(() => undefined)))).filter((b) => b?.name === name) as AgentDetail[];
    const versions = [...new Map(held.reverse().map((b) => [b.version, b])).values()].sort((a, b) => b.version - a.version);
    const want = versions.find((b) => b.version === (version ?? exact?.version ?? versions[0]?.version));
    return want && { ...want, versions: versions.map((b) => ({ version: b.version, status: b.status })) };
  }

  // The image's agents dir is replaced on deploy, so promotion is a marker in the version store, which the registry overlays.
  async function promote(name: string, version: number): Promise<AgentStatus> {
    const current = (await registry()).find((a) => a.name === name);
    if (!current) throw new AgentError(404, `unknown agent ${name}`);
    if (current.version !== version) throw new AgentError(409, `agent ${name} is now at version ${current.version}`);
    await writeFile(join(versionDir(opts.dataDir, name, version), 'promoted'), '');
    return 'promoted';
  }

  // Retention is storage policy, so a session pinned before it existed follows its agent's current bundle.
  async function pinned(key: string) {
    const def = await readJson(join(sessionDir(key), SNAPSHOT, 'agent.json')).catch(() => null);
    const name = await agentOf(key);
    const idleDays = def?.retention?.idleDays ?? (name ? (await resolveTarget(name))?.retention : undefined);
    return { ...(typeof def?.version === 'number' && { version: def.version }), ...(typeof idleDays === 'number' && { retention: { idleDays } }) };
  }

  async function setWake(key: string, at: number | undefined) {
    if (at === undefined) await rm(join(sessionDir(key), 'wake'), { force: true });
    else await writeFile(join(sessionDir(key), 'wake'), String(at));
  }

  async function wakes() {
    const dirs = await readdir(opts.dataDir).catch(() => []);
    const found = await Promise.all(dirs.map(async (d) => {
      const [key, at] = await Promise.all([readText(join(opts.dataDir, d, 'session-key')), readText(join(opts.dataDir, d, 'wake'))]);
      return key !== undefined && Number.isFinite(Number(at)) && at ? { key, at: Number(at) } : undefined;
    }));
    return found.filter((w) => w !== undefined);
  }

  // A stopped session's store does not change, so its frames are kept by the store's stat; one with a process is still writing and is read fresh.
  // Opens during a read share it, as `starting` does for a launch; a failed read is dropped for the next open to retry, unless a newer entry replaced it.
  const cached = new Map<string, { stamp: string; read: Promise<object[]> }>();
  async function pageFrames(key: string): Promise<object[]> {
    const dir = sessionDir(key);
    if (children.has(key) || starting.has(key)) return snapshotFrames(dir);
    const stamp = (await Promise.all(STORE_FILES.map((f) => stat(join(dir, f), { bigint: true }).then((s) => (s.size ? `${s.mtimeNs}:${s.size}` : '-'), () => '-')))).join('/');
    const hit = cached.get(key);
    cached.delete(key);
    const entry = hit?.stamp === stamp ? hit : { stamp, read: snapshotFrames(dir) };
    cached.set(key, entry);
    if (cached.size > PAGE_CACHE) cached.delete(cached.keys().next().value!);
    entry.read.catch(() => { if (cached.get(key) === entry) cached.delete(key); });
    return entry.read;
  }
  // A process still running or starting for the session is stopped first, so none is left bound to a deleted directory.
  const remove = (key: string) => inTurn(lifecycle, key, async () => {
    const dir = sessionDir(key);
    if ((await readText(join(dir, 'session-key'))) === undefined) return false;
    await stopNow(key);
    await rm(dir, { recursive: true, force: true });
    cached.delete(key);
    return true;
  });

  // A start in flight is waited out, then stopped, so a stop never leaves a process that comes up afterwards.
  async function stopNow(key: string) {
    await starting.get(key)?.catch(() => {});
    const child = children.get(key);
    if (!child) return;
    child.stopping = true;
    children.delete(key);
    await child.launched.stop();
  }
  const stop = (key: string) => inTurn(lifecycle, key, () => stopNow(key));

  return { ensure, agentOf, rebind, sameAgent, agents, workflows, agent, promote, pinned, exported: (key) => readExport(sessionDir(key)), snapshot: pageFrames, stop, remove, setWake, wakes, running: () => [...children.keys()], pid: (key) => children.get(key)?.launched.pid, credential: (key) => children.get(key)?.launched.token };
}

/** Development host driver: one child process per session on this machine. Container drivers replace it in deployment. */
export function processDriver(opts: LauncherOptions & { dataDir: string; agentsDir?: string; workflows?: readonly WorkflowBundle[]; defaultAgent?: string; rubricFor?: RubricFor; defaultModel?: () => Promise<string | undefined>; publicExtensions?: ReadonlySet<string>; onExit?: (key: string) => void }): HostDriver {
  return sessionHost(opts, processLauncher(opts));
}

type LauncherOptions = { command: string[]; /** Variables from the host a session process receives, by its agent's definition path; default: toolchain basics only. */ inherit?: (agentPath: string | undefined) => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>; env?: NodeJS.ProcessEnv; /** Mints each launch's outbound credential (QUACK_LAUNCH_TOKEN_FILE) and revokes it when the process exits. */ broker?: Pick<CredentialBroker, 'mint' | 'revoke'>; startTimeoutMs?: number; /** How long a stopped process gets to exit on SIGTERM before SIGKILL. */ stopTimeoutMs?: number; /** Test seam for the stop deadline. */ setTimer?: SetTimer; /** Test seam for the start deadline. */ startTimer?: SetTimer };

// Below the distributor's 20 s drain, so a drain still finishes after a kill.
const STOP_TIMEOUT_MS = 10_000;

function processLauncher(opts: LauncherOptions): Launch {
  return async ({ key, dir, agentPath }) => {
    const [cmd, ...args] = opts.command;
    // The session process gets an allowlist, never the host's whole environment; its shells narrow it further.
    const inherited = await (opts.inherit?.(agentPath) ?? shellEnv(process.env));
    const serverToken = await writeLaunchToken(dir);
    const token = opts.broker?.mint(key);
    if (token) await writeListenerToken(dir, token);
    const env: NodeJS.ProcessEnv = { ...inherited, ...opts.env, ...(token && { QUACK_LAUNCH_TOKEN_FILE: join(dir, LISTENER_TOKEN_FILE) }), ...(agentPath && { QUACK_AGENT: agentPath }), PORT: '0', QUACK_SESSION_HOST: '127.0.0.1', QUACK_SESSION_TOKEN_FILE: join(dir, LAUNCH_TOKEN_FILE), QUACK_SESSION_DIR: dir, QUACK_SESSION_KEY: key };
    const proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    if (token) proc.once('exit', () => opts.broker!.revoke(token));
    // Recorded so a later distributor finds and stops it if this one dies first.
    if (proc.pid !== undefined) await recordProcess(dir, proc.pid).catch(() => {});
    proc.once('exit', () => void forgetProcess(dir).catch(() => {}));
    // Output reaches this process's streams, line by line under the session's key; the tail only rides along in a startup failure.
    let tail = '';
    const keep = (b: Buffer) => void (tail = (tail + b).slice(-OUTPUT_TAIL));
    forwardOutput(proc.stdout!, process.stdout, keep, `[${key}] `);
    forwardOutput(proc.stderr!, process.stderr, keep, `[${key}] `);
    try {
      // The session binds its own port and reports it, so the parent never probes a port another process may own.
      const url = `http://127.0.0.1:${await childPort(proc, 'session process', opts.startTimeoutMs ?? 15_000, opts.startTimer)}`;
      return {
        url,
        token: serverToken,
        pid: proc.pid,
        onExit: (cb) => (proc.exitCode !== null || proc.signalCode ? cb() : void proc.once('exit', cb)),
        stop: async () => {
          if (proc.exitCode !== null || proc.signalCode) return;
          const exited = new Promise((r) => proc.once('exit', r));
          proc.kill('SIGTERM');
          // A process that ignores SIGTERM or never finishes closing must not wedge every request for its key.
          const cancel = (opts.setTimer ?? unrefTimer)(() => proc.kill('SIGKILL'), opts.stopTimeoutMs ?? STOP_TIMEOUT_MS);
          await exited;
          cancel();
        },
      };
    } catch (err) {
      proc.kill('SIGKILL');
      // A failed spawn emits no `exit`, so the credential is revoked here too.
      if (token) opts.broker!.revoke(token);
      throw new Error(`${(err as Error).message}; output: ${tail.trim() || '(none)'}`, { cause: err });
    }
  };
}
