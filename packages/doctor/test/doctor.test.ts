import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import type { ConfigSnapshot, DomainEvent, ExtensionGraphView, LoopEvent } from '@quack/sdk';
import { appClient, createFakeClock, jsonRes, listenServer, makeAppContext, tempDirs } from '@quack/sdk/testing';
import { createDoctorApp, doctorSettingsProblems, type DoctorAppOverrides } from '../src/app.ts';
import { ALL_CHECK_IDS } from '../src/checks.ts';
import { openDoctorDb } from '../src/db.ts';
import { manifest } from '../src/manifest.ts';
import { doctorReportKind } from '../src/report.ts';
import { isStorageScanTimeout, nodeStorageFs, runDuBatch, scanStorage, sessionDirHash, type DirEntry, type StorageFs } from '../src/storage.ts';
import type { Checkup, CleanupJob, CleanupPreview, DismissSignalResult, HealthSnapshot, RetestResult, Run, Signal, SignalList } from '../src/types.ts';

type VirtualDir = { kind: 'dir'; mtimeMs: number; children: Map<string, VirtualNode> };
type VirtualNode = VirtualDir | { kind: 'file'; mtimeMs: number; size: number };

const dirs = tempDirs();
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  dirs.cleanup();
});

function createMemoryFs(initial: Record<string, { size: number; mtimeMs: number }>) {
  const root: VirtualDir = { kind: 'dir', mtimeMs: 1000, children: new Map() };
  const split = (p: string) => p.replace(/^\/+/, '').split('/').filter(Boolean);

  for (const [p, meta] of Object.entries(initial)) {
    const parts = split(p);
    let cur: VirtualDir = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let next = cur.children.get(seg);
      if (!next || next.kind !== 'dir') {
        next = { kind: 'dir', mtimeMs: meta.mtimeMs, children: new Map() };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    cur.children.set(parts.at(-1)!, { kind: 'file', mtimeMs: meta.mtimeMs, size: meta.size });
  }

  const resolveNode = (path: string): VirtualNode | undefined => {
    let cur: VirtualNode = root;
    for (const seg of split(path)) {
      if (cur.kind !== 'dir') return undefined;
      const next = cur.children.get(seg);
      if (!next) return undefined;
      cur = next;
    }
    return cur;
  };

  const fs: StorageFs = {
    async readdir(path) {
      const node = resolveNode(path);
      if (!node || node.kind !== 'dir') return [];
      const out: DirEntry[] = [];
      for (const [name, child] of node.children) out.push({ name, isDirectory: child.kind === 'dir', isFile: child.kind === 'file' });
      return out;
    },
    async stat(path) {
      const node = resolveNode(path);
      return node ? { size: node.kind === 'file' ? node.size : 0, mtimeMs: node.mtimeMs, isDirectory: node.kind === 'dir' } : undefined;
    },
    async rm(path) {
      const parts = split(path);
      const leaf = parts.pop();
      const parent = leaf ? resolveNode('/' + parts.join('/')) : undefined;
      if (parent && parent.kind === 'dir' && leaf) parent.children.delete(leaf);
    },
  };

  return {
    fs,
    exists: (path: string) => Boolean(resolveNode(path)),
    mutateMtime: (path: string, mtimeMs: number) => {
      const node = resolveNode(path);
      if (node) node.mtimeMs = mtimeMs;
    },
  };
}

const mkExtNode = (name: string, state: 'loaded' | 'unloaded' | 'error' = 'loaded', error?: string) => ({
  name, state, source: 'builtin' as const, hasApp: true, hasSession: true, hasWorkflows: false, deployment: false,
  emits: [], listen: [], actions: [], requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
  ...(error && { error }),
});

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
  return {
    nodes: ['github', 'google', 'memory', 'automations', 'doctor'].map((n) => mkExtNode(n)),
    edges: [],
    loadOrder: ['memory', 'github', 'google', 'automations', 'doctor'],
    problems: [],
    ...overrides,
  };
}

const DEFAULT_PEERS: Record<string, unknown> = {
  google: {
    configured: true, missingEnv: [], redirectUri: 'https://quack.example/apps/google/auth/callback',
    accounts: [{ email: 'me@example.com', label: 'Personal', scopes: ['gmail.readonly'], connectedAt: 1000, lastError: null, isDefault: true }],
  },
  memory: { totalSessions: 12, totalChunks: 420, sessionChunks: 300, artifactChunks: 120, toolResultChunks: 0, artifactsByKind: {}, excludedSessions: 0, dbBytes: 1024 },
  remarkable: { tree: [{ id: 'f1', name: 'Work', folder: true, children: [{ id: 'd1', name: 'Notes', folder: false }, { id: 'd2', name: 'Plans', folder: false }] }, { id: 'd3', name: 'Daily', folder: false }] },
  sleeper: { league: '123456789' },
  automations: { automations: [{ id: 'a1' }] },
};

