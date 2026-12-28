import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { mapLimit } from '@quack/sdk';
import type { CleanupFailure, CleanupPreview, CleanupTarget, CleanupTargetKind } from './types.ts';

export type DirEntry = { name: string; isDirectory: boolean; isFile: boolean };
export type StorageFs = {
  readdir(path: string): Promise<DirEntry[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number; isDirectory: boolean } | undefined>;
  rm(path: string): Promise<void>;
  rmBatch?(paths: readonly string[]): Promise<void>;
  measureDirs?(paths: readonly string[]): Promise<Map<string, number>>;
};
export type StorageBreakdown = {
  totalBytes: number; evalSessionsBytes: number; staleWorkdirBytes: number;
  otherReclaimableBytes: number; reclaimableBytes: number; targets: CleanupTarget[];
};
export type CleanupPrepareOutcome = { ok: true; checkId: string; selected: CleanupTarget[] } | { ok: false; status: 404 | 409; code: string; detail: string };
export type CleanupChunkResult = { deleted: CleanupTarget[]; failed: CleanupFailure[]; bytesReclaimed: number };

const DU_TIMEOUT_MS = 60_000;
const DU_MAX_BUFFER = 16 * 1024 * 1024;
const DU_BATCH_SIZE = 128;
const DU_CONCURRENCY = 4;
const STAT_CONCURRENCY = 32;
const SHALLOW_STAT_CONCURRENCY = 8;
const RM_CONCURRENCY = 8;
const RM_BATCH_TIMEOUT_MS = 120_000;
const SHALLOW_STAT_LIMIT = 128;
const PREVIEW_TTL_MS = 10 * 60_000;
const PRIORITY_CHILD_NAMES = ['metadata.json', 'events.jsonl', 'workspace', 'repo', 'tmp'] as const;
const SESSION_DIR_RE = /^[0-9a-f]{32}$/;
const RECLAIMABLE_SUBDIRS = new Set(['workspace', 'repo', 'tmp']);
const OTHER_RECLAIMABLE_DIRS = new Set(['tmp', 'cache', 'logs']);

export const sessionDirHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

export function isStorageScanTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; killed?: unknown };
  return e.killed === true || e.code === 'ETIMEDOUT';
}

function parseDuOutput(stdout: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const bytes = Number(line.slice(0, tab));
    const dirPath = line.slice(tab + 1);
    if (Number.isFinite(bytes) && bytes >= 0 && dirPath) out.set(dirPath, bytes);
  }
  return out;
}

const partialMeasureMaps = new WeakSet<Map<string, number>>();

function parseCompletedDuOutput(stdout: string): Map<string, number> {
  const lastNl = stdout.lastIndexOf('\n');
  return lastNl >= 0 ? parseDuOutput(stdout.slice(0, lastNl)) : new Map();
}

export type DuExec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
  cb: (err: (Error & { killed?: boolean }) | null, stdout: string) => void,
) => unknown;

export function runDuBatch(paths: readonly string[], exec: DuExec = execFile as DuExec): Promise<Map<string, number>> {
  return new Promise((res, rej) => {
    exec('du', ['-sb', '--', ...paths], { timeout: DU_TIMEOUT_MS, maxBuffer: DU_MAX_BUFFER }, (err, stdout) => {
      if (err?.killed) {
        const partial = parseCompletedDuOutput(stdout ?? '');
        if (partial.size > 0) {
          partialMeasureMaps.add(partial);
          return res(partial);
        }
        return rej(Object.assign(new Error('Storage scan timed out.'), { code: 'ETIMEDOUT', killed: true }));
      }
      // GNU du exits 1 when a path vanishes mid-scan while still printing the rest.
      res(err && !stdout ? new Map() : parseDuOutput(stdout));
    });
  });
}

function limitStat(fs: StorageFs, limit: number): StorageFs {
  let active = 0;
  const queue: Array<() => void> = [];
  const boundedStat: StorageFs['stat'] = async (path) => {
    if (active >= limit) await new Promise<void>((r) => queue.push(r));
    active++;
    try { return await fs.stat(path); }
    finally {
      active--;
      queue.shift()?.();
    }
  };
  return { ...fs, stat: boundedStat };
}

