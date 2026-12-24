import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inProcessFetch, type AppContext, type ConfigSnapshot, type DomainEvent, type ExtensionGraphView, type LoopEvent } from '@quack/sdk';
import { createDoctorApp, doctorSettingsProblems, type DoctorAppOverrides } from '../src/app.ts';
import { ALL_CHECK_IDS } from '../src/checks.ts';
import { openDoctorDb } from '../src/db.ts';
import { manifest } from '../src/manifest.ts';
import { doctorReportKind } from '../src/report.ts';
import { sessionDirHash, type DirEntry, type StorageFs } from '../src/storage.ts';
import type { Checkup, CleanupPreview, CleanupResult, DismissSignalResult, HealthSnapshot, RetestResult, Run, Signal, SignalList } from '../src/types.ts';

type VirtualDir = { kind: 'dir'; mtimeMs: number; children: Map<string, VirtualNode> };
type VirtualNode = VirtualDir | { kind: 'file'; mtimeMs: number; size: number };

function createMemoryFs(initial: Record<string, { size: number; mtimeMs: number }>): { fs: StorageFs; exists: (path: string) => boolean; mutateSize: (path: string, size: number) => void } {
  const root: VirtualDir = { kind: 'dir', mtimeMs: 1000, children: new Map() };
  const split = (p: string) => p.replace(/^\/+/, '').split('/').filter(Boolean);

  function setFile(path: string, size: number, mtimeMs: number) {
    const parts = split(path);
    let cur: VirtualDir = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let next = cur.children.get(seg);
      if (!next || next.kind !== 'dir') {
        next = { kind: 'dir', mtimeMs, children: new Map() };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    const leaf = parts.at(-1)!;
    cur.children.set(leaf, { kind: 'file', mtimeMs, size });
  }

  for (const [p, meta] of Object.entries(initial)) setFile(p, meta.size, meta.mtimeMs);

  function resolveNode(path: string): VirtualNode | undefined {
    let cur: VirtualNode = root;
    for (const seg of split(path)) {
      if (cur.kind !== 'dir') return undefined;
      const next = cur.children.get(seg);
      if (!next) return undefined;
      cur = next;
    }
    return cur;
  }

  const fs: StorageFs = {
    async readdir(path) {
      const node = resolveNode(path);
      if (!node || node.kind !== 'dir') return [];
      const out: DirEntry[] = [];
      for (const [name, child] of node.children) {
        out.push({ name, isDirectory: child.kind === 'dir', isFile: child.kind === 'file' });
      }
      return out;
    },
    async stat(path) {
      const node = resolveNode(path);
      if (!node) return undefined;
      return { size: node.kind === 'file' ? node.size : 0, mtimeMs: node.mtimeMs, isDirectory: node.kind === 'dir' };
    },
    async rm(path) {
      const parts = split(path);
      const leaf = parts.pop();
      if (!leaf) return;
      const parent = resolveNode('/' + parts.join('/'));
      if (parent && parent.kind === 'dir') parent.children.delete(leaf);
    },
  };

  return {
    fs,
    exists: (path) => Boolean(resolveNode(path)),
    mutateSize: (path, size) => {
      const node = resolveNode(path);
      if (node && node.kind === 'file') node.size = size;
    },
  };
}

function makeConfigSnapshot(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
  return {
    onboardingNeeded: false,
    general: { defaultModel: 'local/qwen4-35b', fallbackModel: 'backup/flash', defaultPermissions: 'auto' },
    providers: [
      { id: 'local', name: 'Local', baseUrl: 'http://llm.local/v1', models: {}, hide: [], updatedAt: '2026-12-24T00:00:00Z' },
      { id: 'backup', name: 'Backup', baseUrl: 'http://backup.local/v1', models: {}, hide: [], updatedAt: '2026-12-24T00:00:00Z' },
    ],
    extensions: [
      { name: 'github', description: 'GitHub', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
      { name: 'google', description: 'Google', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
      { name: 'memory', description: 'Memory', loaded: true, schema: [], values: { embedProvider: 'local' }, secrets: {}, missingRequired: [] },
      { name: 'automations', description: 'Automations', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
    ],
    secrets: [
      { scope: 'ext:github', key: 'webhookSecret', label: 'Webhook secret', usedBy: 'github', ref: { source: 'env', key: 'QUACK_GH_WEBHOOK_SECRET', resolved: true, updatedAt: '2026-12-24T00:00:00Z' } },
    ],
    masterKey: { source: 'env', keyVersion: 1 },
    ...overrides,
  };
}

function makeExtGraph(overrides: Partial<ExtensionGraphView> = {}): ExtensionGraphView {
  const mkNode = (name: string, state: 'loaded' | 'unloaded' | 'error' = 'loaded', error?: string) => ({
    name,
    state,
    source: 'builtin' as const,
    hasApp: true,
    hasSession: true,
    hasWorkflows: false,
    deployment: false,
    emits: [],
    listen: [],
    actions: [],
    requires: [],
    optional: [],
    peers: [],
    dependents: [],
    blockedBy: [],
    missingDeps: [],
    ...(error && { error }),
  });
  return {
    nodes: [mkNode('github'), mkNode('google'), mkNode('memory'), mkNode('automations'), mkNode('doctor')],
    edges: [],
    loadOrder: ['memory', 'github', 'google', 'automations', 'doctor'],
    problems: [],
    ...overrides,
  };
}

function buildTestHarness(opts: {
  config?: ConfigSnapshot;
  graph?: ExtensionGraphView;
  runningSessions?: string[];
  peerHandlers?: Record<string, (url: string) => Response>;
  probeHandler?: (url: string) => Response;
  env?: NodeJS.ProcessEnv;
  overrides?: DoctorAppOverrides;
} = {}) {
  let currentMs = Date.parse('2026-12-24T12:00:00Z');
  const listeners = new Set<(session: string, event: LoopEvent) => void>();
  const emitted: DomainEvent[] = [];
  const submittedSessions: Array<{ url: string; body: Record<string, unknown> }> = [];
  const config = opts.config ?? makeConfigSnapshot();
  const graph = opts.graph ?? makeExtGraph();

  const distFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/config')) return new Response(JSON.stringify(config), { status: 200 });
    if (url.endsWith('/extensions')) return new Response(JSON.stringify(graph), { status: 200 });
    if (url.includes('/sessions?q=state:running')) {
      const sessions = (opts.runningSessions ?? []).map((key) => ({ key, state: 'running' }));
      return new Response(JSON.stringify({ sessions }), { status: 200 });
    }
    if (url.includes('/invocations')) {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      submittedSessions.push({ url, body });
      return new Response(JSON.stringify({ status: 'placed' }), { status: 202 });
    }
    return new Response('{}', { status: 404 });
  };

  const peerFetch = (name: string): typeof fetch => async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const custom = opts.peerHandlers?.[name];
    if (custom) return custom(url);
    if (name === 'github') return new Response(JSON.stringify({ pulls: [{ number: 1 }] }), { status: 200 });
    if (name === 'google') return new Response(JSON.stringify({ accounts: [{ email: 'me@example.com', status: 'ok' }] }), { status: 200 });
    if (name === 'memory') return new Response(JSON.stringify({ sessions: 12, chunks: 420 }), { status: 200 });
    if (name === 'automations') return new Response(JSON.stringify({ automations: [{ id: 'a1' }] }), { status: 200 });
    return new Response('{"error":"no such app"}', { status: 404 });
  };

  const probeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (opts.probeHandler) return opts.probeHandler(url);
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };

  const ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'peerFetch' | 'deployment' | 'env' | 'subscribe' | 'emit'> = {
    settings: {},
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: distFetch,
    peerFetch,
    deployment: { providers: {}, extensions: { doctor: {} } },
    env: opts.env ?? { QUACK_SESSION_DRIVER: 'process' },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit: (ev) => emitted.push(ev),
  };

  const app = createDoctorApp(ctx, {
    probeFetch,
    now: () => currentMs,
    autoRunOnStart: false,
    ...opts.overrides,
  });

  const api = inProcessFetch((req, res) => app.handle(req, res));

  return {
    app,
    api,
    emitted,
    submittedSessions,
    advanceMs: (delta: number) => { currentMs += delta; },
    now: () => currentMs,
    publish: (session: string, event: Omit<LoopEvent, 'seq' | 'id' | 'at'>) => {
      const full = { seq: 1, id: 'ev_1', at: currentMs, ...event } as LoopEvent;
      for (const fn of listeners) fn(session, full);
    },
  };
}

test('openDoctorDb drops legacy Doctor v1 tables cleanly on upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-doctor-migrate-'));
  const dbPath = join(dir, 'doctor.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE scanned_sessions (session_key TEXT PRIMARY KEY);
      CREATE TABLE incidents (fingerprint TEXT PRIMARY KEY);
      CREATE TABLE occurrences (id INTEGER PRIMARY KEY);
      INSERT INTO incidents (fingerprint) VALUES ('old-fp');
    `);
    legacy.close();

    const db = openDoctorDb(dbPath);
    db.close();

    const verify = new DatabaseSync(dbPath);
    const tables = (verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    verify.close();
    assert.ok(!tables.includes('scanned_sessions'));
    assert.ok(!tables.includes('incidents'));
    assert.ok(!tables.includes('occurrences'));
    assert.ok(tables.includes('snapshots'));
    assert.ok(tables.includes('signals'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /status returns 503 before initial snapshot; startup auto-run seam populates snapshot', async () => {
  const scheduled: Array<() => void> = [];
  const h = buildTestHarness({
    overrides: {
      autoRunOnStart: true,
      setTimer: (fn) => { scheduled.push(fn); return 1; },
      clearTimer: () => {},
    },
  });
  try {
    const cold = await h.api('http://doctor/status');
    assert.equal(cold.status, 503);
    assert.equal(cold.headers.get('content-type'), 'application/problem+json');

    await h.app.start?.();
    assert.equal(scheduled.length, 1);
    scheduled[0]!();
    await h.app.waitIdle();

    const warm = await h.api('http://doctor/status');
    assert.equal(warm.status, 200);
    const snap = (await warm.json()) as HealthSnapshot;
    assert.equal(snap.overallStatus, 'healthy');
    assert.equal(snap.checks.length, ALL_CHECK_IDS.length);
    assert.ok(snap.checks.some((c) => c.id === 'integrations.automations' && c.status === 'passing'));
    assert.ok(snap.checks.some((c) => c.id === 'integrations.remarkable' && c.status === 'skipped'));
    assert.ok(snap.checks.some((c) => c.id === 'runtime.docker' && c.status === 'skipped'));
  } finally {
    await h.app.stop();
  }
});

test('POST /runs enforces concurrency 409 and failed run never clobbers last good snapshot', async () => {
  let failNext = false;
  let releaseGate!: () => void;
  let holdNext = false;
  const h = buildTestHarness({
    overrides: {
      runAllChecksOverride: async () => {
        if (holdNext) await new Promise<void>((r) => { releaseGate = r; });
        if (failNext) throw new Error('simulated check failure');
        return [{
          id: 'config.master-key', name: 'Master encryption key', group: 'config', status: 'passing',
          title: 'Master encryption key is active', passingDetail: 'ok', checkedAt: new Date(h.now()).toISOString(), durationMs: 5, actions: [{ type: 'retest', label: 'Retest', checkId: 'config.master-key' }],
        }];
      },
    },
  });
  try {
    // First successful run
    const r1 = await h.api('http://doctor/runs', { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) });
    assert.equal(r1.status, 202);
    const run1 = (await r1.json()) as Run;
    assert.equal(r1.headers.get('location'), `/apps/doctor/runs/${run1.id}`);
    await h.app.waitIdle();
    const done1 = (await (await h.api(`http://doctor/runs/${run1.id}`)).json()) as Run;
    assert.equal(done1.status, 'completed');
    assert.ok(done1.snapshotId);

    // Concurrent run returns 409 with activeRunId
    holdNext = true;
    failNext = true;
    const r2 = await h.api('http://doctor/runs', { method: 'POST' });
    assert.equal(r2.status, 202);
    const run2 = (await r2.json()) as Run;
    const conflict = await h.api('http://doctor/runs', { method: 'POST' });
    assert.equal(conflict.status, 409);
    const conflictBody = (await conflict.json()) as { activeRunId?: string };
    assert.equal(conflictBody.activeRunId, run2.id);

    // Retest during full run returns 409
    const retestBusy = await h.api('http://doctor/checks/config.master-key/retest', { method: 'POST' });
    assert.equal(retestBusy.status, 409);

    releaseGate();
    await h.app.waitIdle();
    const failedRun = (await (await h.api(`http://doctor/runs/${run2.id}`)).json()) as Run;
    assert.equal(failedRun.status, 'failed');
    assert.match(failedRun.error ?? '', /simulated check failure/);

    // Last good snapshot is untouched
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap.snapshotId, done1.snapshotId);
    assert.equal(snap.overallStatus, 'healthy');
  } finally {
    await h.app.stop();
  }
});

