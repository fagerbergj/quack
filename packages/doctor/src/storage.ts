import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { CleanupFailure, CleanupPreview, CleanupTarget, CleanupTargetKind } from './types.ts';

export type DirEntry = { name: string; isDirectory: boolean; isFile: boolean };

export type StorageFs = {
  readdir(path: string): Promise<DirEntry[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number; isDirectory: boolean } | undefined>;
  rm(path: string): Promise<void>;
  rmBatch?(paths: readonly string[]): Promise<void>;
  measureDirs?(paths: readonly string[]): Promise<Map<string, number>>;
};

const DU_TIMEOUT_MS = 60_000;
const DU_MAX_BUFFER = 16 * 1024 * 1024;
const DU_BATCH_SIZE = 128;
const DU_CONCURRENCY = 4;
const STAT_CONCURRENCY = 32;
const RM_CONCURRENCY = 8;
const SHALLOW_STAT_LIMIT = 128;
const PRIORITY_CHILD_NAMES = ['metadata.json', 'events.jsonl', 'workspace', 'repo', 'tmp'] as const;

export function isStorageScanTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; killed?: unknown };
  return e.killed === true || e.code === 'ETIMEDOUT';
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(...await Promise.all(items.slice(i, i + limit).map(fn)));
  }
  return out;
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

function runDuBatch(paths: readonly string[]): Promise<Map<string, number>> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('du', ['-sb', '--', ...paths], { timeout: DU_TIMEOUT_MS, maxBuffer: DU_MAX_BUFFER }, (err, stdout) => {
      if (err?.killed) {
        rejectPromise(Object.assign(new Error('Storage scan timed out.'), { code: 'ETIMEDOUT', killed: true }));
        return;
      }
      // GNU du exits 1 when a path vanishes mid-scan while still printing the rest.
      if (err && !stdout) {
        resolvePromise(new Map());
        return;
      }
      resolvePromise(parseDuOutput(stdout));
    });
  });
}

const RM_BATCH_TIMEOUT_MS = 120_000;

function runRmBatch(paths: readonly string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('rm', ['-rf', '--', ...paths], { timeout: RM_BATCH_TIMEOUT_MS }, (err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

export const nodeStorageFs: StorageFs = {
  async readdir(path) {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() }));
    } catch {
      return [];
    }
  },
  async stat(path) {
    try {
      const s = await lstat(path);
      return { size: s.size, mtimeMs: Math.trunc(s.mtimeMs), isDirectory: s.isDirectory() };
    } catch {
      return undefined;
    }
  },
  async rm(path) {
    await rm(path, { recursive: true, force: true });
  },
  async rmBatch(paths) {
    const unique = [...new Set(paths)];
    if (unique.length === 0) return;
    await runRmBatch(unique);
  },
  async measureDirs(paths) {
    const unique = [...new Set(paths)];
    if (unique.length === 0) return new Map();
    if (unique.length <= DU_BATCH_SIZE) return runDuBatch(unique);
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += DU_BATCH_SIZE) chunks.push(unique.slice(i, i + DU_BATCH_SIZE));
    const batches = await mapLimit(chunks, DU_CONCURRENCY, runDuBatch);
    const out = new Map<string, number>();
    for (const batch of batches) {
      for (const [k, v] of batch) out.set(k, v);
    }
    return out;
  },
};

export type StorageBreakdown = {
  totalBytes: number;
  evalSessionsBytes: number;
  staleWorkdirBytes: number;
  otherReclaimableBytes: number;
  reclaimableBytes: number;
  targets: CleanupTarget[];
};

const SESSION_DIR_RE = /^[0-9a-f]{32}$/;
const RECLAIMABLE_SUBDIRS = new Set(['workspace', 'repo', 'tmp']);
const OTHER_RECLAIMABLE_DIRS = new Set(['tmp', 'cache', 'logs']);
const PREVIEW_TTL_MS = 10 * 60_000;