export const nodeStorageFs: StorageFs = {
  async readdir(path) {
    try { return (await readdir(path, { withFileTypes: true })).map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() })); }
    catch { return []; }
  },
  async stat(path) {
    try { const s = await lstat(path); return { size: s.size, mtimeMs: Math.trunc(s.mtimeMs), isDirectory: s.isDirectory() }; }
    catch { return undefined; }
  },
  rm: (path) => rm(path, { recursive: true, force: true }),
  async rmBatch(paths) {
    const unique = [...new Set(paths)];
    if (!unique.length) return;
    await new Promise<void>((res, rej) => execFile('rm', ['-rf', '--', ...unique], { timeout: RM_BATCH_TIMEOUT_MS }, (err) => (err ? rej(err) : res())));
  },
  async measureDirs(paths) {
    const unique = [...new Set(paths)];
    if (!unique.length) return new Map();
    if (unique.length <= DU_BATCH_SIZE) return runDuBatch(unique);
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += DU_BATCH_SIZE) chunks.push(unique.slice(i, i + DU_BATCH_SIZE));
    const out = new Map<string, number>();
    for (const batch of await mapLimit(chunks, DU_CONCURRENCY, (chunk) => runDuBatch(chunk))) {
      if (partialMeasureMaps.has(batch)) partialMeasureMaps.add(out);
      for (const [k, v] of batch) out.set(k, v);
    }
    return out;
  },
};

function selectShallowChildNames(entries: readonly DirEntry[]): string[] {
  const names = new Set<string>();
  const present = new Set(entries.map((e) => e.name));
  for (const name of PRIORITY_CHILD_NAMES) if (present.has(name)) names.add(name);
  for (const e of entries) { if (names.size >= SHALLOW_STAT_LIMIT) break; names.add(e.name); }
  return [...names];
}

async function shallowNewestMtimeMs(fs: StorageFs, path: string, prefetchedEntries?: readonly DirEntry[]): Promise<number> {
  const st = await fs.stat(path);
  if (!st) return 0;
  if (!st.isDirectory) return Math.trunc(st.mtimeMs);
  const childNames = selectShallowChildNames(prefetchedEntries ?? await fs.readdir(path));
  const childStats = await mapLimit(childNames, SHALLOW_STAT_CONCURRENCY, (n) => fs.stat(join(path, n)));
  return Math.trunc(childStats.reduce((max, c) => (c && c.mtimeMs > max ? c.mtimeMs : max), st.mtimeMs));
}

async function measureTreeBytes(fs: StorageFs, path: string): Promise<number> {
  const st = await fs.stat(path);
  if (!st) return 0;
  if (!st.isDirectory) return st.size;
  let bytes = 0;
  for (const e of await fs.readdir(path)) bytes += await measureTreeBytes(fs, join(path, e.name));
  return bytes;
}

async function measureDirSizes(fs: StorageFs, paths: readonly string[]): Promise<Map<string, number>> {
  const unique = [...new Set(paths)];
  if (!unique.length) return new Map();
  let measured = new Map<string, number>();
  if (fs.measureDirs) {
    try { measured = await fs.measureDirs(unique); }
    catch (err) { if (isStorageScanTimeout(err)) throw err; }
  }
  if (partialMeasureMaps.has(measured)) return measured;
  for (const p of unique) if (!measured.has(p)) measured.set(p, await measureTreeBytes(fs, p));
  return measured;
}

const makeTarget = (kind: CleanupTargetKind, relPath: string, bytes: number, reason: string, mtimeMs: number): CleanupTarget => ({
  id: `tgt_${createHash('sha256').update(`${kind}:${relPath}`).digest('hex').slice(0, 12)}`,
  path: relPath, kind, bytes, reason, ...(mtimeMs > 0 && { lastUsedAt: new Date(mtimeMs).toISOString() }),
});

type EvalEntryPlan = { name: string; path: string; mtimeMs: number };
type SessionPlan =
  | { kind: 'whole'; path: string }
  | { kind: 'stale'; name: string; fileBytes: number; dirPaths: string[]; reclaimable: Array<{ sub: string; path: string; mtimeMs: number }> };
type OtherEntryPlan = { name: string; path: string; isDirectory: boolean; fileBytes: number; mtimeMs: number };

async function planStaleSession(fs: StorageFs, name: string, sessionPath: string, children: readonly DirEntry[], reclaimableOnly: boolean, dirsToMeasure: string[]): Promise<SessionPlan> {
  let fileBytes = 0;
  const dirPaths: string[] = [];
  const reclaimable: Array<{ sub: string; path: string; mtimeMs: number }> = [];
  for (const child of children) {
    const childPath = join(sessionPath, child.name);
    if (child.isDirectory) {
      const isReclaimable = RECLAIMABLE_SUBDIRS.has(child.name);
      if (reclaimableOnly && !isReclaimable) continue;
      dirPaths.push(childPath);
      dirsToMeasure.push(childPath);
      if (isReclaimable) reclaimable.push({ sub: child.name, path: childPath, mtimeMs: await shallowNewestMtimeMs(fs, childPath) });
    } else if (!reclaimableOnly) {
      fileBytes += (await fs.stat(childPath))?.size ?? 0;
    }
  }
  return { kind: 'stale', name, fileBytes, dirPaths, reclaimable };
}

