import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { loadExternalManifest } from '@quack/runtime/catalog';
import {
  createAsyncJobManager, extensionDbPath, HttpError, IdempotencyCache, idempotencyKeyOf,
  isDeniedEnvVar, isPlainObject, methodNotAllowed, replayIdempotent, resolvePluginGraph,
  safeDecode, sendIdempotencyConflict, sendProblem, serviceHttp, tooLarge, transitiveDependents,
  transitiveRequirements, wantsAsync,
  type App, type DeploymentFile, type ExtensionGraphView, type ExtensionManifest, type ExtensionNodeView,
} from '@quack/sdk';
import { createAppBridge, type appStream } from './apps.ts';
import { readJsonBody, rejectMutationCsrf } from './http-utils.ts';

const execFileAsync = promisify(execFile);
const http = serviceHttp();
const NPM_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[~^]?[0-9A-Za-z][0-9A-Za-z._+-]*)?$/;
const GITHUB_SPEC_RE = /^github:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]*(?:#[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;
const SAFE_NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
const RESERVED_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const CONDITION_PRIORITY = ['import', 'node', 'default'] as const;
const EXT_MUTATING = new Set(['POST', 'DELETE']);
const EXT_BODY_METHODS = new Set(['POST']);
const MAX_OPERATIONS = 100;

function isSafeSpec(s: string): boolean {
  if (!s || s.length > 256 || s.startsWith('-') || !/^[!-~]+$/.test(s)) return false;
  if (s.startsWith('https://') || s.startsWith('git+https://')) {
    const raw = s.startsWith('git+') ? s.slice(4) : s;
    if (!raw.startsWith('https://') || !URL.canParse(raw)) return false;
    const p = new URL(raw);
    return p.protocol === 'https:' && Boolean(p.hostname) && !p.username && !p.password;
  }
  return !s.includes('..') && (s.startsWith('github:') ? GITHUB_SPEC_RE.test(s) : NPM_SPEC_RE.test(s));
}

export class ExtensionError extends HttpError {
  readonly blockedBy?: string[];
  constructor(status: number, message: string, blockedBy?: string[]) {
    super(status, message, blockedBy ? { blockedBy } : undefined);
    this.blockedBy = blockedBy;
  }
}

export type DownloadedExtensionRecord = { name: string; spec: string; packageName: string; version?: string; installedAt: string };
export type ExtensionInstallOperation = { id: string; status: 'running' | 'succeeded' | 'failed'; spec: string; startedAt: string; finishedAt?: string; result?: { installed: string } & ExtensionGraphView; error?: string };
type PersistedState = { loaded: string[]; unloaded: string[]; downloaded: Record<string, DownloadedExtensionRecord> };
export type { ExtensionGraphView };

export type PackageInstaller = {
  install: (extDir: string, spec: string) => Promise<{ packageName: string; version?: string; entryPath: string }>;
  uninstall: (extDir: string, packageName: string) => Promise<void>;
  loadManifest: (entryPath: string) => Promise<ExtensionManifest>;
};

export type ExtensionManagerOptions = {
  dataDir: string;
  deployment: DeploymentFile;
  getDeployment?: () => DeploymentFile;
  getEnv?: () => NodeJS.ProcessEnv;
  getExtensionEnv?: (name: string) => NodeJS.ProcessEnv;
  sanitizeError?: (msg: string) => string;
  getResolvedExtensionConfig?: (name: string) => { settings: Record<string, unknown>; secrets: Record<string, string | undefined> };
  builtinManifests: ExtensionManifest[];
  distributorUrl: string;
  distributor: (req: IncomingMessage, res: ServerResponse) => unknown;
  env?: NodeJS.ProcessEnv;
  stream: ReturnType<typeof appStream>;
  installer?: PackageInstaller;
  now?: () => Date;
};

function readDepsMap(pkgPath: string): Record<string, string> {
  if (!existsSync(pkgPath)) return {};
  try { return (JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {}; } catch { return {}; }
}

function firstExportLeaf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) return undefined;
  for (const key of CONDITION_PRIORITY) { const found = firstExportLeaf(value[key]); if (found) return found; }
  for (const val of Object.values(value)) { const found = firstExportLeaf(val); if (found) return found; }
  return undefined;
}