export const sessionDirHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

function selectShallowChildNames(entries: readonly DirEntry[]): string[] {
  const names = new Set<string>();
  const present = new Set(entries.map((e) => e.name));
  for (const name of PRIORITY_CHILD_NAMES) {
    if (present.has(name)) names.add(name);
  }
  for (const e of entries) {
    if (names.size >= SHALLOW_STAT_LIMIT) break;
    names.add(e.name);
  }
  return [...names];
}

async function shallowNewestMtimeMs(fs: StorageFs, path: string, prefetchedEntries?: readonly DirEntry[]): Promise<number> {
  const st = await fs.stat(path);
  if (!st) return 0;
  if (!st.isDirectory) return Math.trunc(st.mtimeMs);
  const entries = prefetchedEntries ?? await fs.readdir(path);
  const childStats = await Promise.all(selectShallowChildNames(entries).map((name) => fs.stat(join(path, name))));
  let newest = st.mtimeMs;
  for (const child of childStats) {
    if (child && child.mtimeMs > newest) newest = child.mtimeMs;
  }
  return Math.trunc(newest);
}

async function measureTreeBytes(fs: StorageFs, path: string): Promise<number> {
  const st = await fs.stat(path);
  if (!st) return 0;
  if (!st.isDirectory) return st.size;
  let bytes = 0;
  const entries = await fs.readdir(path);
  for (const e of entries) bytes += await measureTreeBytes(fs, join(path, e.name));
  return bytes;
}

async function measureDirSizes(fs: StorageFs, paths: readonly string[]): Promise<Map<string, number>> {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return new Map();
  let measured = new Map<string, number>();
  if (fs.measureDirs) {
    try {
      measured = await fs.measureDirs(unique);
    } catch (err) {
      if (isStorageScanTimeout(err)) throw err;
      measured = new Map();
    }
  }
  for (const p of unique) {
    if (!measured.has(p)) measured.set(p, await measureTreeBytes(fs, p));
  }
  return measured;
}

function makeTarget(kind: CleanupTargetKind, relPath: string, bytes: number, reason: string, mtimeMs: number): CleanupTarget {
  const id = `tgt_${createHash('sha256').update(`${kind}:${relPath}`).digest('hex').slice(0, 12)}`;
  return {
    id,
    path: relPath,
    kind,
    bytes,
    reason,
    ...(mtimeMs > 0 && { lastUsedAt: new Date(mtimeMs).toISOString() }),
  };
}

type EvalEntryPlan = { name: string; path: string; mtimeMs: number };
type SessionPlan =
  | { kind: 'whole'; path: string }
  | { kind: 'stale'; name: string; fileBytes: number; dirPaths: string[]; reclaimable: Array<{ sub: string; path: string; mtimeMs: number }> };
type OtherEntryPlan = { name: string; path: string; isDirectory: boolean; fileBytes: number; mtimeMs: number };

async function planEvalSessions(
  fs: StorageFs,
  dataDir: string,
  activeHashes: ReadonlySet<string>,
  reclaimableOnly: boolean,
  dirsToMeasure: string[],
): Promise<EvalEntryPlan[]> {
  const evalRoot = join(dataDir, 'eval-sessions');
  const entries = (await fs.readdir(evalRoot)).filter((e) => e.isDirectory && (!reclaimableOnly || !activeHashes.has(e.name)));
  return mapLimit(entries, STAT_CONCURRENCY, async (entry) => {
    const dirPath = join(evalRoot, entry.name);
    dirsToMeasure.push(dirPath);
    return { name: entry.name, path: dirPath, mtimeMs: await shallowNewestMtimeMs(fs, dirPath) };
  });
}

