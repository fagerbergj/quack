import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import {
  checkedSettings, conflict, createMcpHandler, HttpError, isPlainObject, methodNotAllowed, notFound,
  pageCursor, safeDecode, sendError, sendProblem, serviceHttp, unprocessable,
  type App, type AppContext, type TriggerActionResult,
} from '@quack/sdk';
import { getActiveSessionKeys, type CheckContext } from './checks-helpers.ts';
import { isKnownCheckId, runAllChecks, runSingleCheck } from './checks.ts';
import { createCheckupManager, type CheckupExecutor } from './checkup.ts';
import { openDoctorDb, type SignalCursor } from './db.ts';
import { extractStructuredSignal } from './signals.ts';
import { createCleanupManager, isStorageScanTimeout, scanStorage, type StorageBreakdown, type StorageFs } from './storage.ts';
import { doctorMcpTools } from './tools.ts';
import {
  deriveHealth, type ActiveCleanup, type ActiveRun, type CheckItem, type CheckupScope, type CleanupJob,
  type CleanupTarget, type Diagnosis, type DoctorSettings, type HealthSnapshot, type RetestResult,
  type Run, type RunTrigger, type SignalRecordInput, type SignalSeverity, type SignalState,
} from './types.ts';

const CLEANUP_CHUNK_SIZE = 32;
const http = serviceHttp();
const signalsCursor = pageCursor('doctor-signals');
const DEFAULT_DISK_WARN_GB = 20;
const DEFAULT_DISK_FAIL_GB = 60;
const DEFAULT_STALE_WORKDIR_DAYS = 7;
const DEFAULT_SIGNAL_EXPIRE_DAYS = 7;
const DEFAULT_STARTUP_DELAY_MS = 1_500;
const SIGNAL_STATES = new Set<SignalState | 'all'>(['active', 'dismissed', 'resolved', 'all']);
const SIGNAL_SEVERITIES = new Set<SignalSeverity>(['critical', 'warning']);
const TRIGGERS = new Set<RunTrigger>(['manual', 'scheduled']);

const ALLOWED_KEYS = {
  run: new Set(['trigger']),
  dismiss: new Set(['note']),
  preview: new Set(['checkId']),
  confirm: new Set(['targetIds']),
  checkup: new Set(['trigger', 'scope']),
};

export function doctorSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) return ['doctor settings must be an object'];
  const probs: string[] = [];
  for (const [key, min, max] of [['diskWarnGb', 1, 1000], ['diskFailGb', 1, 2000], ['staleWorkdirDays', 1, 365], ['signalExpireDays', 1, 90]] as const) {
    const val = raw[key];
    if (val !== undefined && (!Number.isInteger(val) || (val as number) < min || (val as number) > max)) {
      probs.push(`doctor.${key} must be an integer between ${min} and ${max}`);
    }
  }
  return probs;
}

export type DoctorApp = App & {
  recordSignal(input: SignalRecordInput): ReturnType<ReturnType<typeof openDoctorDb>['recordSignal']>;
  waitIdle(): Promise<void>;
  stop(): Promise<void>;
};

export type DoctorAppOverrides = {
  probeFetch?: typeof fetch; dockerPing?: CheckContext['dockerPing']; egressProbe?: CheckContext['egressProbe'];
  storageFs?: StorageFs; dataDir?: string; now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void;
  autoRunOnStart?: boolean; startupDelayMs?: number; checkTimeoutMs?: number; cleanupPreviewTtlMs?: number;
  executeCheckup?: CheckupExecutor; runAllChecksOverride?: (ctx: CheckContext) => Promise<CheckItem[]>;
};

const readBody = (req: IncomingMessage, allowedKeys: ReadonlySet<string>, optional = true) =>
  http.jsonObject(req, { optional, allowedKeys, invalidStatus: 422, invalidCode: 'invalid_body' });