function assertWithinDir(root: string, candidate: string): void {
  if (!candidate.startsWith(root + sep)) throw new ExtensionError(400, 'package entry escapes package directory');
}

/** Resolves an installed package's entry file, honoring string and conditional `exports['.']` before falling back to `main`. */
export function resolvePackageEntry(extDir: string, pkgName: string): { entryPath: string; version?: string } {
  const modulesRoot = resolve(extDir, 'node_modules');
  const pkgDir = resolve(modulesRoot, ...pkgName.split('/'));
  assertWithinDir(modulesRoot, pkgDir);
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) throw new ExtensionError(400, `installed package ${pkgName} has no package.json`);
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { main?: string; exports?: unknown; version?: string };
  const dot = isPlainObject(pkg.exports) ? pkg.exports['.'] ?? pkg.exports : pkg.exports;
  const rel = (typeof pkg.exports === 'string' ? pkg.exports : firstExportLeaf(dot)) ?? pkg.main ?? 'index.js';
  const pkgRoot = realpathSync(pkgDir);
  const rawEntry = resolve(pkgRoot, rel);
  assertWithinDir(pkgRoot, rawEntry);
  const entryPath = existsSync(rawEntry) ? realpathSync(rawEntry) : rawEntry;
  assertWithinDir(pkgRoot, entryPath);
  return { entryPath, version: pkg.version };
}

/** Identifies the installed package name from before/after `dependencies` maps (covering fresh installs, upgrades, and tarball/`github:` re-installs). */
export function detectInstalledPackageName(
  beforeDeps: Readonly<Record<string, string>>,
  afterDeps: Readonly<Record<string, string>>,
  spec: string,
): string | undefined {
  const keys = Object.keys(afterDeps);
  return keys.find((k) => !Object.hasOwn(beforeDeps, k))
    ?? keys.find((k) => beforeDeps[k] !== afterDeps[k])
    ?? keys.find((k) => afterDeps[k] === spec || afterDeps[k]?.endsWith(spec) || (spec.startsWith('github:') && afterDeps[k]?.includes(spec.slice('github:'.length))))
    ?? keys.find((k) => spec === k || spec.startsWith(`${k}@`));
}

function defaultInstaller(): PackageInstaller {
  return {
    async install(extDir, spec) {
      mkdirSync(extDir, { recursive: true });
      const pkgPath = join(extDir, 'package.json');
      if (!existsSync(pkgPath)) writeFileSync(pkgPath, '{"name":"quack-installed-extensions","private":true,"type":"module"}\n');
      const before = readDepsMap(pkgPath);
      await execFileAsync('npm', ['install', '--prefix', extDir, '--no-audit', '--no-fund', '--omit=dev', '--ignore-scripts', spec], { timeout: 120_000 });
      const added = detectInstalledPackageName(before, readDepsMap(pkgPath), spec);
      if (!added) throw new ExtensionError(400, `could not determine installed package name from "${spec}"`);
      return { packageName: added, ...resolvePackageEntry(extDir, added) };
    },
    async uninstall(extDir, packageName) {
      if (!existsSync(join(extDir, 'package.json'))) return;
      await execFileAsync('npm', ['uninstall', '--prefix', extDir, '--no-audit', '--no-fund', packageName], { timeout: 60_000 });
    },
    async loadManifest(entryPath) {
      const m = (await loadExternalManifest(entryPath)) as ExtensionManifest | undefined;
      if (!isPlainObject(m) || typeof m.name !== 'string' || !SAFE_NAME_RE.test(m.name)) {
        throw new ExtensionError(400, 'package does not export a valid `manifest` with a lowercase name');
      }
      return m as ExtensionManifest;
    },
  };
}