async function planSessionDirs(fs: StorageFs, dataDir: string, topEntries: readonly DirEntry[], activeHashes: ReadonlySet<string>, cutoffMs: number, reclaimableOnly: boolean, dirsToMeasure: string[]): Promise<SessionPlan[]> {
  const entries = topEntries.filter((e) => e.isDirectory && SESSION_DIR_RE.test(e.name));
  const planned = await mapLimit(entries, STAT_CONCURRENCY, async (entry): Promise<SessionPlan | undefined> => {
    const sessionPath = join(dataDir, entry.name);
    const active = activeHashes.has(entry.name);
    const children = active ? undefined : await fs.readdir(sessionPath);
    if (active || await shallowNewestMtimeMs(fs, sessionPath, children) > cutoffMs) {
      if (reclaimableOnly) return undefined;
      dirsToMeasure.push(sessionPath);
      return { kind: 'whole', path: sessionPath };
    }
    return planStaleSession(fs, entry.name, sessionPath, children!, reclaimableOnly, dirsToMeasure);
  });
  return planned.filter((p): p is SessionPlan => p !== undefined);
}

function tallySessionPlans(sessionPlans: SessionPlan[], sizes: Map<string, number>, targets: CleanupTarget[]): { totalSessionBytes: number; staleWorkdirBytes: number } {
  let [totalSessionBytes, staleWorkdirBytes] = [0, 0];
  for (const p of sessionPlans) {
    if (p.kind === 'whole') { totalSessionBytes += sizes.get(p.path) ?? 0; continue; }
    totalSessionBytes += p.fileBytes + p.dirPaths.reduce((s, d) => s + (sizes.get(d) ?? 0), 0);
    for (const sub of p.reclaimable) {
      const b = sizes.get(sub.path) ?? 0;
      if (b > 0) { staleWorkdirBytes += b; targets.push(makeTarget('session-workdir', `${p.name}/${sub.sub}`, b, 'Stale workspace from finished session', sub.mtimeMs)); }
    }
  }
  return { totalSessionBytes, staleWorkdirBytes };
}

function aggregateStorageBreakdown(
  evalPlans: EvalEntryPlan[], sessionPlans: SessionPlan[], otherPlans: OtherEntryPlan[],
  sizes: Map<string, number>, activeHashes: ReadonlySet<string>, cutoffMs: number,
): StorageBreakdown {
  let [evalSessionsBytes, evalReclaimable, totalOtherBytes, otherReclaimableBytes] = [0, 0, 0, 0];
  const targets: CleanupTarget[] = [];
  for (const p of evalPlans) {
    const b = sizes.get(p.path) ?? 0;
    evalSessionsBytes += b;
    if (!activeHashes.has(p.name) && b > 0) { evalReclaimable += b; targets.push(makeTarget('eval-sessions', `eval-sessions/${p.name}`, b, 'Completed evaluation session artifacts', p.mtimeMs)); }
  }
  const { totalSessionBytes, staleWorkdirBytes } = tallySessionPlans(sessionPlans, sizes, targets);
  for (const p of otherPlans) {
    const b = p.isDirectory ? (sizes.get(p.path) ?? 0) : p.fileBytes;
    totalOtherBytes += b;
    if (p.isDirectory && OTHER_RECLAIMABLE_DIRS.has(p.name) && b > 0 && p.mtimeMs <= cutoffMs) {
      otherReclaimableBytes += b;
      targets.push(makeTarget('other', p.name, b, 'Temporary cache or log archive', p.mtimeMs));
    }
  }
  targets.sort((a, b) => b.bytes - a.bytes);
  return { totalBytes: evalSessionsBytes + totalSessionBytes + totalOtherBytes, evalSessionsBytes, staleWorkdirBytes, otherReclaimableBytes, reclaimableBytes: evalReclaimable + staleWorkdirBytes + otherReclaimableBytes, targets };
}