function decodeSignalCursor(raw: string | null): SignalCursor | null | undefined {
  if (raw === null) return undefined;
  try {
    const decoded = raw ? signalsCursor.decode(raw) : undefined;
    const tuple = decoded ? (JSON.parse(decoded) as [unknown, unknown]) : undefined;
    if (Array.isArray(tuple) && tuple.length === 2 && typeof tuple[0] === 'number' && Number.isFinite(tuple[0]) && typeof tuple[1] === 'string' && tuple[1].length > 0) {
      return { lastSeenAt: tuple[0], id: tuple[1] };
    }
  } catch { /* invalid */ }
  return null;
}

function parseSignalQuery(url: URL) {
  const rawState = url.searchParams.get('state') ?? 'all';
  if (!SIGNAL_STATES.has(rawState as SignalState | 'all')) throw unprocessable('state must be active, dismissed, resolved, or all', 'invalid_query');
  const rawSev = url.searchParams.get('severity');
  if (rawSev !== null && !SIGNAL_SEVERITIES.has(rawSev as SignalSeverity)) throw unprocessable('severity must be critical or warning', 'invalid_query');
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw unprocessable('limit must be an integer between 1 and 100', 'invalid_query');
  const after = decodeSignalCursor(url.searchParams.get('cursor'));
  if (after === null) throw unprocessable('invalid cursor', 'invalid_query');
  return { state: rawState as SignalState | 'all', severity: (rawSev ?? undefined) as SignalSeverity | undefined, kind: url.searchParams.get('kind')?.trim() || undefined, limit, after };
}

function parseTrigger(raw: unknown): RunTrigger {
  if (raw === undefined) return 'manual';
  if (typeof raw === 'string' && TRIGGERS.has(raw as RunTrigger)) return raw as RunTrigger;
  throw unprocessable('trigger must be manual or scheduled', 'invalid_trigger');
}

function parseCheckupScope(raw: unknown, hasSignal: (id: string) => boolean): CheckupScope {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw unprocessable('scope must be an object', 'invalid_scope');
  const badKeys = Object.keys(raw).filter((k) => k !== 'checkIds' && k !== 'signalIds');
  if (badKeys.length) throw unprocessable(`Unexpected scope field(s): ${badKeys.join(', ')}`, 'invalid_scope');
  const readIds = (v: unknown, label: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim().length > 0)) throw unprocessable(`${label} must be an array of non-empty strings`, 'invalid_scope');
    return v.map((x) => x.trim());
  };
  const checkIds = readIds(raw.checkIds, 'scope.checkIds');
  const signalIds = readIds(raw.signalIds, 'scope.signalIds');
  if (!checkIds?.length && !signalIds?.length) throw unprocessable('scope must include at least one checkId or signalId', 'invalid_scope');
  const badCheck = checkIds?.find((id) => !isKnownCheckId(id));
  if (badCheck) throw unprocessable(`Unknown check id in scope: ${badCheck}`, 'invalid_scope');
  const badSignal = signalIds?.find((id) => !hasSignal(id));
  if (badSignal) throw unprocessable(`Unknown signal id in scope: ${badSignal}`, 'invalid_scope');
  return { ...(checkIds && { checkIds }), ...(signalIds && { signalIds }) };
}

function parseTargetIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length) throw unprocessable('targetIds must be a non-empty array of unique strings.', 'invalid_target_ids');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || seen.has(item)) throw unprocessable('targetIds must be a non-empty array of unique strings.', 'invalid_target_ids');
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Creates the in-process `/apps/doctor/*` Doctor v2 app with deterministic checks, structured signals, safe cleanup, and checkups. */
export function createDoctorApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'peerFetch' | 'deployment' | 'env' | 'subscribe' | 'emit'>,
  overrides: DoctorAppOverrides = {},
): DoctorApp {
  const settings = checkedSettings<DoctorSettings | undefined>('doctor', ctx.settings, doctorSettingsProblems) ?? {};
  const now = overrides.now ?? Date.now;
  const diskWarnBytes = (settings.diskWarnGb ?? DEFAULT_DISK_WARN_GB) * 1e9;
  const diskFailBytes = (settings.diskFailGb ?? DEFAULT_DISK_FAIL_GB) * 1e9;
  const staleWorkdirDays = settings.staleWorkdirDays ?? DEFAULT_STALE_WORKDIR_DAYS;
  const signalExpireMs = (settings.signalExpireDays ?? DEFAULT_SIGNAL_EXPIRE_DAYS) * 86_400_000;
  const dataDir = overrides.dataDir ?? ctx.env.QUACK_DATA_DIR ?? (ctx.dbPath !== ':memory:' ? dirname(ctx.dbPath) : undefined);

  const db = openDoctorDb(ctx.dbPath);
  db.recoverStaleRuns(now());
  const cleanupMgr = createCleanupManager({ dataDir, fs: overrides.storageFs, now, ttlMs: overrides.cleanupPreviewTtlMs });

  let activeRun: Run | undefined;
  let activeCleanup: CleanupJob | undefined;
  let cleanupClaimed = false;
  let inflightPreviewScan: Promise<StorageBreakdown> | undefined;
  const runTasks = new Set<Promise<void>>();
  let startupTimer: unknown;
  let stopped = false;

  const makeCheckCtx = (): CheckContext => ({
    distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, peerFetch: ctx.peerFetch, probeFetch: overrides.probeFetch ?? fetch,
    dockerPing: overrides.dockerPing, egressProbe: overrides.egressProbe, deployment: ctx.deployment, env: ctx.env,
    dataDir, storageFs: overrides.storageFs, diskWarnBytes, diskFailBytes, staleWorkdirDays, now,
    checkTimeoutMs: overrides.checkTimeoutMs, setTimer: overrides.setTimer, clearTimer: overrides.clearTimer,
  });

  function buildSnapshot(): HealthSnapshot | undefined {
    const stored = db.getLatestSnapshot();
    if (!stored) return undefined;
    const activeSignals = db.listActiveSignals(now(), signalExpireMs);
    const { overallStatus, counts } = deriveHealth(stored.checks, activeSignals);
    const activeRunView: ActiveRun | undefined = activeRun
      ? { id: activeRun.id, status: activeRun.status as 'queued' | 'running', trigger: activeRun.trigger, startedAt: activeRun.startedAt } : undefined;
    const activeCheckup = checkups.getActive();
    const activeCleanupView: ActiveCleanup | undefined = activeCleanup
      ? {
        id: activeCleanup.id, previewId: activeCleanup.previewId, checkId: activeCleanup.checkId,
        status: activeCleanup.status as 'queued' | 'running', totalTargets: activeCleanup.totalTargets,
        completedTargets: activeCleanup.completedTargets, totalBytes: activeCleanup.totalBytes,
        reclaimedBytes: activeCleanup.reclaimedBytes, startedAt: activeCleanup.startedAt,
      } : undefined;
    return {
      snapshotId: stored.snapshotId, ...(stored.runId && { runId: stored.runId }), checkedAt: stored.checkedAt,
      overallStatus, counts, checks: stored.checks, activeSignals,
      ...(activeRunView && { activeRun: activeRunView }), ...(activeCheckup && { activeCheckup }), ...(activeCleanupView && { activeCleanup: activeCleanupView }),
    };
  }

  function mergePreservedDiagnoses(nextChecks: CheckItem[], prevChecks: readonly CheckItem[]): CheckItem[] {
    const prevById = new Map(prevChecks.map((c) => [c.id, c]));
    return nextChecks.map((ch) => {
      if (ch.status !== 'failing' && ch.status !== 'warning') return ch;
      const prev = prevById.get(ch.id);
      return prev?.diagnosis ? { ...ch, diagnosis: prev.diagnosis } : ch;
    });
  }

  function commitChecksSnapshot(checks: CheckItem[], runId?: string): HealthSnapshot {
    const nowMs = now();
    for (const ch of checks) if (ch.status === 'passing') db.resolveSignalsForCheck(ch.id, nowMs);
    const { overallStatus, counts } = deriveHealth(checks, db.listActiveSignals(nowMs, signalExpireMs));
    db.saveSnapshot({ snapshotId: `snap_${randomUUID().slice(0, 12)}`, runId, checkedAt: new Date(nowMs).toISOString(), overallStatus, counts, checks }, nowMs);
    return buildSnapshot()!;
  }

  function replaceCheckInSnapshot(updated: CheckItem): RetestResult {
    const nowMs = now();
    const prev = db.getLatestSnapshot();
    const prevCheck = prev?.checks.find((c) => c.id === updated.id);
    const withDiag = (updated.status === 'failing' || updated.status === 'warning') && prevCheck?.diagnosis ? { ...updated, diagnosis: prevCheck.diagnosis } : updated;
    if (withDiag.status === 'passing') db.resolveSignalsForCheck(withDiag.id, nowMs);
    const checks = prev
      ? prev.checks.some((c) => c.id === withDiag.id) ? prev.checks.map((c) => (c.id === withDiag.id ? withDiag : c)) : [...prev.checks, withDiag]
      : [withDiag];
    const snap = commitChecksSnapshot(checks, prev?.runId);
    return { check: withDiag, overallStatus: snap.overallStatus, counts: snap.counts, checkedAt: snap.checkedAt, snapshotId: snap.snapshotId };
  }

  const attachDiagnosisToCheck = (checkId: string, diagnosis: Diagnosis) => {
    const prev = db.getLatestSnapshot();
    if (prev) db.saveSnapshot({ ...prev, checks: prev.checks.map((c) => (c.id === checkId ? { ...c, diagnosis } : c)) }, now());
  };

  const checkups = createCheckupManager({
    db, distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, now,
    getChecks: () => db.getLatestSnapshot()?.checks ?? [],
    getActiveSignals: () => db.listActiveSignals(now(), signalExpireMs),
    attachDiagnosisToCheck, executeCheckup: overrides.executeCheckup,
  });

  function recordSignal(input: SignalRecordInput) {
    const res = db.recordSignal(input, now());
    if (res.revivedOrNew && res.signal.severity === 'critical' && ctx.emit) {
      const s = res.signal;
      ctx.emit({
        id: `doctor:signal:${s.id}:${now()}`, type: 'doctor.signal', at: now(),
        data: { signalId: s.id, fingerprint: s.fingerprint, kind: s.kind, severity: s.severity, title: s.title, source: s.source, occurrenceCount: s.occurrenceCount },
      });
    }
    return res;
  }

  const unsubscribe = ctx.subscribe((session, event) => {
    if (event.type === 'run.ended') {
      checkups.onSessionRunEnded(session, isPlainObject(event.data) && typeof event.data.outcome === 'string' ? event.data.outcome : undefined);
      return;
    }
    const signalInput = extractStructuredSignal(event);
    if (signalInput) recordSignal(signalInput);
  });

  async function executeFullRun(run: Run): Promise<{ ok: true; snapshot: HealthSnapshot } | { ok: false; error: string }> {
    try {
      const prev = db.getLatestSnapshot();
      const rawChecks = await (overrides.runAllChecksOverride ? overrides.runAllChecksOverride(makeCheckCtx()) : runAllChecks(makeCheckCtx()));
      const snap = commitChecksSnapshot(prev ? mergePreservedDiagnoses(rawChecks, prev.checks) : rawChecks, run.id);
      run.status = 'completed';
      run.snapshotId = snap.snapshotId;
      return { ok: true, snapshot: snap };
    } catch (err) {
      // Failed run never clobbers the last good canonical snapshot.
      run.status = 'failed';
      run.error = (err instanceof Error ? err.message : String(err)).slice(0, 240);
      return { ok: false, error: run.error };
    } finally {
      run.completedAt = new Date(now()).toISOString();
      db.saveRun(run);
      if (activeRun?.id === run.id) activeRun = undefined;
    }
  }

  function startFullRun(trigger: RunTrigger): { ok: true; run: Run } | { ok: false; activeRunId: string } {
    if (activeRun) return { ok: false, activeRunId: activeRun.id };
    const run: Run = { id: `run_${randomUUID().slice(0, 12)}`, status: 'running', trigger, startedAt: new Date(now()).toISOString() };
    activeRun = run;
    db.saveRun(run);
    const task = executeFullRun(run).then(() => undefined);
    runTasks.add(task);
    void task.finally(() => { runTasks.delete(task); });
    return { ok: true, run: { ...run } };
  }

  async function runChecksSync(checkId?: string): Promise<HealthSnapshot | RetestResult | { error: string } | undefined> {
    if (activeRun) return { error: 'A full check run is already in progress.' };
    if (checkId) { const ch = await runSingleCheck(checkId, makeCheckCtx()); return ch ? replaceCheckInSnapshot(ch) : undefined; }
    const run: Run = { id: `run_${randomUUID().slice(0, 12)}`, status: 'running', trigger: 'manual', startedAt: new Date(now()).toISOString() };
    activeRun = run;
    db.saveRun(run);
    const outcome = await executeFullRun(run);
    return outcome.ok ? outcome.snapshot : { error: outcome.error };
  }

  const listSignalsEncoded = (opts: Parameters<typeof db.listSignalsPage>[0]) => {
    const page = db.listSignalsPage(opts, now(), signalExpireMs);
    return { items: page.items, nextCursor: page.nextCursor ? signalsCursor.encode(JSON.stringify([page.nextCursor.lastSeenAt, page.nextCursor.id])) : null };
  };

  const mcp = createMcpHandler({
    name: 'quack-doctor', version: '2.0.0',
    tools: doctorMcpTools({
      getStatus: buildSnapshot, runChecks: runChecksSync, listSignals: listSignalsEncoded,
      dismissSignal: (id, note) => {
        const res = db.dismissSignal(id, note ?? null, now());
        if (res.outcome === 'not_found') return { ok: false, detail: `Signal not found: ${id}` };
        if (res.outcome === 'resolved') return { ok: false, detail: `Signal ${id} is already resolved and cannot be dismissed.` };
        return { ok: true, detail: `Dismissed signal ${id}.` };
      },
      recordDiagnosis: (input) => checkups.recordDiagnosis(input),
    }),
  });

  function scanReclaimableCoalesced(): Promise<StorageBreakdown> {
    if (inflightPreviewScan) return inflightPreviewScan;
    const scan = (async () => scanStorage({
      dataDir, fs: overrides.storageFs, activeSessionKeys: await getActiveSessionKeys(makeCheckCtx()),
      staleDays: staleWorkdirDays, nowMs: now(), reclaimableOnly: true,
    }))();
    inflightPreviewScan = scan;
    const clear = () => { if (inflightPreviewScan === scan) inflightPreviewScan = undefined; };
    void scan.then(clear, clear);
    return scan;
  }

  async function executeCleanupLoop(job: CleanupJob, targets: readonly CleanupTarget[]): Promise<void> {
    const processed = new Set([...job.deleted.map((t) => t.id), ...(job.failed ?? []).map((f) => f.id)]);
    const remaining = targets.filter((t) => !processed.has(t.id));
    for (let i = 0; i < remaining.length; i += CLEANUP_CHUNK_SIZE) {
      if (stopped) return;
      const activeSessions = await getActiveSessionKeys(makeCheckCtx());
      if (stopped) return;
      const res = await cleanupMgr.deleteTargetsChunk(remaining.slice(i, i + CLEANUP_CHUNK_SIZE), activeSessions);
      job.deleted.push(...res.deleted);
      if (res.failed.length) job.failed = [...(job.failed ?? []), ...res.failed];
      job.completedTargets = job.deleted.length + (job.failed?.length ?? 0);
      job.reclaimedBytes += res.bytesReclaimed;
      if (!stopped) db.saveCleanupJob(job, targets);
    }
    if (stopped) return;
    const refreshed = await runSingleCheck('runtime.disk', makeCheckCtx());
    if (stopped) return;
    const updated = refreshed ? replaceCheckInSnapshot(refreshed) : undefined;
    job.status = 'completed';
    job.completedAt = new Date(now()).toISOString();
    if (updated) Object.assign(job, { check: updated.check, overallStatus: updated.overallStatus, counts: updated.counts, checkedAt: updated.checkedAt, snapshotId: updated.snapshotId });
    db.saveCleanupJob(job, targets);
  }

  function runCleanupJob(initialJob: CleanupJob, targets: readonly CleanupTarget[]): void {
    const job: CleanupJob = { ...initialJob, status: 'running', deleted: [...initialJob.deleted], ...(initialJob.failed && { failed: [...initialJob.failed] }) };
    activeCleanup = job;
    db.saveCleanupJob(job, targets);
    const task = executeCleanupLoop(job, targets).catch((err) => {
      if (stopped) return;
      Object.assign(job, { status: 'failed', completedAt: new Date(now()).toISOString(), error: err instanceof Error ? err.message : String(err) });
      db.saveCleanupJob(job, targets);
    }).finally(() => {
      if (activeCleanup?.id === job.id) activeCleanup = undefined;
      runTasks.delete(task);
      if (!stopped) resumePendingCleanups();
    });
    runTasks.add(task);
  }

  function resumePendingCleanups(): void {
    if (stopped || activeCleanup || cleanupClaimed) return;
    const next = db.listIncompleteCleanupJobs()[0];
    if (next) runCleanupJob(next.job, next.targets);
  }

  async function handleCleanupConfirm(previewId: string, req: IncomingMessage, res: ServerResponse) {
    const targetIds = parseTargetIds((await readBody(req, ALLOWED_KEYS.confirm, false)).targetIds);
    if (activeCleanup || cleanupClaimed) {
      throw new HttpError(409, 'A storage cleanup is already in progress.', { code: 'cleanup_in_progress', ...(activeCleanup && { activeJobId: activeCleanup.id }) });
    }
    cleanupClaimed = true;
    try {
      const prepared = await cleanupMgr.prepareConfirm(previewId, targetIds, await getActiveSessionKeys(makeCheckCtx()));
      if (!prepared.ok) throw new HttpError(prepared.status, prepared.detail, { code: prepared.code });
      const job: CleanupJob = {
        id: `clnj_${randomUUID().slice(0, 12)}`, previewId, checkId: prepared.checkId, status: 'running',
        totalTargets: prepared.selected.length, completedTargets: 0,
        totalBytes: prepared.selected.reduce((sum, t) => sum + t.bytes, 0), reclaimedBytes: 0,
        deleted: [], startedAt: new Date(now()).toISOString(),
      };
      runCleanupJob(job, prepared.selected);
      res.setHeader('location', `/apps/doctor/cleanups/jobs/${encodeURIComponent(job.id)}`);
      http.send(res, 202, job);
    } finally {
      cleanupClaimed = false;
    }
  }

  const getOr404 = (val: unknown, detail: string, code: string, res: ServerResponse) => {
    if (!val) throw notFound(detail, code);
    http.send(res, 200, val);
  };

  type ParamRoute = { re: RegExp; method: 'GET' | 'POST'; notFound: [string, string]; run: (id: string, req: IncomingMessage, res: ServerResponse) => void | Promise<void> };
  const paramRoutes: readonly ParamRoute[] = [
    { re: /^\/runs\/([^/]+)$/, method: 'GET', notFound: ['Run not found.', 'run_not_found'], run: (id, _req, res) => getOr404(db.getRun(id), 'Run not found.', 'run_not_found', res) },
    {
      re: /^\/checks\/([^/]+)\/retest$/, method: 'POST', notFound: ['Check not found.', 'check_not_found'],
      run: async (id, _req, res) => {
        if (!isKnownCheckId(id)) throw notFound(`Unknown check: ${id}`, 'check_not_found');
        if (activeRun) throw new HttpError(409, 'A full check run is already in progress.', { code: 'run_in_progress', activeRunId: activeRun.id });
        const checked = await runSingleCheck(id, makeCheckCtx());
        if (!checked) throw notFound(`Unknown check: ${id}`, 'check_not_found');
        http.send(res, 200, replaceCheckInSnapshot(checked));
      },
    },
    {
      re: /^\/signals\/([^/]+)\/dismiss$/, method: 'POST', notFound: ['Signal not found.', 'signal_not_found'],
      run: async (id, req, res) => {
        const body = await readBody(req, ALLOWED_KEYS.dismiss);
        if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) throw unprocessable('note must be a string of at most 500 characters', 'invalid_note');
        const outcome = db.dismissSignal(id, typeof body.note === 'string' ? body.note.trim() || null : null, now());
        if (outcome.outcome === 'not_found') throw notFound(`Signal not found: ${id}`, 'signal_not_found');
        if (outcome.outcome === 'resolved') throw conflict('Signal is already resolved and cannot be dismissed.', 'signal_resolved');
        const snap = buildSnapshot();
        const { overallStatus, counts } = snap ?? deriveHealth([], db.listActiveSignals(now(), signalExpireMs));
        http.send(res, 200, { signal: outcome.signal, overallStatus, counts, ...(snap && { checkedAt: snap.checkedAt, snapshotId: snap.snapshotId }) });
      },
    },
    { re: /^\/signals\/([^/]+)$/, method: 'GET', notFound: ['Signal not found.', 'signal_not_found'], run: (id, _req, res) => getOr404(db.getSignal(id), 'Signal not found.', 'signal_not_found', res) },
    { re: /^\/cleanups\/jobs\/([^/]+)$/, method: 'GET', notFound: ['Cleanup job not found.', 'cleanup_job_not_found'], run: (id, _req, res) => getOr404(db.getCleanupJob(id), 'Cleanup job not found.', 'cleanup_job_not_found', res) },
    { re: /^\/cleanups\/([^/]+)\/confirm$/, method: 'POST', notFound: ['Cleanup preview not found.', 'preview_not_found'], run: handleCleanupConfirm },
    { re: /^\/checkups\/([^/]+)$/, method: 'GET', notFound: ['Checkup not found.', 'checkup_not_found'], run: (id, _req, res) => getOr404(checkups.get(id), 'Checkup not found.', 'checkup_not_found', res) },
  ];

  const staticRoutes: Record<string, { method: 'GET' | 'POST'; run: (url: URL, req: IncomingMessage, res: ServerResponse) => void | Promise<void> }> = {
    '/status': {
      method: 'GET',
      run: (_u, _r, res) => {
        const snap = buildSnapshot();
        if (!snap) throw new HttpError(503, 'No completed health snapshot is available yet.', { code: 'no_snapshot' });
        http.send(res, 200, snap);
      },
    },
    '/runs': {
      method: 'POST',
      run: async (_u, req, res) => {
        const started = startFullRun(parseTrigger((await readBody(req, ALLOWED_KEYS.run)).trigger));
        if (!started.ok) throw new HttpError(409, 'A full check run is already in progress.', { code: 'run_in_progress', activeRunId: started.activeRunId });
        res.setHeader('location', `/apps/doctor/runs/${encodeURIComponent(started.run.id)}`);
        http.send(res, 202, started.run);
      },
    },
    '/signals': { method: 'GET', run: (url, _r, res) => http.send(res, 200, listSignalsEncoded(parseSignalQuery(url))) },
    '/cleanups/preview': {
      method: 'POST',
      run: async (_u, req, res) => {
        const body = await readBody(req, ALLOWED_KEYS.preview);
        if (body.checkId !== undefined && typeof body.checkId !== 'string') throw unprocessable('checkId must be a string', 'invalid_check_id');
        const checkId = (body.checkId as string | undefined)?.trim() || 'runtime.disk';
        if (!isKnownCheckId(checkId)) throw notFound(`Unknown check: ${checkId}`, 'check_not_found');
        if (checkId !== 'runtime.disk') throw unprocessable(`Cleanup is not supported for check ${checkId}`, 'cleanup_unsupported');
        try {
          http.send(res, 200, await cleanupMgr.createPreview(checkId, await scanReclaimableCoalesced()));
        } catch (err) {
          if (isStorageScanTimeout(err)) throw new HttpError(504, 'Storage scan timed out; try again shortly.', { code: 'scan_timeout' });
          throw err;
        }
      },
    },
    '/checkups': {
      method: 'POST',
      run: async (_u, req, res) => {
        const body = await readBody(req, ALLOWED_KEYS.checkup);
        const started = checkups.start(parseTrigger(body.trigger), parseCheckupScope(body.scope, (id) => Boolean(db.getSignal(id))));
        if (!started.ok) throw new HttpError(409, 'A checkup is already in progress.', { code: 'checkup_in_progress', activeCheckupId: started.activeCheckupId });
        res.setHeader('location', `/apps/doctor/checkups/${encodeURIComponent(started.checkup.id)}`);
        http.send(res, 202, started.checkup);
      },
    },
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://doctor');
      const method = req.method ?? 'GET';
      if (url.pathname === '/mcp') return await mcp(req, res);
      const exact = Object.hasOwn(staticRoutes, url.pathname) ? staticRoutes[url.pathname] : undefined;
      if (exact) return method !== exact.method ? methodNotAllowed(res, exact.method) : await exact.run(url, req, res);
      for (const route of paramRoutes) {
        const m = route.re.exec(url.pathname);
        if (!m) continue;
        if (method !== route.method) return methodNotAllowed(res, route.method);
        const id = safeDecode(m[1]!);
        if (!id) throw notFound(route.notFound[0], route.notFound[1]);
        return await route.run(id, req, res);
      }
      sendProblem(res, 404, 'Not found.', { code: 'not_found' });
    } catch (err) {
      sendError(res, err);
    }
  }

  async function waitIdle(): Promise<void> {
    while (runTasks.size > 0) await Promise.allSettled(runTasks);
    await checkups.waitIdle();
  }

  return {
    handle, recordSignal, waitIdle,
    start() {
      resumePendingCleanups();
      if (stopped || overrides.autoRunOnStart === false || db.getLatestSnapshot()) return;
      const setT = overrides.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
      startupTimer = setT(() => { startupTimer = undefined; if (!stopped && !activeRun) startFullRun('scheduled'); }, overrides.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS);
    },
    async invokeAction(name: string): Promise<TriggerActionResult> {
      if (name === 'run_checks') {
        const s = startFullRun('scheduled');
        return s.ok ? { ok: true, status: 202, data: { runId: s.run.id } } : { ok: false, status: 409, detail: 'A full check run is already in progress.' };
      }
      if (name === 'run_checkup') {
        const s = checkups.start('scheduled', {});
        return s.ok ? { ok: true, status: 202, data: { checkupId: s.checkup.id } } : { ok: false, status: 409, detail: 'A checkup is already in progress.' };
      }
      return { ok: false, status: 404, detail: `Unknown doctor action: ${name}` };
    },
    async stop() {
      stopped = true;
      if (startupTimer !== undefined) {
        (overrides.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(startupTimer);
        startupTimer = undefined;
      }
      unsubscribe();
      await waitIdle();
      db.close();
    },
  };
}