const reqUrl = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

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
  const clock = createFakeClock('2026-12-24T12:00:00Z');
  const listeners = new Set<(session: string, event: LoopEvent) => void>();
  const emitted: DomainEvent[] = [];
  const submittedSessions: Array<{ url: string; body: Record<string, unknown> }> = [];
  const readConfig = () => (typeof opts.config === 'function' ? opts.config() : opts.config ?? makeConfigSnapshot());
  const readGraph = () => (typeof opts.graph === 'function' ? opts.graph() : opts.graph ?? makeExtGraph());

  const ctx = makeAppContext({
    dbPath: opts.dbPath ?? ':memory:',
    distributorUrl: 'http://dist.local',
    deployment: { providers: {}, extensions: { doctor: {} } },
    env: opts.env ?? { QUACK_SESSION_DRIVER: 'process' },
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    emit: (ev) => emitted.push(ev),
    fetch: async (input, init) => {
      const url = reqUrl(input);
      if (url.endsWith('/config')) return jsonRes(readConfig());
      if (url.endsWith('/extensions')) return jsonRes(readGraph());
      if (url.includes('/sessions?q=state:running')) return jsonRes({ sessions: (opts.runningSessions ?? []).map((key) => ({ key, state: 'running' })) });
      if (url.includes('/invocations')) {
        submittedSessions.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {} });
        return jsonRes({ status: 'placed' }, 202);
      }
      return jsonRes({}, 404);
    },
    peerFetch: (name) => async (input) => {
      const custom = opts.peerHandlers?.[name];
      if (custom) return custom(reqUrl(input));
      return name in DEFAULT_PEERS ? jsonRes(DEFAULT_PEERS[name]) : jsonRes({ error: 'no such app' }, 404);
    },
  });

  const app = createDoctorApp(ctx, {
    probeFetch: async (input) => (opts.probeHandler ? opts.probeHandler(reqUrl(input), clock.advance) : jsonRes({ data: [] })),
    now: clock.now,
    autoRunOnStart: false,
    ...opts.overrides,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  cleanups.push(stop);

  const api = appClient(app);
  return {
    app, api, stop, emitted, submittedSessions,
    advanceMs: clock.advance,
    now: clock.now,
    run: async (body?: unknown) => {
      const r = await api.post<Run>('/runs', body);
      await app.waitIdle();
      return r;
    },
    mcp: <T = { result?: { isError?: boolean; content?: Array<{ text?: string }> } }>(name: string, args: Record<string, unknown> = {}) =>
      api.post<T>('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    publish: (session: string, event: Omit<LoopEvent, 'seq' | 'id' | 'at'>) => {
      const full = { seq: 1, id: 'ev_1', at: clock.now(), ...event } as LoopEvent;
      for (const fn of listeners) fn(session, full);
    },
  };
}

test('openDoctorDb drops legacy Doctor v1 tables cleanly on upgrade', () => {
  const dbPath = join(dirs.make('quack-doctor-migrate-'), 'doctor.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE scanned_sessions (session_key TEXT PRIMARY KEY);
    CREATE TABLE incidents (fingerprint TEXT PRIMARY KEY);
    CREATE TABLE occurrences (id INTEGER PRIMARY KEY);
    INSERT INTO incidents (fingerprint) VALUES ('old-fp');
  `);
  legacy.close();

  openDoctorDb(dbPath).close();

  const verify = new DatabaseSync(dbPath);
  const tables = (verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  verify.close();
  assert.deepEqual(['scanned_sessions', 'incidents', 'occurrences'].map((t) => tables.includes(t)), [false, false, false]);
  assert.deepEqual(['snapshots', 'signals'].map((t) => tables.includes(t)), [true, true]);
});

test('GET /status returns 503 before initial snapshot; startup auto-run seam populates snapshot with real peer shapes', async () => {
  const scheduled: Array<() => void> = [];
  const h = buildTestHarness({
    graph: makeExtGraph({ nodes: [...makeExtGraph().nodes, mkExtNode('remarkable'), mkExtNode('sleeper')] }),
    overrides: { autoRunOnStart: true, setTimer: (fn) => (scheduled.push(fn), 1), clearTimer: () => {} },
  });

  const cold = await h.api.get('/status');
  assert.deepEqual([cold.status, cold.headers.get('content-type')], [503, 'application/problem+json']);

  await h.app.start?.();
  assert.equal(scheduled.length, 1);
  scheduled[0]!();
  await h.app.waitIdle();

  const warm = await h.api.get<HealthSnapshot>('/status');
  assert.equal(warm.status, 200);
  const snap = warm.json;
  assert.deepEqual([snap.overallStatus, snap.checks.length], ['healthy', ALL_CHECK_IDS.length]);
  assert.match(snap.checks.find((c) => c.id === 'integrations.memory')?.passingDetail ?? '', /12 sessions · 420 chunks/);
  assert.match(snap.checks.find((c) => c.id === 'integrations.remarkable')?.passingDetail ?? '', /3 notebooks/);
  assert.match(snap.checks.find((c) => c.id === 'integrations.sleeper')?.passingDetail ?? '', /League 123456789/);
  assert.equal(snap.checks.find((c) => c.id === 'integrations.github')?.status, 'passing');
  assert.equal(snap.checks.find((c) => c.id === 'integrations.automations')?.status, 'passing');
  assert.equal(snap.checks.find((c) => c.id === 'runtime.docker')?.status, 'skipped');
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
          title: 'Master encryption key is active', passingDetail: 'ok', checkedAt: new Date(h.now()).toISOString(), durationMs: 5,
          actions: [{ type: 'retest', label: 'Retest', checkId: 'config.master-key' }],
        }];
      },
    },
  });

  const r1 = await h.run({ trigger: 'manual' });
  assert.deepEqual([r1.status, r1.headers.get('location')], [202, `/apps/doctor/runs/${r1.json.id}`]);
  const done1 = (await h.api.get<Run>(`/runs/${r1.json.id}`)).json;
  assert.equal(done1.status, 'completed');
  assert.ok(done1.snapshotId);

  holdNext = true;
  failNext = true;
  const r2 = await h.api.post<Run>('/runs');
  assert.equal(r2.status, 202);
  const conflict = await h.api.post<{ activeRunId?: string }>('/runs');
  assert.deepEqual([conflict.status, conflict.json.activeRunId], [409, r2.json.id]);

  const mcpBusy = await h.mcp('doctor_run_checks');
  assert.equal(mcpBusy.json.result?.isError, true);
  assert.match(mcpBusy.json.result?.content?.[0]?.text ?? '', /already in progress/);
  assert.equal((await h.api.post('/checks/config.master-key/retest')).status, 409);

  releaseGate();
  await h.app.waitIdle();
  const failedRun = (await h.api.get<Run>(`/runs/${r2.json.id}`)).json;
  assert.equal(failedRun.status, 'failed');
  assert.match(failedRun.error ?? '', /simulated check failure/);

  const snap = (await h.api.get<HealthSnapshot>('/status')).json;
  assert.deepEqual([snap.snapshotId, snap.overallStatus], [done1.snapshotId, 'healthy']);
});

test('POST /checks/:checkId/retest detects real Google lastError, clears on fix, and auto-resolves paired signals', async () => {
  let googleLastError: string | null = '401 invalid_grant token expired';
  const h = buildTestHarness({
    peerHandlers: {
      google: () => jsonRes({
        configured: true, missingEnv: [], redirectUri: 'https://quack.example/apps/google/auth/callback',
        accounts: [{ email: 'me@example.com', label: 'Personal', scopes: [], connectedAt: 1000, lastError: googleLastError, isDefault: true }],
      }),
    },
  });

  await h.run();
  h.publish('', { type: 'webhook.5xx', data: { extension: 'google', httpStatus: 502 } });
  const before = (await h.api.get<HealthSnapshot>('/status')).json;
  assert.deepEqual([before.overallStatus, before.checks.find((c) => c.id === 'integrations.google')?.status, before.counts.activeSignals], ['unhealthy', 'failing', 1]);

  googleLastError = null;
  const retestRes = await h.api.post<RetestResult>('/checks/integrations.google/retest');
  assert.deepEqual([retestRes.status, retestRes.json.check.status, retestRes.json.overallStatus, retestRes.json.counts.activeSignals], [200, 'passing', 'healthy', 0]);
  assert.equal((await h.api.post('/checks/does.not.exist/retest')).status, 404);
});

test('structured signals deduplicate, sanitize actions, reject invalid cursors with 422, dismiss/revive, and expire after 7 quiet days', async () => {
  const h = buildTestHarness();
  await h.run();

  h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
  h.advanceMs(1000);
  h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
  h.advanceMs(1000);
  h.publish('', { type: 'container.spawn_failed', data: { detail: 'OOM killed' } });
  h.advanceMs(1000);
  h.publish('', {
    type: 'doctor.signal',
    data: {
      kind: 'runtime.session_restarts', title: 'Sessions restarted unexpectedly', severity: 'warning',
      source: 'runtime', fingerprint: 'restarts:1',
      actions: [{ type: 'open_settings', label: 'Bad', settingsPath: 'javascript:alert(1)' }],
    },
  });

  const snap1 = (await h.api.get<HealthSnapshot>('/status')).json;
  assert.equal(snap1.counts.activeSignals, 3);
  const transientSig = snap1.activeSignals.find((s) => s.kind === 'runtime.session_restarts')!;
  assert.ok(!transientSig.actions.some((a) => a.settingsPath?.startsWith('javascript:')));

  assert.equal((await h.api.get('/signals?cursor=not-a-valid-token')).status, 422);

  const p1 = (await h.api.get<SignalList & { total?: unknown }>('/signals?state=active&limit=2')).json;
  assert.deepEqual([p1.items.length, Boolean(p1.nextCursor), p1.total], [2, true, undefined]);
  const p2 = (await h.api.get<SignalList>(`/signals?state=active&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`)).json;
  assert.deepEqual([p2.items.length, p2.nextCursor], [1, null]);

  const providerSig = snap1.activeSignals.find((s) => s.kind === 'provider.http_401')!;
  assert.equal(providerSig.occurrenceCount, 2);
  assert.equal((await h.api.post<DismissSignalResult>(`/signals/${providerSig.id}/dismiss`, { note: 'rotated key' })).json.signal.state, 'dismissed');
  assert.equal((await h.api.post(`/signals/${providerSig.id}/dismiss`)).status, 200);

  h.advanceMs(1000);
  h.publish('', { type: 'provider.http_401', data: { provider: 'local', httpStatus: 401 } });
  const revived = (await h.api.get<Signal>(`/signals/${providerSig.id}`)).json;
  assert.deepEqual([revived.state, revived.occurrenceCount], ['active', 3]);

  h.advanceMs(8 * 86_400_000);
  const afterExpire = (await h.api.get<HealthSnapshot>('/status')).json;
  assert.ok(!afterExpire.activeSignals.some((s) => s.id === transientSig.id));
  assert.equal((await h.api.post(`/signals/${transientSig.id}/dismiss`)).status, 409);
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
  await h.run();

  const disk = (await h.api.get<HealthSnapshot>('/status')).json.checks.find((c) => c.id === 'runtime.disk')!;
  assert.deepEqual([disk.status, disk.evidence?.find((e) => e.label === 'Total /data')?.value], ['warning', '34.0 GB']);

  const preview = (await h.api.post<CleanupPreview>('/cleanups/preview', { checkId: 'runtime.disk' })).json;
  assert.equal(preview.targets.length, 3);
  assert.ok(!preview.targets.some((t) => t.path.includes(activeHash) || t.path.includes(activeEvalHash)));
  assert.equal((await h.api.post(`/cleanups/${preview.id}/confirm`, { targetIds: [] })).status, 422);
  assert.equal((await h.api.post(`/cleanups/${preview.id}/confirm`, { targetIds: ['tgt_nope'] })).status, 409);

  const toDelete = preview.targets.filter((t) => t.kind === 'eval-sessions').map((t) => t.id);
  const confirmRes = await h.api.post<CleanupJob>(`/cleanups/${preview.id}/confirm`, { targetIds: toDelete });
  assert.deepEqual([confirmRes.status, confirmRes.headers.get('location')], [202, `/apps/doctor/cleanups/jobs/${confirmRes.json.id}`]);
  await h.app.waitIdle();

  const result = (await h.api.get<CleanupJob>(`/cleanups/jobs/${confirmRes.json.id}`)).json;
  assert.deepEqual([result.status, result.deleted.length, result.reclaimedBytes, result.check?.status], ['completed', 2, 23_000_000_000, 'passing']);
  assert.deepEqual([memFs.exists(`/data/${activeHash}/workspace/big.bin`), memFs.exists(`/data/eval-sessions/${activeEvalHash}/blob.bin`)], [true, true]);

  const pMtime = (await h.api.post<CleanupPreview>('/cleanups/preview')).json;
  memFs.mutateMtime(`/data/${staleHash}/workspace/old.bin`, oldMs + 5000);
  assert.equal((await h.api.post(`/cleanups/${pMtime.id}/confirm`, { targetIds: [pMtime.targets[0]!.id] })).status, 409);

  const pExp = (await h.api.post<CleanupPreview>('/cleanups/preview')).json;
  h.advanceMs(120_000);
  assert.equal((await h.api.post(`/cleanups/${pExp.id}/confirm`, { targetIds: [pExp.targets[0]!.id] })).status, 409);
});

test('POST /checkups attaches structured Diagnosis to snapshot and enforces 409/422', async () => {
  const baseCfg = makeConfigSnapshot();
  const h = buildTestHarness({
    config: makeConfigSnapshot({
      extensions: baseCfg.extensions.map((e) => (e.name === 'github' ? { ...e, secrets: {}, missingRequired: ['webhookSecret'] } : e)),
    }),
  });
  await h.run();

  assert.equal((await h.api.post('/checkups', { scope: { checkIds: ['bad.check'] } })).status, 422);

  const startRes = await h.api.post<Checkup>('/checkups', { trigger: 'manual' });
  const checkup = startRes.json;
  assert.deepEqual([startRes.status, startRes.headers.get('location')], [202, `/apps/doctor/checkups/${checkup.id}`]);
  await h.app.waitIdle();
  assert.equal(h.submittedSessions.length, 1);
  assert.deepEqual(h.submittedSessions[0]?.body.skills, ['doctor']);
  assert.match(String(h.submittedSessions[0]?.body.input), new RegExp(`^Run checkup \`${checkup.id}\` \\(trigger: manual\\)\\.`));
  assert.doesNotMatch(String(h.submittedSessions[0]?.body.input), /Load the/i);

  const dup = await h.api.post<{ activeCheckupId?: string }>('/checkups');
  assert.deepEqual([dup.status, dup.json.activeCheckupId], [409, checkup.id]);

  await h.mcp('doctor_record_diagnosis', {
    checkup_id: checkup.id, subject_type: 'check', subject_id: 'integrations.github',
    outcome: 'still_failing', summary: 'The saved webhook secret is missing.',
    recommendation: 'Set webhookSecret in GitHub settings and retest.',
  });
  h.publish(checkup.sessionKey!, { type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } });

  assert.equal((await h.api.get<Checkup>(`/checkups/${checkup.id}`)).json.status, 'completed');
  const gh = (await h.api.get<HealthSnapshot>('/status')).json.checks.find((c) => c.id === 'integrations.github')!;
  assert.deepEqual([gh.diagnosis?.outcome, gh.diagnosis?.checkupId], ['still_failing', checkup.id]);
});

