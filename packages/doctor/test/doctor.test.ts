import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { nodeStorageFs, scanStorage, sessionDirHash, type DirEntry, type StorageFs } from '../src/storage.ts';
import type { Checkup, CleanupJob, CleanupPreview, DismissSignalResult, HealthSnapshot, RetestResult, Run, Signal, SignalList } from '../src/types.ts';

type VirtualDir = { kind: 'dir'; mtimeMs: number; children: Map<string, VirtualNode> };
type VirtualNode = VirtualDir | { kind: 'file'; mtimeMs: number; size: number };

function createMemoryFs(initial: Record<string, { size: number; mtimeMs: number }>): {
  fs: StorageFs;
  exists: (path: string) => boolean;
  mutateMtime: (path: string, mtimeMs: number) => void;
} {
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
    mutateMtime: (path, mtimeMs) => {
      const node = resolveNode(path);
      if (node) node.mtimeMs = mtimeMs;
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
      { name: 'github', description: 'GitHub', loaded: true, schema: [], values: {}, secrets: { webhookSecret: { source: 'env', key: 'QUACK_GH_WEBHOOK_SECRET', resolved: true, updatedAt: '2026-12-24T00:00:00Z' } }, missingRequired: [] },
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
  config?: ConfigSnapshot | (() => ConfigSnapshot);
  graph?: ExtensionGraphView | (() => ExtensionGraphView);
  runningSessions?: string[];
  peerHandlers?: Record<string, (url: string) => Response>;
  probeHandler?: (url: string, advanceMs: (delta: number) => void) => Response;
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  overrides?: DoctorAppOverrides;
} = {}) {
  let currentMs = Date.parse('2026-12-24T12:00:00Z');
  const advanceMs = (delta: number) => { currentMs += delta; };
  const listeners = new Set<(session: string, event: LoopEvent) => void>();
  const emitted: DomainEvent[] = [];
  const submittedSessions: Array<{ url: string; body: Record<string, unknown> }> = [];
  const readConfig = () => (typeof opts.config === 'function' ? opts.config() : opts.config ?? makeConfigSnapshot());
  const readGraph = () => (typeof opts.graph === 'function' ? opts.graph() : opts.graph ?? makeExtGraph());

  const distFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/config')) return new Response(JSON.stringify(readConfig()), { status: 200 });
    if (url.endsWith('/extensions')) return new Response(JSON.stringify(readGraph()), { status: 200 });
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

  // Real peer response contracts matching packages/{google,memory,remarkable,sleeper,automations}/src.
  const peerFetch = (name: string): typeof fetch => async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const custom = opts.peerHandlers?.[name];
    if (custom) return custom(url);
    if (name === 'google') {
      return new Response(JSON.stringify({
        configured: true,
        missingEnv: [],
        redirectUri: 'https://quack.example/apps/google/auth/callback',
        accounts: [{ email: 'me@example.com', label: 'Personal', scopes: ['gmail.readonly'], connectedAt: 1000, lastError: null, isDefault: true }],
      }), { status: 200 });
    }
    if (name === 'memory') {
      return new Response(JSON.stringify({
        totalSessions: 12, totalChunks: 420, sessionChunks: 300, artifactChunks: 120,
        toolResultChunks: 0, artifactsByKind: {}, excludedSessions: 0, dbBytes: 1024,
      }), { status: 200 });
    }
    if (name === 'remarkable') {
      return new Response(JSON.stringify({
        tree: [
          { id: 'f1', name: 'Work', folder: true, children: [{ id: 'd1', name: 'Notes', folder: false }, { id: 'd2', name: 'Plans', folder: false }] },
          { id: 'd3', name: 'Daily', folder: false },
        ],
      }), { status: 200 });
    }
    if (name === 'sleeper') return new Response(JSON.stringify({ league: '123456789' }), { status: 200 });
    if (name === 'automations') return new Response(JSON.stringify({ automations: [{ id: 'a1' }] }), { status: 200 });
    return new Response('{"error":"no such app"}', { status: 404 });
  };

  const probeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (opts.probeHandler) return opts.probeHandler(url, advanceMs);
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };

  const ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'peerFetch' | 'deployment' | 'env' | 'subscribe' | 'emit'> = {
    settings: {},
    dbPath: opts.dbPath ?? ':memory:',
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
    advanceMs,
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

test('GET /status returns 503 before initial snapshot; startup auto-run seam populates snapshot with real peer shapes', async () => {
  const scheduled: Array<() => void> = [];
  const fullGraph = makeExtGraph({
    nodes: [
      ...makeExtGraph().nodes,
      { name: 'remarkable', state: 'loaded', source: 'builtin', hasApp: true, hasSession: true, hasWorkflows: true, deployment: false, emits: [], listen: [], actions: [], requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [] },
      { name: 'sleeper', state: 'loaded', source: 'builtin', hasApp: true, hasSession: true, hasWorkflows: true, deployment: false, emits: [], listen: [], actions: [], requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [] },
    ],
  });
  const h = buildTestHarness({
    graph: fullGraph,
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
    assert.match(snap.checks.find((c) => c.id === 'integrations.memory')?.passingDetail ?? '', /12 sessions · 420 chunks/);
    assert.match(snap.checks.find((c) => c.id === 'integrations.remarkable')?.passingDetail ?? '', /3 notebooks/);
    assert.match(snap.checks.find((c) => c.id === 'integrations.sleeper')?.passingDetail ?? '', /League 123456789/);
    assert.equal(snap.checks.find((c) => c.id === 'integrations.github')?.status, 'passing');
    assert.equal(snap.checks.find((c) => c.id === 'integrations.automations')?.status, 'passing');
    assert.equal(snap.checks.find((c) => c.id === 'runtime.docker')?.status, 'skipped');
  } finally {
    await h.app.stop();
  }
});

test('POST /runs enforces concurrency 409 (HTTP and MCP) and failed run never clobbers last good snapshot', async () => {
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
    const r1 = await h.api('http://doctor/runs', { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) });
    assert.equal(r1.status, 202);
    const run1 = (await r1.json()) as Run;
    assert.equal(r1.headers.get('location'), `/apps/doctor/runs/${run1.id}`);
    await h.app.waitIdle();
    const done1 = (await (await h.api(`http://doctor/runs/${run1.id}`)).json()) as Run;
    assert.equal(done1.status, 'completed');
    assert.ok(done1.snapshotId);

    holdNext = true;
    failNext = true;
    const r2 = await h.api('http://doctor/runs', { method: 'POST' });
    assert.equal(r2.status, 202);
    const run2 = (await r2.json()) as Run;
    const conflict = await h.api('http://doctor/runs', { method: 'POST' });
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as { activeRunId?: string }).activeRunId, run2.id);

    // MCP doctor_run_checks also enforces concurrency while a run is in flight
    const mcpBusy = await h.api('http://doctor/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'doctor_run_checks', arguments: {} } }),
    });
    const mcpBody = (await mcpBusy.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(mcpBody.result?.isError, true);
    assert.match(mcpBody.result?.content?.[0]?.text ?? '', /already in progress/);

    // Retest during full run returns 409
    assert.equal((await h.api('http://doctor/checks/config.master-key/retest', { method: 'POST' })).status, 409);

    releaseGate();
    await h.app.waitIdle();
    const failedRun = (await (await h.api(`http://doctor/runs/${run2.id}`)).json()) as Run;
    assert.equal(failedRun.status, 'failed');
    assert.match(failedRun.error ?? '', /simulated check failure/);

    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap.snapshotId, done1.snapshotId);
    assert.equal(snap.overallStatus, 'healthy');
  } finally {
    await h.app.stop();
  }
});