/** Scans Quack's data directory for storage breakdown and safe reclaimable cleanup targets. */
export async function scanStorage(opts: {
  dataDir?: string; fs?: StorageFs; activeSessionKeys: readonly string[]; staleDays: number; nowMs: number; reclaimableOnly?: boolean;
}): Promise<StorageBreakdown> {
  if (!opts.dataDir) return { totalBytes: 0, evalSessionsBytes: 0, staleWorkdirBytes: 0, otherReclaimableBytes: 0, reclaimableBytes: 0, targets: [] };
  const fs = limitStat(opts.fs ?? nodeStorageFs, STAT_CONCURRENCY);
  const activeHashes = new Set(opts.activeSessionKeys.map(sessionDirHash));
  const cutoffMs = opts.nowMs - opts.staleDays * 86_400_000;
  const reclaimableOnly = opts.reclaimableOnly === true;
  const topEntries = await fs.readdir(opts.dataDir);
  const dirsToMeasure: string[] = [];
  const evalRoot = join(opts.dataDir, 'eval-sessions');
  const evalEntries = await fs.readdir(evalRoot);

  const [evalPlans, sessionPlans, otherPlans] = await Promise.all([
    mapLimit(evalEntries.filter((e) => e.isDirectory && (!reclaimableOnly || !activeHashes.has(e.name))), STAT_CONCURRENCY, async (e): Promise<EvalEntryPlan> => {
      const dirPath = join(evalRoot, e.name);
      dirsToMeasure.push(dirPath);
      return { name: e.name, path: dirPath, mtimeMs: await shallowNewestMtimeMs(fs, dirPath) };
    }),
    planSessionDirs(fs, opts.dataDir, topEntries, activeHashes, cutoffMs, reclaimableOnly, dirsToMeasure),
    mapLimit(topEntries.filter((e) => e.name !== 'eval-sessions' && !(e.isDirectory && SESSION_DIR_RE.test(e.name)) && (!reclaimableOnly || (e.isDirectory && OTHER_RECLAIMABLE_DIRS.has(e.name)))), STAT_CONCURRENCY, async (e): Promise<OtherEntryPlan> => {
      const p = join(opts.dataDir!, e.name);
      if (e.isDirectory) {
        dirsToMeasure.push(p);
        return { name: e.name, path: p, isDirectory: true, fileBytes: 0, mtimeMs: OTHER_RECLAIMABLE_DIRS.has(e.name) ? await shallowNewestMtimeMs(fs, p) : 0 };
      }
      const st = await fs.stat(p);
      return { name: e.name, path: p, isDirectory: false, fileBytes: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? 0 };
    }),
  ]);
  return aggregateStorageBreakdown(evalPlans, sessionPlans, otherPlans, await measureDirSizes(fs, dirsToMeasure), activeHashes, cutoffMs);
}

type StoredPreview = { preview: CleanupPreview; expiresAtMs: number; consumed: boolean; fingerprints: Map<string, { bytes: number; mtimeMs: number }> };

function resolveTargetForCleanup(target: CleanupTarget, activeHashes: ReadonlySet<string>, dataDir?: string): { ok: true; absPath: string } | { ok: false; code: string; detail: string } {
  const [topDir = '', secondDir = ''] = target.path.split('/');
  if (activeHashes.has(topDir) || (topDir === 'eval-sessions' && activeHashes.has(secondDir))) {
    return { ok: false, code: 'preview_stale', detail: `Target ${target.path} is now in use by an active session.` };
  }
  if (!dataDir) return { ok: false, code: 'preview_stale', detail: 'Data directory is not configured.' };
  const base = resolve(dataDir);
  const full = resolve(base, target.path);
  const rel = relative(base, full);
  return rel && !rel.startsWith('..') && !rel.includes('\0')
    ? { ok: true, absPath: full }
    : { ok: false, code: 'preview_stale', detail: `Invalid target path ${target.path}.` };
}