test('slow provider triggers warning, throwing check is isolated, and docker/egress/report/settings checks work', async () => {
  const h = buildTestHarness({
    probeHandler: (url, advanceMs) => (url.includes('llm.local') && advanceMs(6_000), jsonRes({ data: [] })),
    env: { QUACK_SESSION_DRIVER: 'docker', QUACK_DOCKER_HOST: 'tcp://gate:2375', QUACK_SESSION_EGRESS_PROXY: 'http://egress:3128' },
    overrides: {
      dockerPing: async () => { throw new Error('unexpected docker crash'); },
      egressProbe: async () => ({ ok: false, latencyMs: 45, detail: 'ECONNREFUSED' }),
    },
  });
  const act = await h.app.invokeAction!('run_checks', {}, { trust: 'private' });
  assert.equal(act.ok, true);
  await h.app.waitIdle();

  const snap = (await h.api.get<HealthSnapshot>('/status')).json;
  assert.equal(snap.checks.length, ALL_CHECK_IDS.length);
  assert.deepEqual(
    ['models.providers', 'runtime.docker', 'runtime.egress'].map((id) => snap.checks.find((c) => c.id === id)?.status),
    ['warning', 'failing', 'failing'],
  );

  assert.deepEqual(doctorSettingsProblems({ diskWarnGb: 20, diskFailGb: 60, staleWorkdirDays: 7, signalExpireDays: 7 }), []);
  assert.ok(doctorSettingsProblems({ diskWarnGb: 0 }).length > 0);

  const validReport = JSON.stringify({
    generatedAt: '2026-12-24T12:00:00Z', overallStatus: 'unhealthy', summary: 'Two runtime issues require attention.', counts: snap.counts,
    results: [{ subjectType: 'check', subjectId: 'runtime.egress', name: 'Egress proxy', outcome: 'still_failing', summary: 'Proxy connection was refused.', recommendation: 'Restart the egress proxy container.' }],
  });
  assert.deepEqual(doctorReportKind.validate?.(validReport), []);
  assert.equal(doctorReportKind.outcome?.(validReport), 'unhealthy');
  assert.match(doctorReportKind.summarize?.(validReport) ?? '', /Unhealthy:/);
  assert.equal(manifest.name, 'doctor');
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
    ...memFs.fs,
    readdir: async (p) => (readdirCalls.push(p), memFs.fs.readdir(p)),
    measureDirs: async (paths) => {
      measureDirsCalls.push([...paths]);
      return new Map(paths.flatMap((p) => (knownSizes.has(p) ? [[p, knownSizes.get(p)!] as const] : [])));
    },
  };

  const res = await scanStorage({ dataDir: '/data', fs: fastFs, activeSessionKeys: ['active:session-fast'], staleDays: 7, nowMs });
  assert.equal(measureDirsCalls.length, 1);
  assert.ok(!readdirCalls.some((p) => p.includes('node_modules')));
  assert.ok(!measureDirsCalls[0]!.includes(`/data/${staleHash}`));
  assert.deepEqual([res.evalSessionsBytes, res.staleWorkdirBytes, res.otherReclaimableBytes, res.totalBytes], [5_000_100, 12_000_000, 2_000_000, 27_000_600]);

  const failingFs: StorageFs = { ...memFs.fs, measureDirs: async () => { throw new Error('du unavailable'); } };
  const fallback = await scanStorage({ dataDir: '/data', fs: failingFs, activeSessionKeys: ['active:session-fast'], staleDays: 7, nowMs });
  assert.deepEqual([fallback.totalBytes, fallback.staleWorkdirBytes], [27_000_600, 12_000_000]);

  const subA = join(dirs.make('quack-doctor-du-'), 'a');
  mkdirSync(subA, { recursive: true });
  writeFileSync(join(subA, 'payload.bin'), Buffer.alloc(4096, 1));
  assert.ok(((await nodeStorageFs.measureDirs!([subA])).get(subA) ?? 0) >= 4096);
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

  const started = await h.api.post<Run>('/runs');
  assert.equal(started.status, 202);
  await new Promise((r) => setImmediate(r));
  assert.ok(timers.some((t) => t.ms === 65_000));
  const pending = timers.filter((t) => !t.cleared);
  assert.deepEqual([pending.length, pending[0]!.ms], [1, 30_000]);

  pending[0]!.fn();
  await h.app.waitIdle();

  assert.equal((await h.api.get<Run>(`/runs/${started.json.id}`)).json.status, 'completed');
  const docker = (await h.api.get<HealthSnapshot>('/status')).json.checks.find((c) => c.id === 'runtime.docker')!;
  assert.equal(docker.status, 'warning');
  assert.match(docker.title, /timed out/i);
});