test('POST /checks/:checkId/retest detects real Google lastError, clears on fix, and auto-resolves paired signals', async () => {
  let googleLastError: string | null = '401 invalid_grant token expired';
  const h = buildTestHarness({
    peerHandlers: {
      google: () => new Response(JSON.stringify({
        configured: true,
        missingEnv: [],
        redirectUri: 'https://quack.example/apps/google/auth/callback',
        accounts: [{ email: 'me@example.com', label: 'Personal', scopes: [], connectedAt: 1000, lastError: googleLastError, isDefault: true }],
      }), { status: 200 }),
    },
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    h.publish('', { type: 'webhook.5xx', data: { extension: 'google', httpStatus: 502 } });
    const before = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(before.overallStatus, 'unhealthy');
    assert.equal(before.checks.find((c) => c.id === 'integrations.google')?.status, 'failing');
    assert.equal(before.counts.activeSignals, 1);

    googleLastError = null;
    const retestRes = await h.api('http://doctor/checks/integrations.google/retest', { method: 'POST' });
    assert.equal(retestRes.status, 200);
    const retested = (await retestRes.json()) as RetestResult;
    assert.equal(retested.check.status, 'passing');
    assert.equal(retested.overallStatus, 'healthy');
    assert.equal(retested.counts.activeSignals, 0);

    assert.equal((await h.api('http://doctor/checks/does.not.exist/retest', { method: 'POST' })).status, 404);
  } finally {
    await h.app.stop();
  }
});

test('structured signals deduplicate, sanitize actions, reject invalid cursors with 422, dismiss/revive, and expire after 7 quiet days', async () => {
  const h = buildTestHarness();
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    h.advanceMs(1000);
    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    h.advanceMs(1000);
    h.publish('', { type: 'container.spawn_failed', data: { detail: 'OOM killed' } });
    h.advanceMs(1000);
    // Event with unsafe javascript: settingsPath must be sanitized away.
    h.publish('', {
      type: 'doctor.signal',
      data: {
        kind: 'runtime.session_restarts',
        title: 'Sessions restarted unexpectedly',
        severity: 'warning',
        source: 'runtime',
        fingerprint: 'restarts:1',
        actions: [{ type: 'open_settings', label: 'Bad', settingsPath: 'javascript:alert(1)' }],
      },
    });

    const snap1 = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap1.counts.activeSignals, 3);
    const transientSig = snap1.activeSignals.find((s) => s.kind === 'runtime.session_restarts')!;
    assert.ok(!transientSig.actions.some((a) => a.settingsPath?.startsWith('javascript:')));

    // Malformed cursor returns 422 (not 500)
    const badCursor = await h.api('http://doctor/signals?cursor=not-a-valid-token');
    assert.equal(badCursor.status, 422);

    // Cursor pagination with limit=2 (no total field)
    const p1 = (await (await h.api('http://doctor/signals?state=active&limit=2')).json()) as SignalList & { total?: unknown };
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    assert.equal(p1.total, undefined);
    const p2 = (await (await h.api(`http://doctor/signals?state=active&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`)).json()) as SignalList;
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);

    // Dismiss & idempotency & revival
    const providerSig = snap1.activeSignals.find((s) => s.kind === 'provider.http_401')!;
    assert.equal(providerSig.occurrenceCount, 2);
    const d1 = (await (await h.api(`http://doctor/signals/${providerSig.id}/dismiss`, { method: 'POST', body: JSON.stringify({ note: 'rotated key' }) })).json()) as DismissSignalResult;
    assert.equal(d1.signal.state, 'dismissed');
    assert.equal((await h.api(`http://doctor/signals/${providerSig.id}/dismiss`, { method: 'POST' })).status, 200);

    h.advanceMs(1000);
    h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
    const revived = (await (await h.api(`http://doctor/signals/${providerSig.id}`)).json()) as Signal;
    assert.equal(revived.state, 'active');
    assert.equal(revived.occurrenceCount, 3);

    // Advance 8 days: transient signal auto-expires to resolved (409 on dismiss)
    h.advanceMs(8 * 86_400_000);
    const afterExpire = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.ok(!afterExpire.activeSignals.some((s) => s.id === transientSig.id));
    assert.equal((await h.api(`http://doctor/signals/${transientSig.id}/dismiss`, { method: 'POST' })).status, 409);
  } finally {
    await h.app.stop();
  }
});