test('POST /checks/:checkId/retest atomically recomputes overallStatus, counts, and auto-resolves paired signals', async () => {
  let githubBroken = true;
  const h = buildTestHarness({
    peerHandlers: {
      github: () => githubBroken ? new Response('unauthorized', { status: 401 }) : new Response(JSON.stringify({ pulls: [] }), { status: 200 }),
    },
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    // Record a structured webhook signal paired with integrations.github
    h.publish('', { type: 'webhook.5xx', data: { extension: 'github', httpStatus: 502 } });
    const before = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(before.overallStatus, 'unhealthy');
    assert.equal(before.counts.failing, 1);
    assert.equal(before.counts.activeSignals, 1);
    assert.equal(h.emitted.length, 1);

    // Fix GitHub and retest only integrations.github
    githubBroken = false;
    const retestRes = await h.api('http://doctor/checks/integrations.github/retest', { method: 'POST' });
    assert.equal(retestRes.status, 200);
    const retested = (await retestRes.json()) as RetestResult;
    assert.equal(retested.check.status, 'passing');
    assert.equal(retested.overallStatus, 'healthy');
    assert.equal(retested.counts.failing, 0);
    assert.equal(retested.counts.activeSignals, 0);

    // Unknown check returns 404
    const missing = await h.api('http://doctor/checks/does.not.exist/retest', { method: 'POST' });
    assert.equal(missing.status, 404);
  } finally {
    await h.app.stop();
  }
});

test('structured signals deduplicate, paginate by cursor, dismiss idempotently, revive on recurrence, and auto-expire after 7 quiet days', async () => {
  const h = buildTestHarness();
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    // Record 3 distinct signals and a duplicate of the first
    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    h.advanceMs(1000);
    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    h.advanceMs(1000);
    h.publish('', { type: 'container.spawn_failed', data: { detail: 'OOM killed' } });
    h.advanceMs(1000);
    h.publish('', {
      type: 'doctor.signal',
      data: { kind: 'runtime.session_restarts', title: 'Sessions restarted unexpectedly', severity: 'warning', source: 'runtime', fingerprint: 'restarts:1' },
    });

    const snap1 = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap1.counts.activeSignals, 3);
    assert.equal(snap1.counts.criticalSignals, 2);
    assert.equal(snap1.counts.warningSignals, 1);
    assert.equal(snap1.overallStatus, 'unhealthy');

    const providerSig = snap1.activeSignals.find((s) => s.kind === 'provider.http_401')!;
    assert.equal(providerSig.occurrenceCount, 2);

    // Cursor pagination with limit=2 (no total field)
    const p1 = (await (await h.api('http://doctor/signals?state=active&limit=2')).json()) as SignalList & { total?: unknown };
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    assert.equal(p1.total, undefined);
    const p2 = (await (await h.api(`http://doctor/signals?state=active&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`)).json()) as SignalList;
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);

    // Dismiss provider signal (and verify idempotency)
    const d1 = await h.api(`http://doctor/signals/${providerSig.id}/dismiss`, { method: 'POST', body: JSON.stringify({ note: 'rotated key' }) });
    assert.equal(d1.status, 200);
    const d1Body = (await d1.json()) as DismissSignalResult;
    assert.equal(d1Body.signal.state, 'dismissed');
    assert.equal(d1Body.counts.activeSignals, 2);

    const d2 = await h.api(`http://doctor/signals/${providerSig.id}/dismiss`, { method: 'POST' });
    assert.equal(d2.status, 200);
    assert.equal(((await d2.json()) as DismissSignalResult).signal.state, 'dismissed');

    // Recurrence revives dismissed signal as active
    h.advanceMs(1000);
    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    const revived = (await (await h.api(`http://doctor/signals/${providerSig.id}`)).json()) as Signal;
    assert.equal(revived.state, 'active');
    assert.equal(revived.occurrenceCount, 3);

    // Advance 8 days: transient warning signal without paired check auto-expires to resolved (cannot be dismissed -> 409)
    const transientSig = snap1.activeSignals.find((s) => s.kind === 'runtime.session_restarts')!;
    h.advanceMs(8 * 86_400_000);
    const afterExpire = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.ok(!afterExpire.activeSignals.some((s) => s.id === transientSig.id));
    const expiredObj = (await (await h.api(`http://doctor/signals/${transientSig.id}`)).json()) as Signal;
    assert.equal(expiredObj.state, 'resolved');

    const cannotDismiss = await h.api(`http://doctor/signals/${transientSig.id}/dismiss`, { method: 'POST' });
    assert.equal(cannotDismiss.status, 409);
  } finally {
    await h.app.stop();
  }
});