test('createDoctorApp recovers orphaned running rows in doctor.db on boot', async () => {
  const dbPath = join(dirs.make('quack-doctor-recover-'), 'doctor.db');
  const seed = openDoctorDb(dbPath);
  seed.saveRun({ id: 'run_orphan', status: 'running', trigger: 'scheduled', startedAt: '2026-12-24T11:00:00.000Z' });
  seed.saveRun({ id: 'run_done', status: 'completed', trigger: 'manual', startedAt: '2026-12-24T10:00:00.000Z', completedAt: '2026-12-24T10:00:05.000Z', snapshotId: 'snap_1' });
  seed.close();

  const h = buildTestHarness({ dbPath, env: {} });
  const recovered = (await h.api.get<Run>('/runs/run_orphan')).json;
  assert.deepEqual([recovered.status, recovered.completedAt], ['failed', '2026-12-24T12:00:00.000Z']);
  assert.match(recovered.error ?? '', /restart/i);
  assert.equal((await h.api.get<Run>('/runs/run_done')).json.status, 'completed');
});

test('runtime.docker probes allowlisted /containers/json with quack.session label filter instead of /_ping', async () => {
  const seenUrls: string[] = [];
  const gate = await listenServer((req, res) => {
    seenUrls.push(req.url ?? '');
    const url = new URL(req.url ?? '/', 'http://gate');
    let parsed: { label?: unknown[] } | undefined;
    try { parsed = url.searchParams.get('filters') ? JSON.parse(url.searchParams.get('filters')!) as { label?: unknown[] } : undefined; } catch { /* denied below */ }
    if (url.pathname === '/containers/json' && url.searchParams.get('all') === '0' && parsed?.label?.includes('quack.session')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ Id: 'c1' }, { Id: 'c2' }]));
      return;
    }
    res.writeHead(403, { 'content-type': 'text/plain' }).end('denied');
  });
  cleanups.push(gate.close);

  const h = buildTestHarness({ env: { QUACK_SESSION_DRIVER: 'docker', QUACK_DOCKER_HOST: `tcp://127.0.0.1:${gate.port}` } });
  const res = await h.api.post<RetestResult>('/checks/runtime.docker/retest');
  assert.deepEqual([res.status, res.json.check.status, seenUrls.length], [200, 'passing', 1]);
  assert.match(res.json.check.passingDetail ?? '', /2 running containers/);
  assert.ok(seenUrls[0]!.startsWith('/containers/json?'));
});