test('2-step storage cleanup guards active sessions, counts active eval bytes in total, rejects mtime-mutated/expired previews, and refreshes disk check', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const oldMs = nowMs - 15 * 86_400_000;
  const activeHash = sessionDirHash('active:session-1');
  const activeEvalHash = sessionDirHash('eval:active-run');
  const staleHash = sessionDirHash('finished:session-2');
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-a/blob.bin': { size: 15_000_000_000, mtimeMs: oldMs },
    '/data/eval-sessions/run-b/blob.bin': { size: 8_000_000_000, mtimeMs: oldMs },
    [`/data/eval-sessions/${activeEvalHash}/blob.bin`]: { size: 2_000_000_000, mtimeMs: oldMs },
    [`/data/${activeHash}/workspace/big.bin`]: { size: 5_000_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/workspace/old.bin`]: { size: 4_000_000_000, mtimeMs: oldMs },
  });

  const h = buildTestHarness({
    runningSessions: ['active:session-1', 'eval:active-run'],
    overrides: { dataDir: '/data', storageFs: memFs.fs, cleanupPreviewTtlMs: 60_000 },
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    const disk = snap.checks.find((c) => c.id === 'runtime.disk')!;
    assert.equal(disk.status, 'warning');
    // Total /data includes active eval-session (15+8+2+5+4 = 34.0 GB)
    assert.equal(disk.evidence?.find((e) => e.label === 'Total /data')?.value, '34.0 GB');

    const preview = (await (await h.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) })).json()) as CleanupPreview;
    assert.equal(preview.targets.length, 3);
    assert.ok(!preview.targets.some((t) => t.path.includes(activeHash) || t.path.includes(activeEvalHash)));

    assert.equal((await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [] }) })).status, 422);
    assert.equal((await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: ['tgt_nope'] }) })).status, 409);

    const toDelete = preview.targets.filter((t) => t.kind === 'eval-sessions').map((t) => t.id);
    const confirmRes = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: toDelete }) });
    assert.equal(confirmRes.status, 202);
    const startedJob = (await confirmRes.json()) as CleanupJob;
    assert.equal(confirmRes.headers.get('location'), `/apps/doctor/cleanups/jobs/${startedJob.id}`);
    await h.app.waitIdle();
    const jobRes = await h.api(`http://doctor/cleanups/jobs/${startedJob.id}`);
    assert.equal(jobRes.status, 200);
    const result = (await jobRes.json()) as CleanupJob;
    assert.equal(result.status, 'completed');
    assert.equal(result.deleted.length, 2);
    assert.equal(result.reclaimedBytes, 23_000_000_000);
    assert.equal(result.check?.status, 'passing');
    assert.equal(memFs.exists(`/data/${activeHash}/workspace/big.bin`), true);
    assert.equal(memFs.exists(`/data/eval-sessions/${activeEvalHash}/blob.bin`), true);

    // mtime mutation with same byte size triggers 409 stale preview
    const pMtime = (await (await h.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    memFs.mutateMtime(`/data/${staleHash}/workspace/old.bin`, oldMs + 5000);
    const staleMtime = await h.api(`http://doctor/cleanups/${pMtime.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [pMtime.targets[0]!.id] }) });
    assert.equal(staleMtime.status, 409);

    // Expired preview -> 409
    const pExp = (await (await h.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    h.advanceMs(120_000);
    assert.equal((await h.api(`http://doctor/cleanups/${pExp.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [pExp.targets[0]!.id] }) })).status, 409);
  } finally {
    await h.app.stop();
  }
});

test('POST /checkups attaches structured Diagnosis to snapshot and enforces 409/422', async () => {
  const h = buildTestHarness({
    config: makeConfigSnapshot({
      extensions: [
        { name: 'github', description: 'GitHub', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: ['webhookSecret'] },
        { name: 'google', description: 'Google', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
        { name: 'memory', description: 'Memory', loaded: true, schema: [], values: { embedProvider: 'local' }, secrets: {}, missingRequired: [] },
        { name: 'automations', description: 'Automations', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
      ],
    }),
  });
  try {
    await h.api('http://doctor/runs', { method: 'POST' });
    await h.app.waitIdle();

    assert.equal((await h.api('http://doctor/checkups', { method: 'POST', body: JSON.stringify({ scope: { checkIds: ['bad.check'] } }) })).status, 422);

    const startRes = await h.api('http://doctor/checkups', { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) });
    assert.equal(startRes.status, 202);
    const checkup = (await startRes.json()) as Checkup;
    assert.equal(startRes.headers.get('location'), `/apps/doctor/checkups/${checkup.id}`);
    await h.app.waitIdle();
    assert.equal(h.submittedSessions.length, 1);

    const dup = await h.api('http://doctor/checkups', { method: 'POST' });
    assert.equal(dup.status, 409);
    assert.equal(((await dup.json()) as { activeCheckupId?: string }).activeCheckupId, checkup.id);

    await h.api('http://doctor/mcp', {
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
            summary: 'The saved webhook secret is missing.',
            recommendation: 'Set webhookSecret in GitHub settings and retest.',
          },
        },
      }),
    });

    h.publish(checkup.sessionKey!, { type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } });

    const done = (await (await h.api(`http://doctor/checkups/${checkup.id}`)).json()) as Checkup;
    assert.equal(done.status, 'completed');
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    const gh = snap.checks.find((c) => c.id === 'integrations.github')!;
    assert.equal(gh.diagnosis?.outcome, 'still_failing');
    assert.equal(gh.diagnosis?.checkupId, checkup.id);
  } finally {
    await h.app.stop();
  }
});

