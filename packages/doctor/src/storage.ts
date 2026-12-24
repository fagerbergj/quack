import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { CleanupFailure, CleanupPreview, CleanupTarget, CleanupTargetKind } from './types.ts';

export type DirEntry = { name: string; isDirectory: boolean; isFile: boolean };

export type StorageFs = {
  readdir(path: string): Promise<DirEntry[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number; isDirectory: boolean } | undefined>;
  rm(path: string): Promise<void>;
};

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
      return { size: s.size, mtimeMs: s.mtimeMs, isDirectory: s.isDirectory() };
    } catch {
      return undefined;
    }
  },
  async rm(path) {
    await rm(path, { recursive: true, force: true });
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
const RECLAIMABLE_SUBDIRS = ['workspace', 'repo', 'tmp'] as const;
const OTHER_RECLAIMABLE_DIRS = new Set(['tmp', 'cache', 'logs']);
const PREVIEW_TTL_MS = 10 * 60_000;

export const sessionDirHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

async function measureTree(fs: StorageFs, path: string): Promise<{ bytes: number; newestMtimeMs: number }> {
  const st = await fs.stat(path);
  if (!st) return { bytes: 0, newestMtimeMs: 0 };
  if (!st.isDirectory) return { bytes: st.size, newestMtimeMs: st.mtimeMs };
  let bytes = 0;
  let newest = st.mtimeMs;
  const entries = await fs.readdir(path);
  for (const e of entries) {
    const child = await measureTree(fs, join(path, e.name));
    bytes += child.bytes;
    if (child.newestMtimeMs > newest) newest = child.newestMtimeMs;
  }
  return { bytes, newestMtimeMs: newest };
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

async function scanEvalSessions(fs: StorageFs, dataDir: string, activeHashes: ReadonlySet<string>): Promise<{ totalBytes: number; reclaimableBytes: number; targets: CleanupTarget[] }> {
  const evalRoot = join(dataDir, 'eval-sessions');
  const entries = await fs.readdir(evalRoot);
  let totalBytes = 0;
  let reclaimableBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const stats = await measureTree(fs, join(evalRoot, entry.name));
    totalBytes += stats.bytes;
    if (activeHashes.has(entry.name) || stats.bytes <= 0) continue;
    reclaimableBytes += stats.bytes;
    targets.push(makeTarget('eval-sessions', `eval-sessions/${entry.name}`, stats.bytes, 'Completed evaluation session artifacts', stats.newestMtimeMs));
  }
  return { totalBytes, reclaimableBytes, targets };
}

async function scanStaleSessionWorkdirs(
  fs: StorageFs,
  dataDir: string,
  topEntries: readonly DirEntry[],
  activeHashes: ReadonlySet<string>,
  cutoffMs: number,
): Promise<{ totalSessionBytes: number; staleBytes: number; targets: CleanupTarget[] }> {
  let totalSessionBytes = 0;
  let staleBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const entry of topEntries) {
    if (!entry.isDirectory || !SESSION_DIR_RE.test(entry.name)) continue;
    const sessionPath = join(dataDir, entry.name);
    const full = await measureTree(fs, sessionPath);
    totalSessionBytes += full.bytes;
    if (activeHashes.has(entry.name) || full.newestMtimeMs > cutoffMs) continue;
    for (const sub of RECLAIMABLE_SUBDIRS) {
      const subPath = join(sessionPath, sub);
      const subStat = await fs.stat(subPath);
      if (!subStat?.isDirectory) continue;
      const subTree = await measureTree(fs, subPath);
      if (subTree.bytes <= 0) continue;
      staleBytes += subTree.bytes;
      targets.push(makeTarget('session-workdir', `${entry.name}/${sub}`, subTree.bytes, 'Stale workspace from finished session', subTree.newestMtimeMs));
    }
  }
  return { totalSessionBytes, staleBytes, targets };
}