test('POST /cleanups/preview scans only reclaimable targets, coalesces concurrent scans, and returns 504 on scan timeout without JS tree-walk fallback', async () => {
  const oldMs = Date.parse('2026-12-24T12:00:00Z') - 15 * 86_400_000;
  const activeHash = sessionDirHash('active:session-preview');
  const staleHash = sessionDirHash('stale:session-preview');
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-1/blob.bin': { size: 5_000_000, mtimeMs: oldMs },
    '/data/eval-sessions/run-1/deep-dir/nested.bin': { size: 1_000_000, mtimeMs: oldMs },
    '/data/eval-blobs/cache.bin': { size: 50_000_000, mtimeMs: oldMs },
    [`/data/${activeHash}/workspace/live.bin`]: { size: 12_000_000, mtimeMs: oldMs },
    [`/data/${staleHash}/agent-def/def.json`]: { size: 1_000, mtimeMs: oldMs },
    [`/data/${staleHash}/workspace/old.bin`]: { size: 4_000_000, mtimeMs: oldMs },
  });

  const measuredBatches: string[][] = [];
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  const slowFs: StorageFs = {
    ...memFs.fs,
    measureDirs: async (paths) => {
      measuredBatches.push([...paths]);
      await gate;
      return new Map(paths.map((p) => [p, p.includes('run-1') ? 5_000_000 : 4_000_000]));
    },
  };

  const h = buildTestHarness({ runningSessions: ['active:session-preview'], overrides: { dataDir: '/data', storageFs: slowFs } });
  const p1 = h.api.post('/cleanups/preview', { checkId: 'runtime.disk' });
  const p2 = h.api.post('/cleanups/preview', { checkId: 'runtime.disk' });
  await new Promise((r) => setImmediate(r));
  releaseGate();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual([r1.status, r2.status, measuredBatches.length], [200, 200, 1]);
  const scanned = measuredBatches[0]!;
  assert.ok(scanned.includes('/data/eval-sessions/run-1') && scanned.includes(`/data/${staleHash}/workspace`));
  assert.ok(!scanned.some((p) => p.includes('eval-blobs') || p.includes(activeHash) || p.includes('agent-def')));

  const walkedDeep: string[] = [];
  const timeoutErr = Object.assign(new Error('storage scan timed out'), { code: 'ETIMEDOUT', killed: true });
  const hTimeout = buildTestHarness({
    overrides: {
      dataDir: '/data',
      storageFs: { ...memFs.fs, readdir: async (p) => (p.includes('deep-dir') && walkedDeep.push(p), memFs.fs.readdir(p)), measureDirs: async () => { throw timeoutErr; } },
    },
  });
  assert.deepEqual([(await hTimeout.api.post('/cleanups/preview', { checkId: 'runtime.disk' })).status, walkedDeep.length], [504, 0]);
});