test('slow provider triggers warning, throwing check is isolated, and docker/egress/report/settings checks work', async () => {
  const h = buildTestHarness({
    probeHandler: (url, advanceMs) => {
      if (url.includes('llm.local')) advanceMs(6_000);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    },
    env: {
      QUACK_SESSION_DRIVER: 'docker',
      QUACK_DOCKER_HOST: 'tcp://gate:2375',
      QUACK_SESSION_EGRESS_PROXY: 'http://egress:3128',
    },
    overrides: {
      dockerPing: async () => { throw new Error('unexpected docker crash'); },
      egressProbe: async () => ({ ok: false, latencyMs: 45, detail: 'ECONNREFUSED' }),
    },
  });
  try {
    const act = await h.app.invokeAction!('run_checks', {}, { trust: 'private' });
    assert.equal(act.ok, true);
    await h.app.waitIdle();

    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(snap.checks.length, ALL_CHECK_IDS.length);
    assert.equal(snap.checks.find((c) => c.id === 'models.providers')?.status, 'warning');
    assert.equal(snap.checks.find((c) => c.id === 'runtime.docker')?.status, 'failing');
    assert.equal(snap.checks.find((c) => c.id === 'runtime.egress')?.status, 'failing');

    assert.deepEqual(doctorSettingsProblems({ diskWarnGb: 20, diskFailGb: 60, staleWorkdirDays: 7, signalExpireDays: 7 }), []);
    assert.ok(doctorSettingsProblems({ diskWarnGb: 0 }).length > 0);

    const validReport = JSON.stringify({
      generatedAt: '2026-12-24T12:00:00Z',
      overallStatus: 'unhealthy',
      summary: 'Two runtime issues require attention.',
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

test('scanStorage batches measureDirs, avoids recursing into node_modules, and measures stale sessions once', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const oldMs = nowMs - 15 * 86_400_000;
  const activeHash = sessionDirHash('active:session-fast');
  const staleHash = sessionDirHash('stale:session-fast');
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-1/metadata.json': { size: 100, mtimeMs: oldMs },
    '/data/eval-sessions/run-1/node_modules/pkg/index.js': { size: 5_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/metadata.json`]: { size: 500, mtimeMs: oldMs },
    [`/data/${staleHash}/workspace/node_modules/big/a.js`]: { size: 9_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/repo/src/main.ts`]: { size: 3_000_000, mtimeMs: oldMs },
    [`/data/${activeHash}/workspace/node_modules/dep/x.js`]: { size: 7_000_000, mtimeMs: oldMs },
    '/data/tmp/old.log': { size: 2_000_000, mtimeMs: oldMs },
    '/data/doctor.db': { size: 1_000_000, mtimeMs: nowMs },
  });

  const readdirCalls: string[] = [];
  const measureDirsCalls: string[][] = [];
  const knownSizes = new Map<string, number>([
    ['/data/eval-sessions/run-1', 5_000_100],
    [`/data/${staleHash}/workspace`, 9_000_000],
    [`/data/${staleHash}/repo`, 3_000_000],
    [`/data/${activeHash}`, 7_000_000],
    ['/data/tmp', 2_000_000],
  ]);

  const fastFs: StorageFs = {
    readdir: async (p) => { readdirCalls.push(p); return memFs.fs.readdir(p); },
    stat: (p) => memFs.fs.stat(p),
    rm: (p) => memFs.fs.rm(p),
    measureDirs: async (paths) => {
      measureDirsCalls.push([...paths]);
      const out = new Map<string, number>();
      for (const p of paths) {
        const size = knownSizes.get(p);
        if (size !== undefined) out.set(p, size);
      }
      return out;
    },
  };

  const res = await scanStorage({ dataDir: '/data', fs: fastFs, activeSessionKeys: ['active:session-fast'], staleDays: 7, nowMs });
  assert.equal(measureDirsCalls.length, 1);
  assert.ok(!readdirCalls.some((p) => p.includes('node_modules')));
  assert.ok(!measureDirsCalls[0]!.includes(`/data/${staleHash}`));
  assert.equal(res.evalSessionsBytes, 5_000_100);
  assert.equal(res.staleWorkdirBytes, 12_000_000);
  assert.equal(res.otherReclaimableBytes, 2_000_000);
  assert.equal(res.totalBytes, 27_000_600);

  // Fallback to measureTree when measureDirs throws.
  const failingFs: StorageFs = { ...memFs.fs, measureDirs: async () => { throw new Error('du unavailable'); } };
  const fallback = await scanStorage({ dataDir: '/data', fs: failingFs, activeSessionKeys: ['active:session-fast'], staleDays: 7, nowMs });
  assert.equal(fallback.totalBytes, 27_000_600);
  assert.equal(fallback.staleWorkdirBytes, 12_000_000);

  // Real nodeStorageFs.measureDirs via native du -sb.
  const tmpDir = mkdtempSync(join(tmpdir(), 'quack-doctor-du-'));
  try {
    const subA = join(tmpDir, 'a');
    mkdirSync(subA, { recursive: true });
    writeFileSync(join(subA, 'payload.bin'), Buffer.alloc(4096, 1));
    const measured = await nodeStorageFs.measureDirs!([subA]);
    assert.ok((measured.get(subA) ?? 0) >= 4096);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runTimedCheck times out hung checks cleanly with a warning without wedging POST /runs', async () => {
  const timers: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = [];
  let nextTimerId = 1;
  const h = buildTestHarness({
    env: { QUACK_SESSION_DRIVER: 'docker', QUACK_DOCKER_HOST: 'tcp://gate:2375' },
    overrides: {
      dockerPing: () => new Promise(() => {}),
      setTimer: (fn, ms) => {
        const entry = { id: nextTimerId++, ms, fn, cleared: false };
        timers.push(entry);
        return entry.id;
      },
      clearTimer: (handle) => {
        const entry = timers.find((t) => t.id === handle);
        if (entry) entry.cleared = true;
      },
    },
  });
  try {
    const started = await h.api('http://doctor/runs', { method: 'POST' });
    assert.equal(started.status, 202);
    const run = (await started.json()) as Run;
    await new Promise((r) => setImmediate(r));
    assert.ok(timers.some((t) => t.ms === 65_000));
    const pending = timers.filter((t) => !t.cleared);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.ms, 30_000);

    pending[0]!.fn();
    await h.app.waitIdle();

    const finished = (await (await h.api(`http://doctor/runs/${run.id}`)).json()) as Run;
    assert.equal(finished.status, 'completed');
    const snap = (await (await h.api('http://doctor/status')).json()) as HealthSnapshot;
    const docker = snap.checks.find((c) => c.id === 'runtime.docker')!;
    assert.equal(docker.status, 'warning');
    assert.match(docker.title, /timed out/i);
  } finally {
    await h.app.stop();
  }
});

test('createDoctorApp recovers orphaned running rows in doctor.db on boot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-doctor-recover-'));
  const dbPath = join(dir, 'doctor.db');
  try {
    const seed = openDoctorDb(dbPath);
    seed.saveRun({ id: 'run_orphan', status: 'running', trigger: 'scheduled', startedAt: '2026-12-24T11:00:00.000Z' });
    seed.saveRun({ id: 'run_done', status: 'completed', trigger: 'manual', startedAt: '2026-12-24T10:00:00.000Z', completedAt: '2026-12-24T10:00:05.000Z', snapshotId: 'snap_1' });
    seed.close();

    const bootMs = Date.parse('2026-12-24T12:00:00Z');
    const app = createDoctorApp(
      {
        settings: {},
        dbPath,
        distributorUrl: 'http://dist.local',
        fetch: async () => new Response('{}', { status: 404 }),
        peerFetch: () => async () => new Response('{}', { status: 404 }),
        deployment: { providers: {}, extensions: { doctor: {} } },
        env: {},
        subscribe: () => () => {},
      },
      { now: () => bootMs, autoRunOnStart: false },
    );
    const api = inProcessFetch((req, res) => app.handle(req, res));
    try {
      const recovered = (await (await api('http://doctor/runs/run_orphan')).json()) as Run;
      assert.equal(recovered.status, 'failed');
      assert.equal(recovered.completedAt, '2026-12-24T12:00:00.000Z');
      assert.match(recovered.error ?? '', /restart/i);

      const intact = (await (await api('http://doctor/runs/run_done')).json()) as Run;
      assert.equal(intact.status, 'completed');
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime.docker probes allowlisted /containers/json with quack.session label filter instead of /_ping', async () => {
  const seenUrls: string[] = [];
  const gate = createServer((req, res) => {
    seenUrls.push(req.url ?? '');
    const url = new URL(req.url ?? '/', 'http://gate');
    const filters = url.searchParams.get('filters');
    let parsed: { label?: unknown[] } | undefined;
    try { parsed = filters ? JSON.parse(filters) as { label?: unknown[] } : undefined; } catch { /* denied below */ }
    if (url.pathname === '/containers/json' && url.searchParams.get('all') === '0' && parsed?.label?.includes('quack.session')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ Id: 'c1' }, { Id: 'c2' }]));
      return;
    }
    res.writeHead(403, { 'content-type': 'text/plain' }).end('denied');
  });
  await new Promise<void>((r) => gate.listen(0, '127.0.0.1', r));
  const { port } = gate.address() as AddressInfo;
  const h = buildTestHarness({
    env: { QUACK_SESSION_DRIVER: 'docker', QUACK_DOCKER_HOST: `tcp://127.0.0.1:${port}` },
  });
  try {
    const res = await h.api('http://doctor/checks/runtime.docker/retest', { method: 'POST' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as RetestResult;
    assert.equal(body.check.status, 'passing');
    assert.match(body.check.passingDetail ?? '', /2 running containers/);
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0]!.startsWith('/containers/json?'));
  } finally {
    await h.app.stop();
    await new Promise<void>((r) => gate.close(() => r()));
  }
});