function readState(statePath: string): PersistedState {
  if (!existsSync(statePath)) return { loaded: [], unloaded: [], downloaded: {} };
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedState>;
    return {
      loaded: Array.isArray(raw.loaded) ? raw.loaded : [],
      unloaded: Array.isArray(raw.unloaded) ? raw.unloaded : [],
      downloaded: isPlainObject(raw.downloaded) ? (raw.downloaded as Record<string, DownloadedExtensionRecord>) : {},
    };
  } catch {
    return { loaded: [], unloaded: [], downloaded: {} };
  }
}

function collectClaimedEnvVars(allManifests: readonly ExtensionManifest[], excludeName: string): Set<string> {
  const claimed = new Set<string>();
  for (const m of allManifests) {
    if (m.name === excludeName) continue;
    for (const f of m.configSchema ?? []) if (typeof f.envVar === 'string' && f.envVar.trim()) claimed.add(f.envVar.trim().toUpperCase());
  }
  return claimed;
}

function validateManifestConfigSchema(loaded: ExtensionManifest, allManifests: readonly ExtensionManifest[]): void {
  const schema = loaded.configSchema;
  if (!schema) return;
  if (!Array.isArray(schema)) throw new ExtensionError(400, 'extension configSchema must be an array');
  const claimed = collectClaimedEnvVars(allManifests, loaded.name);
  const seen = new Set<string>();
  for (const field of schema) {
    const key = isPlainObject(field) ? field.key : undefined;
    if (typeof key !== 'string' || !key.trim() || RESERVED_SCHEMA_KEYS.has(key.trim())) {
      throw new ExtensionError(400, `invalid config schema field key "${String(key)}"`);
    }
    if (field.envVar === undefined) continue;
    if (typeof field.envVar !== 'string' || !field.envVar.trim()) throw new ExtensionError(400, `invalid config schema envVar for "${field.key}"`);
    if (isDeniedEnvVar(field.envVar)) throw new ExtensionError(400, `config schema envVar "${field.envVar}" is reserved`);
    const norm = field.envVar.trim().toUpperCase();
    if (claimed.has(norm) || seen.has(norm)) throw new ExtensionError(409, `config schema envVar "${field.envVar}" is already claimed`);
    seen.add(norm);
  }
}

const parseOptionalJson = (req: IncomingMessage) =>
  readJsonBody(req, http.readBody, { allowEmpty: true, objectOnly: true }) as Promise<Record<string, unknown>>;

/** Returns the names of every manifest that mounts a distributor HTTP app, excluding session-only extensions. */
export const appManifestNames = (list: readonly ExtensionManifest[]): Set<string> =>
  new Set(list.filter((m) => Boolean(m.app)).map((m) => m.name));