test('POST /cleanups/:id/confirm tolerates sub-millisecond mtimeMs precision from Linux lstat', async () => {
  const fractionalMtimeMs = Date.parse('2026-12-26T23:00:00Z') - 4 * 86_400_000 + 0.8704;
  const memFs = createMemoryFs({ '/data/eval-sessions/run-frac/blob.bin': { size: 6_000_000, mtimeMs: fractionalMtimeMs } });
  const h = buildTestHarness({ overrides: { dataDir: '/data', storageFs: memFs.fs } });

  const prevRes = await h.api.post<CleanupPreview>('/cleanups/preview', { checkId: 'runtime.disk' });
  assert.deepEqual([prevRes.status, prevRes.json.targets.length], [200, 1]);

  const confRes = await h.api.post<CleanupJob>(`/cleanups/${prevRes.json.id}/confirm`, { targetIds: [prevRes.json.targets[0]!.id] });
  assert.equal(confRes.status, 202);
  await h.app.waitIdle();
  const done = (await h.api.get<CleanupJob>(`/cleanups/jobs/${confRes.json.id}`)).json;
  assert.deepEqual([done.status, done.deleted.map((d) => d.path), done.reclaimedBytes], ['completed', ['eval-sessions/run-frac'], 6_000_000]);
});

test('durable cleanup jobs expose activeCleanup on /status, reject concurrent confirm with 409, and auto-resume incomplete jobs on restart', async () => {
  const dbPath = join(dirs.make('doctor-durable-cleanup-'), 'doctor.db');
  const nowMs = Date.parse('2026-12-26T23:00:00Z');
  const oldMs = nowMs - 10 * 86_400_000;
  const memFs = createMemoryFs({
    '/data/eval-sessions/run-1/blob.bin': { size: 5_000_000, mtimeMs: oldMs },
    '/data/eval-sessions/run-2/blob.bin': { size: 7_000_000, mtimeMs: oldMs },
  });

  let releaseRm!: () => void;
  const rmGate = new Promise<void>((r) => { releaseRm = r; });
  const rmBatches: string[][] = [];
  const gatedFs: StorageFs = {
    ...memFs.fs,
    rmBatch: async (paths) => {
      rmBatches.push([...paths]);
      await rmGate;
      for (const p of paths) await memFs.fs.rm(p);
    },
  };

  const h1 = buildTestHarness({ overrides: { dataDir: '/data', storageFs: gatedFs }, dbPath });
  await h1.run();
  const preview = (await h1.api.post<CleanupPreview>('/cleanups/preview')).json;
  const pRace = (await h1.api.post<CleanupPreview>('/cleanups/preview')).json;
  const [race1, race2] = await Promise.all([
    h1.api.post<CleanupJob>(`/cleanups/${preview.id}/confirm`, { targetIds: [preview.targets[0]!.id] }),
    h1.api.post<CleanupJob>(`/cleanups/${pRace.id}/confirm`, { targetIds: [pRace.targets[0]!.id] }),
  ]);
  assert.deepEqual([race1.status, race2.status].sort((a, b) => a - b), [202, 409]);
  const job1 = (race1.status === 202 ? race1 : race2).json;

  const statusDuring = (await h1.api.get<HealthSnapshot>('/status')).json;
  assert.deepEqual([statusDuring.activeCleanup?.id, statusDuring.activeCleanup?.status], [job1.id, 'running']);

  const p2 = (await h1.api.post<CleanupPreview>('/cleanups/preview')).json;
  assert.equal((await h1.api.post(`/cleanups/${p2.id}/confirm`, { targetIds: [p2.targets[0]!.id] })).status, 409);

  releaseRm();
  await h1.app.waitIdle();
  assert.equal(rmBatches.length, 1);
  await h1.stop();

  const db = openDoctorDb(dbPath);
  const tDone = { id: 'tgt_done', path: 'eval-sessions/run-1', kind: 'eval-sessions' as const, bytes: 5_000_000, reason: 'Completed evaluation session artifacts' };
  const tLeft = { id: 'tgt_left', path: 'eval-sessions/run-2', kind: 'eval-sessions' as const, bytes: 7_000_000, reason: 'Completed evaluation session artifacts' };
  db.saveCleanupJob({
    id: 'clnj_resumed', previewId: 'cln_old', checkId: 'runtime.disk', status: 'running',
    totalTargets: 2, completedTargets: 1, totalBytes: 12_000_000, reclaimedBytes: 5_000_000,
    deleted: [tDone], startedAt: new Date(nowMs).toISOString(),
  }, [tDone, tLeft]);
  db.close();

  const h2 = buildTestHarness({ overrides: { dataDir: '/data', storageFs: memFs.fs, autoRunOnStart: false }, dbPath });
  await h2.app.start?.();
  await h2.app.waitIdle();
  const resumed = (await h2.api.get<CleanupJob>('/cleanups/jobs/clnj_resumed')).json;
  assert.deepEqual([resumed.status, resumed.completedTargets, resumed.reclaimedBytes, memFs.exists('/data/eval-sessions/run-2/blob.bin')], ['completed', 2, 12_000_000, false]);
});