test('POST /cleanups/preview scans only reclaimable targets, coalesces concurrent scans, and returns 504 on scan timeout without JS tree-walk fallback', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const oldMs = nowMs - 15 * 86_400_000;
  const activeHash = sessionDirHash('active:session-preview');
  const staleHash = sessionDirHash('stale:session-preview');
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-1/blob.bin': { size: 5_000_000, mtimeMs: oldMs },
    '/data/eval-blobs/cache.bin': { size: 50_000_000, mtimeMs: oldMs },
    [`/data/${activeHash}/workspace/live.bin`]: { size: 12_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/agent-def/def.json`]: { size: 1_000, mtimeMs: oldMs },
    [`/data/${staleHash}/workspace/old.bin`]: { size: 4_000_000, mtimeMs: oldMs },
  });

  const measuredBatches: string[][] = [];
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const slowFs: StorageFs = {
    readdir: (p) => memFs.fs.readdir(p),
    stat: (p) => memFs.fs.stat(p),
    rm: (p) => memFs.fs.rm(p),
    measureDirs: async (paths) => {
      measuredBatches.push([...paths]);
      await gate;
      return new Map(paths.map((p) => [p, p.includes('run-1') ? 5_000_000 : 4_000_000]));
    },
  };

  const h = buildTestHarness({
    runningSessions: ['active:session-preview'],
    overrides: { dataDir: '/data', storageFs: slowFs },
  });
  try {
    const p1 = h.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) });
    const p2 = h.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) });
    await new Promise((r) => setImmediate(r));
    releaseGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    // Concurrent previews must coalesce into one scan.
    assert.equal(measuredBatches.length, 1);
    const scanned = measuredBatches[0]!;
    assert.ok(scanned.includes('/data/eval-sessions/run-1'));
    assert.ok(scanned.includes(`/data/${staleHash}/workspace`));
    // Non-reclaimable dirs must not be scanned during preview.
    assert.ok(!scanned.some((p) => p.includes('eval-blobs') || p.includes(activeHash) || p.includes('agent-def')));
  } finally {
    await h.app.stop();
  }

  // Timeout error from measureDirs must NOT fall back to recursive JS readdir/stat.
  const walkedDeep: string[] = [];
  const timeoutErr = Object.assign(new Error('storage scan timed out'), { code: 'ETIMEDOUT', killed: true });
  const timeoutFs: StorageFs = {
    readdir: async (p) => {
      if (p.includes('deep-dir')) walkedDeep.push(p);
      return memFs.fs.readdir(p);
    },
    stat: (p) => memFs.fs.stat(p),
    rm: (p) => memFs.fs.rm(p),
    measureDirs: async () => { throw timeoutErr; },
  };
  const hTimeout = buildTestHarness({ overrides: { dataDir: '/data', storageFs: timeoutFs } });
  try {
    const res = await hTimeout.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) });
    assert.equal(res.status, 504);
    assert.equal(walkedDeep.length, 0);
  } finally {
    await hTimeout.app.stop();
  }
});

test('POST /cleanups/:id/confirm tolerates sub-millisecond mtimeMs precision from Linux lstat', async () => {
  const nowMs = Date.parse('2026-12-26T23:00:00Z');
  const fractionalMtimeMs = nowMs - 4 * 86_400_000 + 0.8704;
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-frac/blob.bin': { size: 6_000_000, mtimeMs: fractionalMtimeMs },
  });
  const h = buildTestHarness({ overrides: { dataDir: '/data', storageFs: memFs.fs } });
  try {
    const prevRes = await h.api('http://doctor/cleanups/preview', { method: 'POST', body: JSON.stringify({ checkId: 'runtime.disk' }) });
    assert.equal(prevRes.status, 200);
    const preview = (await prevRes.json()) as CleanupPreview;
    assert.equal(preview.targets.length, 1);

    const confRes = await h.api(`http://doctor/cleanups/${preview.id}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ targetIds: [preview.targets[0]!.id] }),
    });
    assert.equal(confRes.status, 202);
    const job = (await confRes.json()) as CleanupJob;
    await h.app.waitIdle();
    const done = (await (await h.api(`http://doctor/cleanups/jobs/${job.id}`)).json()) as CleanupJob;
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.deleted.map((d) => d.path), ['eval-sessions/run-frac']);
    assert.equal(done.reclaimedBytes, 6_000_000);
  } finally {
    await h.app.stop();
  }
});