async function planStaleSession(
  fs: StorageFs,
  name: string,
  sessionPath: string,
  children: readonly DirEntry[],
  reclaimableOnly: boolean,
  dirsToMeasure: string[],
): Promise<SessionPlan> {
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
      if (isReclaimable) {
        reclaimable.push({ sub: child.name, path: childPath, mtimeMs: await shallowNewestMtimeMs(fs, childPath) });
      }
    } else if (!reclaimableOnly) {
      const st = await fs.stat(childPath);
      if (st) fileBytes += st.size;
    }
  }
  return { kind: 'stale', name, fileBytes, dirPaths, reclaimable };
}

async function planSessionDirs(
  fs: StorageFs,
  dataDir: string,
  topEntries: readonly DirEntry[],
  activeHashes: ReadonlySet<string>,
  cutoffMs: number,
  reclaimableOnly: boolean,
  dirsToMeasure: string[],
): Promise<SessionPlan[]> {
  const sessionEntries = topEntries.filter((e) => e.isDirectory && SESSION_DIR_RE.test(e.name));
  const planned = await mapLimit(sessionEntries, STAT_CONCURRENCY, async (entry): Promise<SessionPlan | undefined> => {
    const sessionPath = join(dataDir, entry.name);
    if (activeHashes.has(entry.name)) {
      if (reclaimableOnly) return undefined;
      dirsToMeasure.push(sessionPath);
      return { kind: 'whole', path: sessionPath };
    }
    const children = await fs.readdir(sessionPath);
    const newestMtimeMs = await shallowNewestMtimeMs(fs, sessionPath, children);
    if (newestMtimeMs > cutoffMs) {
      if (reclaimableOnly) return undefined;
      dirsToMeasure.push(sessionPath);
      return { kind: 'whole', path: sessionPath };
    }
    return planStaleSession(fs, entry.name, sessionPath, children, reclaimableOnly, dirsToMeasure);
  });
  return planned.filter((p): p is SessionPlan => p !== undefined);
}

async function planOtherEntries(
  fs: StorageFs,
  dataDir: string,
  topEntries: readonly DirEntry[],
  reclaimableOnly: boolean,
  dirsToMeasure: string[],
): Promise<OtherEntryPlan[]> {
  const candidates = topEntries.filter((entry) => {
    if (entry.name === 'eval-sessions' || (entry.isDirectory && SESSION_DIR_RE.test(entry.name))) return false;
    return !reclaimableOnly || (entry.isDirectory && OTHER_RECLAIMABLE_DIRS.has(entry.name));
  });
  return mapLimit(candidates, STAT_CONCURRENCY, async (entry): Promise<OtherEntryPlan> => {
    const entryPath = join(dataDir, entry.name);
    if (entry.isDirectory) {
      dirsToMeasure.push(entryPath);
      const mtimeMs = OTHER_RECLAIMABLE_DIRS.has(entry.name) ? await shallowNewestMtimeMs(fs, entryPath) : 0;
      return { name: entry.name, path: entryPath, isDirectory: true, fileBytes: 0, mtimeMs };
    }
    const st = await fs.stat(entryPath);
    return { name: entry.name, path: entryPath, isDirectory: false, fileBytes: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? 0 };
  });
}

function summarizeEvalSessions(plans: readonly EvalEntryPlan[], sizes: ReadonlyMap<string, number>, activeHashes: ReadonlySet<string>) {
  let totalBytes = 0;
  let reclaimableBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const p of plans) {
    const bytes = sizes.get(p.path) ?? 0;
    totalBytes += bytes;
    if (activeHashes.has(p.name) || bytes <= 0) continue;
    reclaimableBytes += bytes;
    targets.push(makeTarget('eval-sessions', `eval-sessions/${p.name}`, bytes, 'Completed evaluation session artifacts', p.mtimeMs));
  }
  return { totalBytes, reclaimableBytes, targets };
}