test('runtime.docker settles immediately on mid-body response stream errors', async () => {
  const gate = await listenServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
    res.write('[{"Id":"c1"');
    res.socket?.destroy();
  });
  cleanups.push(gate.close);

  const h = buildTestHarness({ env: { QUACK_SESSION_DRIVER: 'docker', QUACK_DOCKER_HOST: `tcp://127.0.0.1:${gate.port}` } });
  const res = await h.api.post<RetestResult>('/checks/runtime.docker/retest');
  assert.deepEqual([res.status, res.json.check.status], [200, 'failing']);
});

test('runDuBatch preserves completed lines on timeout and scanStorage bounds concurrent stat fan-out', async () => {
  const killedErr = Object.assign(new Error('killed'), { killed: true });
  const partial = await runDuBatch(['/data/a', '/data/b', '/data/c'], (_file, _args, _opts, cb) => {
    cb(killedErr, '1024\t/data/a\n2048\t/data/b\n999\t/data/trunc');
  });
  assert.deepEqual([...partial.entries()], [['/data/a', 1024], ['/data/b', 2048]]);

  await assert.rejects(
    runDuBatch(['/data/a'], (_file, _args, _opts, cb) => cb(killedErr, 'partial-without-newline')),
    (err) => isStorageScanTimeout(err),
  );

  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const oldMs = nowMs - 15 * 86_400_000;
  const files: Record<string, { size: number; mtimeMs: number }> = {};
  for (let d = 0; d < 20; d++) {
    const dirHash = sessionDirHash(`stale-fanout:${d}`);
    for (let f = 0; f < 30; f++) {
      files[`/data/${dirHash}/file-${f}.txt`] = { size: 10, mtimeMs: oldMs };
    }
  }
  const memFs = createMemoryFs(files);
  let activeStats = 0;
  let peakStats = 0;
  const instrumentedFs: StorageFs = {
    ...memFs.fs,
    stat: async (p) => {
      activeStats++;
      peakStats = Math.max(peakStats, activeStats);
      await new Promise((r) => setImmediate(r));
      try { return await memFs.fs.stat(p); }
      finally { activeStats--; }
    },
    measureDirs: async (paths) => new Map(paths.map((p) => [p, 300])),
  };
  await scanStorage({ dataDir: '/data', fs: instrumentedFs, activeSessionKeys: [], staleDays: 7, nowMs });
  assert.ok(peakStats > 0 && peakStats <= 32, `expected bounded stat concurrency <= 32, got ${peakStats}`);
});