test('durable cleanup jobs expose activeCleanup on /status, reject concurrent confirm with 409, and auto-resume incomplete jobs on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-durable-cleanup-'));
  const dbPath = join(dir, 'doctor.db');
  const nowMs = Date.parse('2026-12-26T23:00:00Z');
  const oldMs = nowMs - 10 * 86_400_000;
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-1/blob.bin': { size: 5_000_000, mtimeMs: oldMs },
    '/data/eval-sessions/run-2/blob.bin': { size: 7_000_000, mtimeMs: oldMs },
  });

  // First instance: pause mid-deletion via a gated rmBatch, verify activeCleanup + 409 concurrency guard.
  let releaseRm!: () => void;
  const rmGate = new Promise<void>((r) => { releaseRm = r; });
  const rmBatches: string[][] = [];
  const gatedFs: StorageFs = {
    readdir: (p) => memFs.fs.readdir(p),
    stat: (p) => memFs.fs.stat(p),
    rm: (p) => memFs.fs.rm(p),
    rmBatch: async (paths) => {
      rmBatches.push([...paths]);
      await rmGate;
      for (const p of paths) await memFs.fs.rm(p);
    },
  };

  const h1 = buildTestHarness({ overrides: { dataDir: '/data', storageFs: gatedFs }, dbPath });
  try {
    await h1.api('http://doctor/runs', { method: 'POST' });
    await h1.app.waitIdle();
    const preview = (await (await h1.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    const pRace = (await (await h1.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    const [race1, race2] = await Promise.all([
      h1.api(`http://doctor/cleanups/${preview.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [preview.targets[0]!.id] }) }),
      h1.api(`http://doctor/cleanups/${pRace.id}/confirm`, { method: 'POST', body: JSON.stringify({ targetIds: [pRace.targets[0]!.id] }) }),
    ]);
    const statuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [202, 409]);
    const job1 = (await (race1.status === 202 ? race1 : race2).json()) as CleanupJob;

    const statusDuring = (await (await h1.api('http://doctor/status')).json()) as HealthSnapshot;
    assert.equal(statusDuring.activeCleanup?.id, job1.id);
    assert.equal(statusDuring.activeCleanup?.status, 'running');

    const p2 = (await (await h1.api('http://doctor/cleanups/preview', { method: 'POST' })).json()) as CleanupPreview;
    const conflict = await h1.api(`http://doctor/cleanups/${p2.id}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ targetIds: [p2.targets[0]!.id] }),
    });
    assert.equal(conflict.status, 409);

    releaseRm();
    await h1.app.waitIdle();
    assert.equal(rmBatches.length, 1);
  } finally {
    await h1.app.stop();
  }

  // Persist an incomplete running job (simulating process crash mid-job) and verify restart auto-resumes remaining targets.
  const db = openDoctorDb(dbPath);
  const tDone = { id: 'tgt_done', path: 'eval-sessions/run-1', kind: 'eval-sessions' as const, bytes: 5_000_000, reason: 'Completed evaluation session artifacts' };
  const tLeft = { id: 'tgt_left', path: 'eval-sessions/run-2', kind: 'eval-sessions' as const, bytes: 7_000_000, reason: 'Completed evaluation session artifacts' };
  db.saveCleanupJob({
    id: 'clnj_resumed',
    previewId: 'cln_old',
    checkId: 'runtime.disk',
    status: 'running',
    totalTargets: 2,
    completedTargets: 1,
    totalBytes: 12_000_000,
    reclaimedBytes: 5_000_000,
    deleted: [tDone],
    startedAt: new Date(nowMs).toISOString(),
  }, [tDone, tLeft]);
  db.close();

  const h2 = buildTestHarness({ overrides: { dataDir: '/data', storageFs: memFs.fs, autoRunOnStart: false }, dbPath });
  try {
    await h2.app.start?.();
    await h2.app.waitIdle();
    const resumed = (await (await h2.api('http://doctor/cleanups/jobs/clnj_resumed')).json()) as CleanupJob;
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.completedTargets, 2);
    assert.equal(resumed.reclaimedBytes, 12_000_000);
    assert.equal(memFs.exists('/data/eval-sessions/run-2/blob.bin'), false);
  } finally {
    await h2.app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