test('2-step storage cleanup previews exact targets, guards active sessions, rejects stale/expired previews, and refreshes disk check', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const oldMs = nowMs - 15 * 86_400_000;
  const activeHash = sessionDirHash('active:session-1');
  const staleHash = sessionDirHash('finished:session-2');
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-a/blob.bin': { size: 15_000_000_000, mtimeMs: oldMs },
    '/data/eval-sessions/run-b/blob.bin': { size: 8_000_000_000, mtimeMs: oldMs },
    [`/data/${activeHash}/workspace/big.bin`]: { size: 5_000_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/workspace/old.bin`]: { size: 4_000_000_000, mtimeMs: oldMs },
  });

  const h = buildTestHarness({
    runningSessions: ['active:session-1'],
    overrides: {
      dataDir: '/data',
      storageFs: memFs.fs,
      cleanupPreviewTtlMs: 60_000,
    },
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    const disk = snap.checks.find((c) => c.id === 'runtime.disk')!;
    assert.equal(disk.status, 'warning');
    assert.equal(disk.actions[0]?.type, 'cleanup');

    // Preview must never include active session workspace
    const previewRes = await h.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) });
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()) as CleanupPreview;
    assert.equal(preview.targets.length, 3);
    assert.ok(!preview.targets.some((t) => t.path.includes(activeHash)));

    // Empty or duplicate targetIds -> 422
    const badEmpty = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [] }) });
    assert.equal(badEmpty.status, 422);
    const badDup = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [preview.targets[0]!.id, preview.targets[0]!.id] }) });
    assert.equal(badDup.status, 422);

    // Unknown targetId -> 409
    const badTarget = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: ['tgt_nope'] }) });
    assert.equal(badTarget.status, 409);

    // Confirm ONLY the two eval-sessions targets (leaving stale session workdir untouched)
    const toDelete = preview.targets.filter((t) => t.kind === 'eval-sessions').map((t) => t.id);
    const confirmRes = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: toDelete }) });
    assert.equal(confirmRes.status, 200);
    const result = (await confirmRes.json()) as CleanupResult;
    assert.equal(result.deleted.length, 2);
    assert.equal(result.totalBytesReclaimed, 23_000_000_000);
    assert.equal(result.check.status, 'passing');
    assert.equal(result.overallStatus, 'healthy');
    assert.equal(memFs.exists(`/data/${activeHash}/workspace/big.bin`), true);
    assert.equal(memFs.exists(`/data/${staleHash}/workspace/old.bin`), true);

    // Reusing consumed preview -> 409
    const reuse = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: toDelete }) });
    assert.equal(reuse.status, 409);

    // Expired preview -> 409
    const p2 = (await (await h.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    h.advanceMs(120_000);
    const exp = await h.api(`http://doctor/cleanups/${p2.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [p2.targets[0]!.id] }) });
    assert.equal(exp.status, 409);
  } finally {
    await h.app.stop();
  }
});