function summarizeSessions(plans: readonly SessionPlan[], sizes: ReadonlyMap<string, number>) {
  let totalSessionBytes = 0;
  let staleBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const p of plans) {
    if (p.kind === 'whole') {
      totalSessionBytes += sizes.get(p.path) ?? 0;
      continue;
    }
    totalSessionBytes += p.fileBytes;
    for (const dirPath of p.dirPaths) totalSessionBytes += sizes.get(dirPath) ?? 0;
    for (const sub of p.reclaimable) {
      const bytes = sizes.get(sub.path) ?? 0;
      if (bytes <= 0) continue;
      staleBytes += bytes;
      targets.push(makeTarget('session-workdir', `${p.name}/${sub.sub}`, bytes, 'Stale workspace from finished session', sub.mtimeMs));
    }
  }
  return { totalSessionBytes, staleBytes, targets };
}

function summarizeOtherEntries(plans: readonly OtherEntryPlan[], sizes: ReadonlyMap<string, number>, cutoffMs: number) {
  let totalOtherBytes = 0;
  let reclaimableBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const p of plans) {
    const bytes = p.isDirectory ? (sizes.get(p.path) ?? 0) : p.fileBytes;
    totalOtherBytes += bytes;
    if (p.isDirectory && OTHER_RECLAIMABLE_DIRS.has(p.name) && bytes > 0 && p.mtimeMs <= cutoffMs) {
      reclaimableBytes += bytes;
      targets.push(makeTarget('other', p.name, bytes, 'Temporary cache or log archive', p.mtimeMs));
    }
  }
  return { totalOtherBytes, reclaimableBytes, targets };
}

/** Scans Quack's data directory for storage breakdown and safe reclaimable cleanup targets. */
export async function scanStorage(opts: {
  dataDir?: string;
  fs?: StorageFs;
  activeSessionKeys: readonly string[];
  staleDays: number;
  nowMs: number;
  reclaimableOnly?: boolean;
}): Promise<StorageBreakdown> {
  if (!opts.dataDir) {
    return { totalBytes: 0, evalSessionsBytes: 0, staleWorkdirBytes: 0, otherReclaimableBytes: 0, reclaimableBytes: 0, targets: [] };
  }
  const fs = opts.fs ?? nodeStorageFs;
  const activeHashes = new Set(opts.activeSessionKeys.map(sessionDirHash));
  const cutoffMs = opts.nowMs - opts.staleDays * 86_400_000;
  const reclaimableOnly = opts.reclaimableOnly === true;
  const topEntries = await fs.readdir(opts.dataDir);
  const dirsToMeasure: string[] = [];
  const [evalPlans, sessionPlans, otherPlans] = await Promise.all([
    planEvalSessions(fs, opts.dataDir, activeHashes, reclaimableOnly, dirsToMeasure),
    planSessionDirs(fs, opts.dataDir, topEntries, activeHashes, cutoffMs, reclaimableOnly, dirsToMeasure),
    planOtherEntries(fs, opts.dataDir, topEntries, reclaimableOnly, dirsToMeasure),
  ]);
  const sizes = await measureDirSizes(fs, dirsToMeasure);
  const evalRes = summarizeEvalSessions(evalPlans, sizes, activeHashes);
  const workdirRes = summarizeSessions(sessionPlans, sizes);
  const otherRes = summarizeOtherEntries(otherPlans, sizes, cutoffMs);
  const targets = [...evalRes.targets, ...workdirRes.targets, ...otherRes.targets].sort((a, b) => b.bytes - a.bytes);
  const reclaimableBytes = evalRes.reclaimableBytes + workdirRes.staleBytes + otherRes.reclaimableBytes;
  return {
    totalBytes: evalRes.totalBytes + workdirRes.totalSessionBytes + otherRes.totalOtherBytes,
    evalSessionsBytes: evalRes.totalBytes,
    staleWorkdirBytes: workdirRes.staleBytes,
    otherReclaimableBytes: otherRes.reclaimableBytes,
    reclaimableBytes,
    targets,
  };
}

type StoredPreview = {
  preview: CleanupPreview;
  expiresAtMs: number;
  consumed: boolean;
  fingerprints: Map<string, { bytes: number; mtimeMs: number }>;
};