async function scanOtherEntries(fs: StorageFs, dataDir: string, topEntries: readonly DirEntry[], cutoffMs: number): Promise<{ totalOtherBytes: number; reclaimableBytes: number; targets: CleanupTarget[] }> {
  let totalOtherBytes = 0;
  let reclaimableBytes = 0;
  const targets: CleanupTarget[] = [];
  for (const entry of topEntries) {
    if (entry.name === 'eval-sessions' || (entry.isDirectory && SESSION_DIR_RE.test(entry.name))) continue;
    const stats = await measureTree(fs, join(dataDir, entry.name));
    totalOtherBytes += stats.bytes;
    if (entry.isDirectory && OTHER_RECLAIMABLE_DIRS.has(entry.name) && stats.bytes > 0 && stats.newestMtimeMs <= cutoffMs) {
      reclaimableBytes += stats.bytes;
      targets.push(makeTarget('other', entry.name, stats.bytes, 'Temporary cache or log archive', stats.newestMtimeMs));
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
}): Promise<StorageBreakdown> {
  if (!opts.dataDir) {
    return { totalBytes: 0, evalSessionsBytes: 0, staleWorkdirBytes: 0, otherReclaimableBytes: 0, reclaimableBytes: 0, targets: [] };
  }
  const fs = opts.fs ?? nodeStorageFs;
  const activeHashes = new Set(opts.activeSessionKeys.map(sessionDirHash));
  const cutoffMs = opts.nowMs - opts.staleDays * 86_400_000;
  const topEntries = await fs.readdir(opts.dataDir);
  const [evalRes, workdirRes, otherRes] = await Promise.all([
    scanEvalSessions(fs, opts.dataDir, activeHashes),
    scanStaleSessionWorkdirs(fs, opts.dataDir, topEntries, activeHashes, cutoffMs),
    scanOtherEntries(fs, opts.dataDir, topEntries, cutoffMs),
  ]);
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

export type CleanupConfirmOutcome =
  | { ok: true; deleted: CleanupTarget[]; failed: CleanupFailure[]; totalBytesReclaimed: number }
  | { ok: false; status: 404 | 409; code: string; detail: string };

function safeResolveWithin(rootDir: string, relPath: string): string | undefined {
  const base = resolve(rootDir);
  const full = resolve(base, relPath);
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || rel.includes('\0')) return undefined;
  return full;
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
    const selected: CleanupTarget[] = [];
    for (const tid of targetIds) {
      const target = byId.get(tid);
      if (!target) return { ok: false, code: 'target_not_in_preview', detail: `Target ${tid} is not in this cleanup preview.` };
      const topDir = target.path.split('/')[0] ?? '';
      const secondDir = target.path.split('/')[1] ?? '';
      if (activeHashes.has(topDir) || (topDir === 'eval-sessions' && activeHashes.has(secondDir))) {
        return { ok: false, code: 'preview_stale', detail: `Target ${target.path} is now in use by an active session.` };
      }
      if (!opts.dataDir) return { ok: false, code: 'preview_stale', detail: 'Data directory is not configured.' };
      const absPath = safeResolveWithin(opts.dataDir, target.path);
      if (!absPath) return { ok: false, code: 'preview_stale', detail: `Invalid target path ${target.path}.` };
      const current = await measureTree(fs, absPath);
      const expected = entry.fingerprints.get(tid);
      const changed = current.bytes === 0 || Boolean(expected && (current.bytes !== expected.bytes || (expected.mtimeMs > 0 && current.newestMtimeMs !== expected.mtimeMs)));
      if (changed) {
        return { ok: false, code: 'preview_stale', detail: `Target ${target.path} changed since preview; refresh preview and try again.` };
      }
      selected.push(target);
    }
    return { ok: true, selected };
  }

  async function confirm(previewId: string, targetIds: readonly string[], activeSessionKeys: readonly string[]): Promise<CleanupConfirmOutcome> {
    const entry = previews.get(previewId);
    if (!entry) return { ok: false, status: 404, code: 'preview_not_found', detail: `Cleanup preview not found: ${previewId}` };
    if (entry.consumed) return { ok: false, status: 409, code: 'preview_consumed', detail: 'Cleanup preview was already used.' };
    if (opts.now() > entry.expiresAtMs) return { ok: false, status: 409, code: 'preview_expired', detail: 'Cleanup preview has expired; generate a fresh preview.' };
    const check = await verifySelected(entry, targetIds, activeSessionKeys);
    if (!check.ok) return { ok: false, status: 409, code: check.code, detail: check.detail };
    entry.consumed = true;
    const deleted: CleanupTarget[] = [];
    const failed: CleanupFailure[] = [];
    let totalBytesReclaimed = 0;
    for (const target of check.selected) {
      const absPath = safeResolveWithin(opts.dataDir!, target.path)!;
      try {
        await fs.rm(absPath);
        deleted.push(target);
        totalBytesReclaimed += target.bytes;
      } catch (err) {
        failed.push({ id: target.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: true, deleted, failed, totalBytesReclaimed };
  }

  return { createPreview, confirm };
}