test('POST /checkups starts async checkup, attaches structured Diagnosis to snapshot, and enforces 409/422', async () => {
  const h = buildTestHarness({
    peerHandlers: {
      github: () => new Response('unauthorized', { status: 401 }),
    },
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    // Unknown check id in scope -> 422
    const badScope = await h.api('http://doctor/checkups', { method: 'POST', body: JSON.stringify({ scope: { checkIds: ['bad.check'] } }) });
    assert.equal(badScope.status, 422);

    // Start checkup (submits session to distributor)
    const startRes = await h.api('http://doctor/checkups', { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) });
    assert.equal(startRes.status, 202);
    const checkup = (await startRes.json()) as Checkup;
    assert.equal(startRes.headers.get('location'), `/apps/doctor/checkups/${checkup.id}`);
    assert.ok(checkup.sessionKey?.startsWith('doctor:checkup-'));
    await h.app.waitIdle();
    assert.equal(h.submittedSessions.length, 1);

    // Concurrent checkup -> 409 with activeCheckupId
    const dup = await h.api('http://doctor/checkups', { method: 'POST' });
    assert.equal(dup.status, 409);
    assert.equal(((await dup.json()) as { activeCheckupId?: string }).activeCheckupId, checkup.id);

    // Agent records diagnosis via MCP tool, then session run ends
    const mcpCall = await h.api('http://doctor/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'doctor_record_diagnosis',
          arguments: {
            checkup_id: checkup.id,
            subject_type: 'check',
            subject_id: 'integrations.github',
            outcome: 'still_failing',
            summary: 'The saved webhook secret no longer matches GitHub.',
            recommendation: 'Update the webhook secret in GitHub settings and retest.',
          },
        },
      }),
    });
    assert.equal(mcpCall.status, 200);

    h.publish(checkup.sessionKey!, { type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } });

    const done = (await (await h.api(`http://doctor/checkups/${checkup.id}`)).json()) as Checkup;
    assert.equal(done.status, 'completed');
    assert.equal(done.results?.length, 1);
    assert.equal(done.results?.[0]?.diagnosis.outcome, 'still_failing');

    // Diagnosis is attached to the check in GET /status
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    const gh = snap.checks.find((c) => c.id === 'integrations.github')!;
    assert.equal(gh.diagnosis?.outcome, 'still_failing');
    assert.equal(gh.diagnosis?.checkupId, checkup.id);
  } finally {
    await h.app.stop();
  }
});