export type CleanupPrepareOutcome =
  | { ok: true; checkId: string; selected: CleanupTarget[] }
  | { ok: false; status: 404 | 409; code: string; detail: string };

export type CleanupChunkResult = {
  deleted: CleanupTarget[];
  failed: CleanupFailure[];
  bytesReclaimed: number;
};

function safeResolveWithin(rootDir: string, relPath: string): string | undefined {
  const base = resolve(rootDir);
  const full = resolve(base, relPath);
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || rel.includes('\0')) return undefined;
  return full;
}

function resolveTargetForCleanup(
  target: CleanupTarget,
  activeHashes: ReadonlySet<string>,
  dataDir?: string,
): { ok: true; absPath: string } | { ok: false; code: string; detail: string } {
  const [topDir = '', secondDir = ''] = target.path.split('/');
  if (activeHashes.has(topDir) || (topDir === 'eval-sessions' && activeHashes.has(secondDir))) {
    return { ok: false, code: 'preview_stale', detail: `Target ${target.path} is now in use by an active session.` };
  }
  if (!dataDir) return { ok: false, code: 'preview_stale', detail: 'Data directory is not configured.' };
  const absPath = safeResolveWithin(dataDir, target.path);
  return absPath ? { ok: true, absPath } : { ok: false, code: 'preview_stale', detail: `Invalid target path ${target.path}.` };
}

function mtimeChanged(mtimeMs: number, expected?: { bytes: number; mtimeMs: number }): boolean {
  if (mtimeMs <= 0) return true;
  if (!expected) return false;
  return expected.mtimeMs > 0 && Math.trunc(mtimeMs) !== Math.trunc(expected.mtimeMs);
}