/** Manages short-lived 2-step storage cleanup previews with expiry, staleness, and active-session guards. */
export function createCleanupManager(opts: { dataDir?: string; fs?: StorageFs; now: () => number; ttlMs?: number }) {
  const fs = opts.fs ?? nodeStorageFs;
  const ttlMs = opts.ttlMs ?? PREVIEW_TTL_MS;
  const previews = new Map<string, StoredPreview>();

  async function createPreview(checkId: string, breakdown: StorageBreakdown): Promise<CleanupPreview> {
    const nowMs = opts.now();
    for (const [id, entry] of previews) if (nowMs > entry.expiresAtMs + ttlMs) previews.delete(id);
    const expiresAtMs = nowMs + ttlMs;
    const id = `cln_${randomUUID().slice(0, 12)}`;
    const fingerprints = new Map(breakdown.targets.map((t) => [t.id, { bytes: t.bytes, mtimeMs: t.lastUsedAt ? Date.parse(t.lastUsedAt) : 0 }]));
    const preview: CleanupPreview = {
      id, checkId, expiresAt: new Date(expiresAtMs).toISOString(), targets: breakdown.targets,
      totalBytes: breakdown.targets.reduce((sum, t) => sum + t.bytes, 0),
    };
    previews.set(id, { preview, expiresAtMs, consumed: false, fingerprints });
    return preview;
  }

  async function prepareConfirm(previewId: string, targetIds: readonly string[], activeSessionKeys: readonly string[]): Promise<CleanupPrepareOutcome> {
    const entry = previews.get(previewId);
    if (!entry) return { ok: false, status: 404, code: 'preview_not_found', detail: `Cleanup preview not found: ${previewId}` };
    if (entry.consumed) return { ok: false, status: 409, code: 'preview_consumed', detail: 'Cleanup preview was already used.' };
    if (opts.now() > entry.expiresAtMs) return { ok: false, status: 409, code: 'preview_expired', detail: 'Cleanup preview has expired; generate a fresh preview.' };
    const activeHashes = new Set(activeSessionKeys.map(sessionDirHash));
    const byId = new Map(entry.preview.targets.map((t) => [t.id, t]));
    const resolved: Array<{ target: CleanupTarget; absPath: string }> = [];
    for (const tid of targetIds) {
      const target = byId.get(tid);
      if (!target) return { ok: false, status: 409, code: 'target_not_in_preview', detail: `Target ${tid} is not in this cleanup preview.` };
      const check = resolveTargetForCleanup(target, activeHashes, opts.dataDir);
      if (!check.ok) return { ok: false, status: 409, code: check.code, detail: check.detail };
      resolved.push({ target, absPath: check.absPath });
    }
    // Shallow mtime guard paired with per-chunk active-session checks keeps confirm fast without re-running du.
    const boundedFs = limitStat(fs, STAT_CONCURRENCY);
    const mtimes = await mapLimit(resolved, STAT_CONCURRENCY, ({ absPath }) => shallowNewestMtimeMs(boundedFs, absPath));
    for (let i = 0; i < resolved.length; i++) {
      const { target } = resolved[i]!;
      const expected = entry.fingerprints.get(target.id);
      const mtimeMs = mtimes[i] ?? 0;
      if (mtimeMs <= 0 || (expected && expected.mtimeMs > 0 && Math.trunc(mtimeMs) !== Math.trunc(expected.mtimeMs))) {
        return { ok: false, status: 409, code: 'preview_stale', detail: `Target ${target.path} changed since preview; refresh preview and try again.` };
      }
    }
    entry.consumed = true;
    return { ok: true, checkId: entry.preview.checkId, selected: resolved.map((r) => r.target) };
  }

  async function deleteTargetsChunk(targets: readonly CleanupTarget[], activeSessionKeys: readonly string[]): Promise<CleanupChunkResult> {
    const activeHashes = new Set(activeSessionKeys.map(sessionDirHash));
    const safe: Array<{ target: CleanupTarget; absPath: string }> = [];
    const failed: CleanupFailure[] = [];
    for (const target of targets) {
      const r = resolveTargetForCleanup(target, activeHashes, opts.dataDir);
      if (!r.ok) failed.push({ id: target.id, reason: r.detail });
      else safe.push({ target, absPath: r.absPath });
    }
    if (!safe.length) return { deleted: [], failed, bytesReclaimed: 0 };
    if (fs.rmBatch) {
      try {
        await fs.rmBatch(safe.map((s) => s.absPath));
        const deleted = safe.map((s) => s.target);
        return { deleted, failed, bytesReclaimed: deleted.reduce((sum, t) => sum + t.bytes, 0) };
      } catch { /* fall back to per-target rm */ }
    }
    const deleted: CleanupTarget[] = [];
    let bytesReclaimed = 0;
    await mapLimit(safe, RM_CONCURRENCY, async ({ target, absPath }) => {
      try { await fs.rm(absPath); deleted.push(target); bytesReclaimed += target.bytes; }
      catch (err) { failed.push({ id: target.id, reason: err instanceof Error ? err.message : String(err) }); }
    });
    return { deleted, failed, bytesReclaimed };
  }

  return { createPreview, prepareConfirm, deleteTargetsChunk };
}