test('docker, egress, config secret references, settings validation, triggerActions, and doctor.report artifact work cleanly', async () => {
  const h = buildTestHarness({
    config: makeConfigSnapshot({
      secrets: [{
        scope: 'ext:github',
        key: 'webhookSecret',
        label: 'Webhook secret',
        usedBy: 'github',
        ref: { source: 'env', key: 'QUACK_GH_WEBHOOK_SECRET', resolved: false, updatedAt: '2026-12-24T00:00:00Z' },
      }],
    }),
    env: {
      QUACK_SESSION_DRIVER: 'docker',
      QUACK_DOCKER_HOST: 'tcp://gate:2375',
      QUACK_SESSION_EGRESS_PROXY: 'http://egress:3128',
    },
    overrides: {
      dockerPing: async () => ({ ok: true, latencyMs: 12, detail: 'HTTP 200' }),
      egressProbe: async () => ({ ok: false, latencyMs: 45, detail: 'ECONNREFUSED' }),
    },
  });
  try {
    const act = await h.app.invokeAction!('run_checks', {}, { trust: 'private' });
    assert.equal(act.ok, true);
    await h.app.waitIdle();

    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap.checks.find((c) => c.id === 'config.secret-references')?.status, 'failing');
    assert.equal(snap.checks.find((c) => c.id === 'runtime.docker')?.status, 'passing');
    assert.equal(snap.checks.find((c) => c.id === 'runtime.egress')?.status, 'failing');

    assert.deepEqual(doctorSettingsProblems({ diskWarnGb: 20, diskFailGb: 60, staleWorkdirDays: 7, signalExpireDays: 7 }), []);
    assert.ok(doctorSettingsProblems({ diskWarnGb: 0 }).length > 0);

    const validReport = JSON.stringify({
      generatedAt: '2026-12-24T12:00:00Z',
      overallStatus: 'unhealthy',
      summary: 'Two configuration issues require attention.',
      counts: snap.counts,
      results: [{
        subjectType: 'check',
        subjectId: 'runtime.egress',
        name: 'Egress proxy',
        outcome: 'still_failing',
        summary: 'Proxy connection was refused.',
        recommendation: 'Restart the egress proxy container.',
      }],
    });
    assert.deepEqual(doctorReportKind.validate?.(validReport), []);
    assert.equal(doctorReportKind.outcome?.(validReport), 'unhealthy');
    assert.match(doctorReportKind.summarize?.(validReport) ?? '', /Unhealthy:/);
    assert.equal(manifest.name, 'doctor');
  } finally {
    await h.app.stop();
  }
});