/** Manages short-lived 2-step storage cleanup previews with expiry, staleness, and active-session guards. */
export function createCleanupManager(opts: {
  dataDir?: string;
  fs?: StorageFs;
  now: () => number;
  ttlMs?: number;
}) {
  const fs = opts.fs ?? nodeStorageFs;
  const ttlMs = opts.ttlMs ?? PREVIEW_TTL_MS;
  const previews = new Map<string, StoredPreview>();

  function pruneExpired(nowMs: number) {
    for (const [id, entry] of previews) {
      if (nowMs > entry.expiresAtMs + ttlMs) previews.delete(id);
    }
  }

  async function createPreview(checkId: string, breakdown: StorageBreakdown): Promise<CleanupPreview> {
    const nowMs = opts.now();
    pruneExpired(nowMs);
    const expiresAtMs = nowMs + ttlMs;
    const id = `cln_${randomUUID().slice(0, 12)}`;
    const fingerprints = new Map<string, { bytes: number; mtimeMs: number }>();
    for (const t of breakdown.targets) {
      fingerprints.set(t.id, { bytes: t.bytes, mtimeMs: t.lastUsedAt ? Date.parse(t.lastUsedAt) : 0 });
    }
    const preview: CleanupPreview = {
      id,
      checkId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      targets: breakdown.targets,
      totalBytes: breakdown.targets.reduce((sum, t) => sum + t.bytes, 0),
    };
    previews.set(id, { preview, expiresAtMs, consumed: false, fingerprints });
    return preview;
  }

  async function verifySelected(
    entry: StoredPreview,
    targetIds: readonly string[],
    activeSessionKeys: readonly string[],
  ): Promise<{ ok: true; selected: CleanupTarget[] } | { ok: false; code: string; detail: string }> {
    const activeHashes = new Set(activeSessionKeys.map(sessionDirHash));
    const byId = new Map(entry.preview.targets.map((t) => [t.id, t]));
    const resolved: Array<{ target: CleanupTarget; absPath: string }> = [];
    for (const tid of targetIds) {
      const target = byId.get(tid);
      if (!target) return { ok: false, code: 'target_not_in_preview', detail: `Target ${tid} is not in this cleanup preview.` };
      const check = resolveTargetForCleanup(target, activeHashes, opts.dataDir);
      if (!check.ok) return check;
      resolved.push({ target, absPath: check.absPath });
    }
    // Intentional shallow mtime guard (target + immediate children) paired with per-chunk active-session checks so confirm stays fast without re-running du across stale trees.
    const mtimes = await mapLimit(resolved, STAT_CONCURRENCY, ({ absPath }) => shallowNewestMtimeMs(fs, absPath));
    for (let i = 0; i < resolved.length; i++) {
      const { target } = resolved[i]!;
      const mtimeMs = mtimes[i] ?? 0;
      if (mtimeChanged(mtimeMs, entry.fingerprints.get(target.id))) {
        return { ok: false, code: 'preview_stale', detail: `Target ${target.path} changed since preview; refresh preview and try again.` };
      }
    }
    return { ok: true, selected: resolved.map((r) => r.target) };
  }

  async function prepareConfirm(
    previewId: string,
    targetIds: readonly string[],
    activeSessionKeys: readonly string[],
  ): Promise<CleanupPrepareOutcome> {
    const entry = previews.get(previewId);
    if (!entry) return { ok: false, status: 404, code: 'preview_not_found', detail: `Cleanup preview not found: ${previewId}` };
    if (entry.consumed) return { ok: false, status: 409, code: 'preview_consumed', detail: 'Cleanup preview was already used.' };
    if (opts.now() > entry.expiresAtMs) return { ok: false, status: 409, code: 'preview_expired', detail: 'Cleanup preview has expired; generate a fresh preview.' };
    const check = await verifySelected(entry, targetIds, activeSessionKeys);
    if (!check.ok) return { ok: false, status: 409, code: check.code, detail: check.detail };
    entry.consumed = true;
    return { ok: true, checkId: entry.preview.checkId, selected: check.selected };
  }

  async function deleteOneByOne(items: ReadonlyArray<{ target: CleanupTarget; absPath: string }>): Promise<CleanupChunkResult> {
    const deleted: CleanupTarget[] = [];
    const failed: CleanupFailure[] = [];
    let bytesReclaimed = 0;
    await mapLimit(items, RM_CONCURRENCY, async ({ target, absPath }) => {
      try {
        await fs.rm(absPath);
        deleted.push(target);
        bytesReclaimed += target.bytes;
      } catch (err) {
        failed.push({ id: target.id, reason: err instanceof Error ? err.message : String(err) });
      }
    });
    return { deleted, failed, bytesReclaimed };
  }

  async function deleteTargetsChunk(
    targets: readonly CleanupTarget[],
    activeSessionKeys: readonly string[],
  ): Promise<CleanupChunkResult> {
    const activeHashes = new Set(activeSessionKeys.map(sessionDirHash));
    const safe: Array<{ target: CleanupTarget; absPath: string }> = [];
    const failed: CleanupFailure[] = [];
    for (const target of targets) {
      const resolved = resolveTargetForCleanup(target, activeHashes, opts.dataDir);
      if (!resolved.ok) failed.push({ id: target.id, reason: resolved.detail });
      else safe.push({ target, absPath: resolved.absPath });
    }
    if (safe.length === 0) return { deleted: [], failed, bytesReclaimed: 0 };
    if (fs.rmBatch) {
      try {
        await fs.rmBatch(safe.map((s) => s.absPath));
        const deleted = safe.map((s) => s.target);
        return { deleted, failed, bytesReclaimed: deleted.reduce((sum, t) => sum + t.bytes, 0) };
      } catch {
        // Fall back to per-target rm to isolate which path failed.
      }
    }
    const res = await deleteOneByOne(safe);
    return { deleted: res.deleted, failed: [...failed, ...res.failed], bytesReclaimed: res.bytesReclaimed };
  }

  return { createPreview, prepareConfirm, deleteTargetsChunk };
}