/** Manages the live plugin dependency graph, topological mount/unmount, and dynamic download/removal of extensions. */
export async function createExtensionManager(opts: ExtensionManagerOptions) {
  const currentDeployment = () => opts.getDeployment?.() ?? opts.deployment;
  const safeErr = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err);
    return opts.sanitizeError ? opts.sanitizeError(msg) : msg;
  };
  const envFor = (name: string): NodeJS.ProcessEnv => {
    const base = opts.getExtensionEnv?.(name) ?? opts.getEnv?.() ?? opts.env ?? process.env;
    return { ...base, QUACK_DATA_DIR: base.QUACK_DATA_DIR ?? opts.dataDir };
  };
  const now = opts.now ?? (() => new Date());
  const installer = opts.installer ?? defaultInstaller();
  const extDir = join(opts.dataDir, 'extensions');
  const statePath = join(extDir, 'state.json');
  const state = readState(statePath);
  const builtinNames = new Set(opts.builtinManifests.map((m) => m.name));
  const manifests: ExtensionManifest[] = [...opts.builtinManifests];
  const apps: Record<string, App> = {};
  const errors = new Map<string, string>();
  const mountOrder: string[] = [];
  const opJobs = createAsyncJobManager<ExtensionInstallOperation>({ maxJobs: MAX_OPERATIONS, isRunning: (op) => op.status === 'running' });
  const idempotency = new IdempotencyCache({ now: () => now().getTime() });
  const saveState = () => { mkdirSync(extDir, { recursive: true }); writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`); };

  let lock: Promise<void> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(() => undefined, () => undefined);
    return next;
  };

  const { fetch: distFetch, peerFetch, invokeAction } = createAppBridge(apps, opts.distributor);
  const manifestOf = (name: string) => manifests.find((m) => m.name === name);
  const loadedAppSet = () => new Set(Object.keys(apps));

  async function mountOne(name: string, startNow: boolean) {
    if (apps[name]) return;
    const m = manifestOf(name);
    if (!m?.app) return;
    const dep = currentDeployment();
    const liveEnv = envFor(name);
    const entry = dep.extensions?.[name];
    const dbPath = entry ? extensionDbPath(dep, name, liveEnv) : join(opts.dataDir, `${name}.db`);
    const app = await m.app({
      settings: entry?.settings, dbPath, distributorUrl: opts.distributorUrl, fetch: distFetch, peerFetch,
      deployment: dep, env: liveEnv, subscribe: opts.stream.subscriber(name, m.listen),
      emit: (ev) => opts.stream.emit(ev), invokeAction, manifests,
    });
    apps[name] = Object.assign(app, { pages: m.pages });
    if (!mountOrder.includes(name)) mountOrder.push(name);
    errors.delete(name);
    if (startNow) await app.start?.();
  }

  async function unmountOne(name: string) {
    const app = apps[name];
    if (!app) return;
    delete apps[name];
    const idx = mountOrder.indexOf(name);
    if (idx >= 0) mountOrder.splice(idx, 1);
    await app.stop?.();
  }

  // Restore previously downloaded external manifests from disk without failing boot on one broken package.
  for (const [name, rec] of Object.entries(state.downloaded)) {
    if (builtinNames.has(name)) continue;
    try {
      const loaded = await installer.loadManifest(resolvePackageEntry(extDir, rec.packageName).entryPath);
      validateManifestConfigSchema(loaded, manifests);
      manifests.push(loaded);
    } catch (err) {
      errors.set(name, safeErr(err));
    }
  }

  const deploymentApps = Object.keys(opts.deployment.extensions ?? {});
  const initialSet = new Set([...deploymentApps, ...state.loaded].filter((n) => !state.unloaded.includes(n)));
  for (const name of initialSet) {
    if (!manifestOf(name)?.app) {
      if (deploymentApps.includes(name)) throw new Error(`extensions.${name}: no extension named ${name} mounts an app`);
      initialSet.delete(name);
    }
  }
  const bootGraph = resolvePluginGraph(manifests, [...initialSet]);
  const bootErr = bootGraph.problems.find((p) => p.includes('cycle') || p.includes('requires'));
  if (bootErr) throw new Error(bootErr);
  for (const name of bootGraph.loadOrder) {
    try { await mountOne(name, false); } catch (err) {
      const msg = safeErr(err);
      errors.set(name, msg);
      console.warn(`extension ${name} deferred until configured: ${msg}`);
    }
  }

  const missingDepsOf = (name: string, loadedSet: ReadonlySet<string>) =>
    transitiveRequirements(manifests, name).filter((d) => Boolean(manifestOf(d)?.app) && !loadedSet.has(d));

  function snapshot(): ExtensionGraphView {
    const graph = resolvePluginGraph(manifests);
    const loadedSet = loadedAppSet();
    const nodes: ExtensionNodeView[] = graph.nodes.map((n) => {
      const rec = state.downloaded[n.name];
      const err = errors.get(n.name);
      const isLoaded = n.hasApp ? loadedSet.has(n.name) : true;
      return {
        ...n,
        source: rec ? 'downloaded' : 'builtin',
        state: err ? 'error' : isLoaded ? 'loaded' : 'unloaded',
        ...(rec && { spec: rec.spec, version: rec.version }),
        ...(err && { error: err }),
        blockedBy: n.hasApp && isLoaded ? transitiveDependents(manifests, n.name, loadedSet) : [],
        missingDeps: missingDepsOf(n.name, loadedSet),
      };
    });
    return { nodes, edges: graph.edges, loadOrder: graph.loadOrder, problems: graph.problems };
  }

  const requireAppManifest = (name: string, verb: string) => {
    const m = manifestOf(name);
    if (!m) throw new ExtensionError(404, `unknown extension: ${name}`);
    if (!m.app) throw new ExtensionError(400, `extension ${name} has no runtime app to ${verb}`);
  };

  async function load(name: string, loadOpts: { includeDeps?: boolean } = {}): Promise<ExtensionGraphView> {
    return exclusive(async () => {
      requireAppManifest(name, 'load');
      const missing = missingDepsOf(name, loadedAppSet());
      if (missing.length && loadOpts.includeDeps === false) {
        throw new ExtensionError(409, `extension ${name} requires ${missing.join(', ')} to be loaded first`, missing);
      }
      for (const target of [...missing, name]) {
        try { await mountOne(target, true); } catch (err) {
          const msg = safeErr(err);
          errors.set(target, msg);
          throw new ExtensionError(500, `failed to load ${target}: ${msg}`);
        }
        state.unloaded = state.unloaded.filter((x) => x !== target);
        if (!deploymentApps.includes(target) && !state.loaded.includes(target)) state.loaded.push(target);
      }
      saveState();
      return snapshot();
    });
  }

  async function unload(name: string, unloadOpts: { cascade?: boolean } = {}): Promise<ExtensionGraphView> {
    return exclusive(async () => {
      requireAppManifest(name, 'unload');
      const blockedBy = transitiveDependents(manifests, name, loadedAppSet());
      if (blockedBy.length && !unloadOpts.cascade) {
        throw new ExtensionError(409, `cannot unload ${name} while required by ${blockedBy.join(', ')}`, blockedBy);
      }
      for (const target of [...blockedBy, name]) {
        await unmountOne(target);
        state.loaded = state.loaded.filter((x) => x !== target);
        if (!state.unloaded.includes(target)) state.unloaded.push(target);
      }
      saveState();
      return snapshot();
    });
  }

  async function reload(name: string): Promise<void> {
    return exclusive(async () => {
      const m = manifestOf(name);
      if (!m) return;
      const remount = async () => {
        if (!m.app || (!apps[name] && state.unloaded.includes(name))) return;
        if (apps[name]) await unmountOne(name);
        try { await mountOne(name, true); } catch (err) { errors.set(name, safeErr(err)); throw err; }
      };
      if (m.onConfigChange) {
        const fallbackSettings = (currentDeployment().extensions?.[name]?.settings as Record<string, unknown> | undefined) ?? {};
        await m.onConfigChange({ ...(opts.getResolvedExtensionConfig?.(name) ?? { settings: fallbackSettings, secrets: {} }), reload: remount });
        return;
      }
      await remount();
    });
  }

  async function install(spec: string, installOpts: { load?: boolean } = {}): Promise<{ installed: string; graph: ExtensionGraphView }> {
    const trimmed = spec.trim();
    if (!isSafeSpec(trimmed)) throw new ExtensionError(400, 'invalid package specifier');
    const name = await exclusive(async () => {
      const { packageName, version, entryPath } = await installer.install(extDir, trimmed);
      const loaded = await installer.loadManifest(entryPath);
      if (builtinNames.has(loaded.name)) throw new ExtensionError(409, `extension name "${loaded.name}" conflicts with a built-in extension`);
      const existing = state.downloaded[loaded.name];
      if (existing && existing.packageName !== packageName) {
        throw new ExtensionError(409, `extension name "${loaded.name}" is already owned by package "${existing.packageName}"`);
      }
      validateManifestConfigSchema(loaded, manifests);
      const check = resolvePluginGraph([...manifests.filter((m) => m.name !== loaded.name), loaded]);
      if (check.problems.length) throw new ExtensionError(400, `invalid extension graph: ${check.problems.join('; ')}`);
      const idx = manifests.findIndex((m) => m.name === loaded.name);
      if (idx >= 0) manifests[idx] = loaded;
      else manifests.push(loaded);
      state.downloaded[loaded.name] = { name: loaded.name, spec: trimmed, packageName, version, installedAt: now().toISOString() };
      errors.delete(loaded.name);
      saveState();
      return loaded.name;
    });
    return { installed: name, graph: installOpts.load && manifestOf(name)?.app ? await load(name, { includeDeps: true }) : snapshot() };
  }

  async function remove(name: string, removeOpts: { cascade?: boolean } = {}): Promise<ExtensionGraphView> {
    return exclusive(async () => {
      if (builtinNames.has(name)) throw new ExtensionError(403, `cannot remove built-in extension ${name}`);
      if (!state.downloaded[name]) throw new ExtensionError(404, `downloaded extension not found: ${name}`);
      const dependents = transitiveDependents(manifests, name, new Set(manifests.map((m) => m.name)));
      if (dependents.length && !removeOpts.cascade) throw new ExtensionError(409, `cannot remove ${name} while required by ${dependents.join(', ')}`, dependents);
      const builtinDeps = dependents.filter((d) => builtinNames.has(d));
      if (builtinDeps.length) throw new ExtensionError(403, `cannot cascade remove ${name}: required by built-in extension ${builtinDeps.join(', ')}`, builtinDeps);
      for (const target of [...dependents, name]) {
        if (apps[target]) await unmountOne(target);
        const rec = state.downloaded[target];
        if (rec) await installer.uninstall(extDir, rec.packageName);
        delete state.downloaded[target];
        state.loaded = state.loaded.filter((x) => x !== target);
        state.unloaded = state.unloaded.filter((x) => x !== target);
        errors.delete(target);
        const idx = manifests.findIndex((m) => m.name === target);
        if (idx >= 0) manifests.splice(idx, 1);
        saveState();
      }
      return snapshot();
    });
  }

  function startAsyncInstall(spec: string, shouldLoad: boolean): ExtensionInstallOperation {
    const op: ExtensionInstallOperation = { id: randomUUID(), status: 'running', spec, startedAt: now().toISOString() };
    return opJobs.track(op, () => install(spec, { load: shouldLoad }).then(
      (out) => { op.status = 'succeeded'; op.finishedAt = now().toISOString(); op.result = { installed: out.installed, ...out.graph }; },
      (err) => { op.status = 'failed'; op.finishedAt = now().toISOString(); op.error = safeErr(err); },
    ));
  }

  async function handleInstallRoute(url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const body = await parseOptionalJson(req);
    if (typeof body.spec !== 'string' || !body.spec.trim()) throw new ExtensionError(400, 'spec must be a non-empty string');
    const spec = body.spec.trim();
    if (!isSafeSpec(spec)) throw new ExtensionError(400, 'invalid package specifier');
    const shouldLoad = body.load === true;
    const key = idempotencyKeyOf(req);
    const hit = key ? idempotency.lookup('POST /extensions/install', key, { spec, load: shouldLoad }) : undefined;
    if (hit?.status === 'conflict') return sendIdempotencyConflict(res), true;
    if (hit?.status === 'replay') return replayIdempotent(res, hit.response, http.send), true;
    if (wantsAsync(req, url)) {
      const op = startAsyncInstall(spec, shouldLoad);
      const headers = { location: `/extensions/operations/${op.id}`, 'retry-after': '2' };
      const snapshotOp = { ...op };
      if (key && hit?.status === 'miss') idempotency.store('POST /extensions/install', key, hit.bodyHash, { status: 202, headers, body: snapshotOp });
      res.setHeader('location', headers.location);
      res.setHeader('retry-after', headers['retry-after']);
      return http.send(res, 202, snapshotOp), true;
    }
    const out = await install(spec, { load: shouldLoad });
    const payload = { installed: out.installed, ...out.graph };
    if (key && hit?.status === 'miss') idempotency.store('POST /extensions/install', key, hit.bodyHash, { status: 201, body: payload });
    return http.send(res, 201, payload), true;
  }

  function handleOperationRoute(pathname: string, method: string, res: ServerResponse): boolean {
    const opMatch = /^\/extensions\/operations\/([^/]+)$/.exec(pathname);
    if (!opMatch) return false;
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const id = safeDecode(opMatch[1]!);
    if (!id) throw new ExtensionError(400, 'invalid operation id');
    const op = opJobs.get(id);
    return op ? (http.send(res, 200, op), true) : (sendProblem(res, 404, `operation ${id} not found`), true);
  }

  async function handleActionRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const { pathname } = url;
    if (pathname === '/extensions') return method !== 'GET' ? (methodNotAllowed(res, 'GET'), true) : (http.send(res, 200, snapshot()), true);
    if (pathname === '/extensions/install') return method !== 'POST' ? (methodNotAllowed(res, 'POST'), true) : handleInstallRoute(url, req, res);
    if (handleOperationRoute(pathname, method, res)) return true;
    const toggleMatch = /^\/extensions\/([^/]+)\/(load|unload)$/.exec(pathname);
    if (toggleMatch) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      const name = safeDecode(toggleMatch[1]!);
      if (!name) throw new ExtensionError(400, 'invalid extension name');
      const body = await parseOptionalJson(req);
      const next = toggleMatch[2] === 'load' ? await load(name, { includeDeps: body.includeDeps !== false }) : await unload(name, { cascade: body.cascade === true });
      return http.send(res, 200, next), true;
    }
    const delMatch = /^\/extensions\/([^/]+)$/.exec(pathname);
    if (!delMatch) return false;
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
    const name = safeDecode(delMatch[1]!);
    if (!name) throw new ExtensionError(400, 'invalid extension name');
    return http.send(res, 200, await remove(name, { cascade: url.searchParams.get('cascade') === 'true' })), true;
  }

  async function routes(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (rawUrl.startsWith('//')) return sendProblem(res, 400, 'invalid request url'), true;
    const url = new URL(rawUrl, 'http://x');
    if (url.pathname !== '/extensions' && !url.pathname.startsWith('/extensions/')) return false;
    const method = req.method ?? 'GET';
    if (rejectMutationCsrf(req, res, method, { mutating: EXT_MUTATING, bodyMethods: EXT_BODY_METHODS })) return true;
    try {
      return (await handleActionRoute(url, method, req, res)) || (sendProblem(res, 404, 'not found'), true);
    } catch (err) {
      if (err instanceof HttpError) return sendProblem(res, err.status, safeErr(err), err.extra), true;
      if (tooLarge(err)) return sendProblem(res, 413, 'body too large'), true;
      console.error(`extension route error (${method} ${url.pathname}):`, safeErr(err));
      return sendProblem(res, 500, 'internal server error'), true;
    }
  }

  return {
    apps, manifests, snapshot, load, unload, reload, install, remove, routes,
    loadedNames: () => {
      const mounted = loadedAppSet();
      return new Set(manifests.filter((m) => (m.app ? mounted.has(m.name) : !errors.has(m.name))).map((m) => m.name));
    },
    startAll: async () => { for (const name of mountOrder) await apps[name]?.start?.(); },
    stopAll: async () => {
      for (const name of [...mountOrder].reverse()) {
        await Promise.resolve(apps[name]?.stop?.()).catch((err) => console.error(`app ${name} failed to stop:`, safeErr(err)));
      }
    },
  };
}