test('integrations.browser reports skipped, warning when unconfigured, failing when unreachable, and passing with driver and latency', async () => {
  assert.ok(manifest.optional?.includes('browser'));

  // Skipped when browser extension is not loaded.
  const skippedH = buildTestHarness();
  const skippedRes = await skippedH.api.post<RetestResult>('/checks/integrations.browser/retest');
  assert.equal(skippedRes.json.check.status, 'skipped');

  const seenUrls: string[] = [];
  let peerStatus = 200;
  let peerBody: Record<string, unknown> = { configured: false, driver: 'crawl4ai', allowInternalUrls: false };
  const h = buildTestHarness({
    graph: makeExtGraph({ nodes: [...makeExtGraph().nodes, mkExtNode('browser')] }),
    peerHandlers: {
      browser: (url) => {
        seenUrls.push(url);
        return jsonRes(peerBody, peerStatus);
      },
    },
  });

  // Warning when backend URL is not configured, linking to browser URL field in settings.
  const unconf = (await h.api.post<RetestResult>('/checks/integrations.browser/retest')).json.check;
  assert.equal(seenUrls[0], 'http://browser.local/status?probe=1');
  assert.equal(unconf.status, 'warning');
  assert.ok(unconf.actions.some((a) => a.type === 'open_settings' && a.settingsPath === '#/settings/extensions/browser?field=url'));

  // Failing when upstream health probe reports unreachable.
  peerBody = { configured: true, driver: 'crawl4ai', reachable: false, latencyMs: 4000, error: 'HTTP 503' };
  const down = (await h.api.post<RetestResult>('/checks/integrations.browser/retest')).json.check;
  assert.equal(down.status, 'failing');
  assert.ok(down.evidence?.some((e) => e.label === 'Error' && e.value.includes('HTTP 503')));

  // Failing when a configured driver omits probe results (reachable missing).
  peerBody = { configured: true, driver: 'crawl4ai', allowInternalUrls: false };
  const unprobed = (await h.api.post<RetestResult>('/checks/integrations.browser/retest')).json.check;
  assert.equal(unprobed.status, 'failing');
  assert.ok(unprobed.evidence?.some((e) => e.label === 'Error' && e.value.includes('does not support health probing')));

  // Failing when the browser peer endpoint itself fails.
  peerStatus = 502;
  const peerDown = (await h.api.post<RetestResult>('/checks/integrations.browser/retest')).json.check;
  assert.equal(peerDown.status, 'failing');

  // Passing with driver, version, and latency when healthy.
  peerStatus = 200;
  peerBody = { configured: true, driver: 'crawl4ai', reachable: true, latencyMs: 14, version: '0.6.2' };
  const healthy = (await h.api.post<RetestResult>('/checks/integrations.browser/retest')).json.check;
  assert.equal(healthy.status, 'passing');
  assert.match(healthy.passingDetail ?? '', /crawl4ai.*v0\.6\.2.*14 ms/);
});
