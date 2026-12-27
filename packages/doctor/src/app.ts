import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import {
  checkedSettings,
  createMcpHandler,
  methodNotAllowed,
  pageCursor,
  safeDecode,
  sendProblem,
  serviceHttp,
  tooLarge,
  type App,
  type AppContext,
  type TriggerActionResult,
} from '@quack/sdk';
import { getActiveSessionKeys, type CheckContext } from './checks-helpers.ts';
import { isKnownCheckId, runAllChecks, runSingleCheck } from './checks.ts';
import { createCheckupManager, type CheckupExecutor } from './checkup.ts';
import { openDoctorDb, type SignalCursor } from './db.ts';
import { extractStructuredSignal } from './signals.ts';
import { createCleanupManager, isStorageScanTimeout, scanStorage, type StorageBreakdown, type StorageFs } from './storage.ts';
import { doctorMcpTools } from './tools.ts';
import {
  deriveHealth,
  isPlainObject,
  type ActiveCleanup,
  type ActiveRun,
  type CheckItem,
  type CheckupScope,
  type CleanupJob,
  type CleanupTarget,
  type Diagnosis,
  type DoctorSettings,
  type HealthSnapshot,
  type RetestResult,
  type Run,
  type RunTrigger,
  type SignalRecordInput,
  type SignalSeverity,
  type SignalState,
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

export function doctorSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) return ['doctor settings must be an object'];
  const probs: string[] = [];
  const checkInt = (key: string, min: number, max: number) => {
    const val = raw[key];
    if (val !== undefined && (!Number.isInteger(val) || (val as number) < min || (val as number) > max)) {
      probs.push(`doctor.${key} must be an integer between ${min} and ${max}`);
    }
  };
  checkInt('diskWarnGb', 1, 1000);
  checkInt('diskFailGb', 1, 2000);
  checkInt('staleWorkdirDays', 1, 365);
  checkInt('signalExpireDays', 1, 90);
  return probs;
}

export type DoctorApp = App & {
  recordSignal(input: SignalRecordInput): ReturnType<ReturnType<typeof openDoctorDb>['recordSignal']>;
  waitIdle(): Promise<void>;
  stop(): Promise<void>;
};

export type DoctorAppOverrides = {
  probeFetch?: typeof fetch;
  dockerPing?: CheckContext['dockerPing'];
  egressProbe?: CheckContext['egressProbe'];
  storageFs?: StorageFs;
  dataDir?: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  autoRunOnStart?: boolean;
  startupDelayMs?: number;
  checkTimeoutMs?: number;
  cleanupPreviewTtlMs?: number;
  executeCheckup?: CheckupExecutor;
  runAllChecksOverride?: (ctx: CheckContext) => Promise<CheckItem[]>;
};

async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { optional?: boolean; allowedKeys?: readonly string[] } = {},
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  try {
    const raw = await http.readBody(req);
    if (!raw.length) {
      if (opts.optional) return { ok: true, value: {} };
      sendProblem(res, 422, 'Request body is required.', { code: 'invalid_body' });
      return { ok: false };
    }
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    if (!isPlainObject(parsed)) {
      sendProblem(res, 422, 'Request body must be a JSON object.', { code: 'invalid_body' });
      return { ok: false };
    }
    if (opts.allowedKeys) {
      const unknown = Object.keys(parsed).filter((k) => !opts.allowedKeys!.includes(k));
      if (unknown.length > 0) {
        sendProblem(res, 422, `Unexpected field(s): ${unknown.join(', ')}`, { code: 'invalid_body' });
        return { ok: false };
      }
    }
    return { ok: true, value: parsed };
  } catch (err) {
    sendProblem(res, tooLarge(err) ? 413 : 422, tooLarge(err) ? 'Request body too large.' : 'Invalid JSON body.');
    return { ok: false };
  }
}

function decodeSignalCursor(raw: string | null): SignalCursor | null | undefined {
  if (raw === null) return undefined;
  if (!raw) return null;
  try {
    const decoded = signalsCursor.decode(raw);
    if (!decoded) return null;
    const tuple = JSON.parse(decoded) as [unknown, unknown];
    const valid = Array.isArray(tuple) && tuple.length === 2 && typeof tuple[0] === 'number' && Number.isFinite(tuple[0]) && typeof tuple[1] === 'string' && tuple[1].length > 0;
    return valid ? { lastSeenAt: tuple[0] as number, id: tuple[1] as string } : null;
  } catch {
    return null;
  }
}

function parseSignalQuery(url: URL) {
  const rawState = url.searchParams.get('state') ?? 'all';
  if (!SIGNAL_STATES.has(rawState as SignalState | 'all')) return 'state must be active, dismissed, resolved, or all';
  const rawSev = url.searchParams.get('severity');
  if (rawSev !== null && !SIGNAL_SEVERITIES.has(rawSev as SignalSeverity)) return 'severity must be critical or warning';
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return 'limit must be an integer between 1 and 100';
  const after = decodeSignalCursor(url.searchParams.get('cursor'));
  if (after === null) return 'invalid cursor';
  const kind = url.searchParams.get('kind')?.trim() || undefined;
  return { state: rawState as SignalState | 'all', severity: (rawSev ?? undefined) as SignalSeverity | undefined, kind, limit, after };
}

function parseTrigger(raw: unknown): RunTrigger | undefined {
  if (raw === undefined) return 'manual';
  return typeof raw === 'string' && TRIGGERS.has(raw as RunTrigger) ? (raw as RunTrigger) : undefined;
}

function parseCheckupScope(raw: unknown, hasSignal: (id: string) => boolean): { ok: true; scope: CheckupScope } | { ok: false; detail: string } {
  if (raw === undefined) return { ok: true, scope: {} };
  if (!isPlainObject(raw)) return { ok: false, detail: 'scope must be an object' };
  const badKeys = Object.keys(raw).filter((k) => k !== 'checkIds' && k !== 'signalIds');
  if (badKeys.length > 0) return { ok: false, detail: `Unexpected scope field(s): ${badKeys.join(', ')}` };
  const readIds = (v: unknown, label: string): string[] | string | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim().length > 0)) return `${label} must be an array of non-empty strings`;
    return v.map((x) => x.trim());
  };
  const checkIds = readIds(raw.checkIds, 'scope.checkIds');
  if (typeof checkIds === 'string') return { ok: false, detail: checkIds };
  const signalIds = readIds(raw.signalIds, 'scope.signalIds');
  if (typeof signalIds === 'string') return { ok: false, detail: signalIds };
  if ((!checkIds || checkIds.length === 0) && (!signalIds || signalIds.length === 0)) {
    return { ok: false, detail: 'scope must include at least one checkId or signalId' };
  }
  const badCheck = checkIds?.find((id) => !isKnownCheckId(id));
  if (badCheck) return { ok: false, detail: `Unknown check id in scope: ${badCheck}` };
  const badSignal = signalIds?.find((id) => !hasSignal(id));
  if (badSignal) return { ok: false, detail: `Unknown signal id in scope: ${badSignal}` };
  return { ok: true, scope: { ...(checkIds && { checkIds }), ...(signalIds && { signalIds }) } };
}

function parseTargetIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || seen.has(item)) return undefined;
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
    distributorUrl: ctx.distributorUrl,
    fetch: ctx.fetch,
    peerFetch: ctx.peerFetch,
    probeFetch: overrides.probeFetch ?? fetch,
    dockerPing: overrides.dockerPing,
    egressProbe: overrides.egressProbe,
    deployment: ctx.deployment,
    env: ctx.env,
    dataDir,
    storageFs: overrides.storageFs,
    diskWarnBytes,
    diskFailBytes,
    staleWorkdirDays,
    now,
    checkTimeoutMs: overrides.checkTimeoutMs,
    setTimer: overrides.setTimer,
    clearTimer: overrides.clearTimer,
  });

  function buildSnapshot(): HealthSnapshot | undefined {
    const stored = db.getLatestSnapshot();
    if (!stored) return undefined;
    const activeSignals = db.listActiveSignals(now(), signalExpireMs);
    const { overallStatus, counts } = deriveHealth(stored.checks, activeSignals);
    const runView: ActiveRun | undefined = activeRun
      ? { id: activeRun.id, status: activeRun.status as 'queued' | 'running', trigger: activeRun.trigger, startedAt: activeRun.startedAt }
      : undefined;
    const checkupView = checkups.getActive();
    const cleanupView: ActiveCleanup | undefined = activeCleanup
      ? {
          id: activeCleanup.id,
          previewId: activeCleanup.previewId,
          checkId: activeCleanup.checkId,
          status: activeCleanup.status as 'queued' | 'running',
          totalTargets: activeCleanup.totalTargets,
          completedTargets: activeCleanup.completedTargets,
          totalBytes: activeCleanup.totalBytes,
          reclaimedBytes: activeCleanup.reclaimedBytes,
          startedAt: activeCleanup.startedAt,
        }
      : undefined;
    return {
      snapshotId: stored.snapshotId,
      ...(stored.runId && { runId: stored.runId }),
      checkedAt: stored.checkedAt,
      overallStatus,
      counts,
      checks: stored.checks,
      activeSignals,
      ...(runView && { activeRun: runView }),
      ...(checkupView && { activeCheckup: checkupView }),
      ...(cleanupView && { activeCleanup: cleanupView }),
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
    for (const ch of checks) {
      if (ch.status === 'passing') db.resolveSignalsForCheck(ch.id, nowMs);
    }
    const activeSignals = db.listActiveSignals(nowMs, signalExpireMs);
    const { overallStatus, counts } = deriveHealth(checks, activeSignals);
    const checkedAt = new Date(nowMs).toISOString();
    const snapshotId = `snap_${randomUUID().slice(0, 12)}`;
    db.saveSnapshot({ snapshotId, runId, checkedAt, overallStatus, counts, checks }, nowMs);
    return buildSnapshot()!;
  }

  function replaceCheckInSnapshot(updated: CheckItem): RetestResult {
    const nowMs = now();
    const prev = db.getLatestSnapshot();
    const prevCheck = prev?.checks.find((c) => c.id === updated.id);
    const withDiag = (updated.status === 'failing' || updated.status === 'warning') && prevCheck?.diagnosis
      ? { ...updated, diagnosis: prevCheck.diagnosis }
      : updated;
    if (withDiag.status === 'passing') db.resolveSignalsForCheck(withDiag.id, nowMs);
    const checks = prev
      ? prev.checks.some((c) => c.id === withDiag.id)
        ? prev.checks.map((c) => (c.id === withDiag.id ? withDiag : c))
        : [...prev.checks, withDiag]
      : [withDiag];
    const snap = commitChecksSnapshot(checks, prev?.runId);
    return {
      check: withDiag,
      overallStatus: snap.overallStatus,
      counts: snap.counts,
      checkedAt: snap.checkedAt,
      snapshotId: snap.snapshotId,
    };
  }

  function attachDiagnosisToCheck(checkId: string, diagnosis: Diagnosis): void {
    const prev = db.getLatestSnapshot();
    if (!prev) return;
    const checks = prev.checks.map((c) => (c.id === checkId ? { ...c, diagnosis } : c));
    db.saveSnapshot({ ...prev, checks }, now());
  }

  const checkups = createCheckupManager({
    db,
    distributorUrl: ctx.distributorUrl,
    fetch: ctx.fetch,
    now,
    getChecks: () => db.getLatestSnapshot()?.checks ?? [],
    getActiveSignals: () => db.listActiveSignals(now(), signalExpireMs),
    attachDiagnosisToCheck,
    executeCheckup: overrides.executeCheckup,
  });

  function recordSignal(input: SignalRecordInput) {
    const res = db.recordSignal(input, now());
    if (res.revivedOrNew && res.signal.severity === 'critical' && ctx.emit) {
      ctx.emit({
        id: `doctor:signal:${res.signal.id}:${now()}`,
        type: 'doctor.signal',
        at: now(),
        data: {
          signalId: res.signal.id,
          fingerprint: res.signal.fingerprint,
          kind: res.signal.kind,
          severity: res.signal.severity,
          title: res.signal.title,
          source: res.signal.source,
          occurrenceCount: res.signal.occurrenceCount,
        },
      });
    }
    return res;
  }

  const unsubscribe = ctx.subscribe((session, event) => {
    if (event.type === 'run.ended') {
      const outcome = isPlainObject(event.data) && typeof event.data.outcome === 'string' ? event.data.outcome : undefined;
      checkups.onSessionRunEnded(session, outcome);
      return;
    }
    const signalInput = extractStructuredSignal(event);
    if (signalInput) recordSignal(signalInput);
  });

  async function executeFullRun(run: Run): Promise<{ ok: true; snapshot: HealthSnapshot } | { ok: false; error: string }> {
    try {
      const prev = db.getLatestSnapshot();
      const rawChecks = await (overrides.runAllChecksOverride ? overrides.runAllChecksOverride(makeCheckCtx()) : runAllChecks(makeCheckCtx()));
      const checks = prev ? mergePreservedDiagnoses(rawChecks, prev.checks) : rawChecks;
      const snap = commitChecksSnapshot(checks, run.id);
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
    if (checkId) {
      const ch = await runSingleCheck(checkId, makeCheckCtx());
      return ch ? replaceCheckInSnapshot(ch) : undefined;
    }
    const run: Run = { id: `run_${randomUUID().slice(0, 12)}`, status: 'running', trigger: 'manual', startedAt: new Date(now()).toISOString() };
    activeRun = run;
    db.saveRun(run);
    const outcome = await executeFullRun(run);
    return outcome.ok ? outcome.snapshot : { error: outcome.error };
  }

  const mcp = createMcpHandler({
    name: 'quack-doctor',
    version: '2.0.0',
    tools: doctorMcpTools({
      getStatus: buildSnapshot,
      runChecks: runChecksSync,
      listSignals: (opts) => {
        const page = db.listSignalsPage(opts, now(), signalExpireMs);
        const nextCursor = page.nextCursor ? signalsCursor.encode(JSON.stringify([page.nextCursor.lastSeenAt, page.nextCursor.id])) : null;
        return { items: page.items, nextCursor };
      },
      dismissSignal: (id, note) => {
        const res = db.dismissSignal(id, note ?? null, now());
        if (res.outcome === 'not_found') return { ok: false, detail: `Signal not found: ${id}` };
        if (res.outcome === 'resolved') return { ok: false, detail: `Signal ${id} is already resolved and cannot be dismissed.` };
        return { ok: true, detail: `Dismissed signal ${id}.` };
      },
      recordDiagnosis: (input) => checkups.recordDiagnosis(input),
    }),
  });

  async function handlePostRuns(req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, { optional: true, allowedKeys: ['trigger'] });
    if (!parsed.ok) return;
    const trigger = parseTrigger(parsed.value.trigger);
    if (!trigger) return sendProblem(res, 422, 'trigger must be manual or scheduled', { code: 'invalid_trigger' });
    const started = startFullRun(trigger);
    if (!started.ok) return sendProblem(res, 409, 'A full check run is already in progress.', { code: 'run_in_progress', activeRunId: started.activeRunId });
    res.setHeader('location', `/apps/doctor/runs/${encodeURIComponent(started.run.id)}`);
    http.send(res, 202, started.run);
  }

  async function handleRetestCheck(checkId: string, res: ServerResponse) {
    if (!isKnownCheckId(checkId)) return sendProblem(res, 404, `Unknown check: ${checkId}`, { code: 'check_not_found' });
    if (activeRun) return sendProblem(res, 409, 'A full check run is already in progress.', { code: 'run_in_progress', activeRunId: activeRun.id });
    const checked = await runSingleCheck(checkId, makeCheckCtx());
    if (!checked) return sendProblem(res, 404, `Unknown check: ${checkId}`, { code: 'check_not_found' });
    http.send(res, 200, replaceCheckInSnapshot(checked));
  }

  function handleListSignals(url: URL, res: ServerResponse) {
    const parsed = parseSignalQuery(url);
    if (typeof parsed === 'string') return sendProblem(res, 422, parsed, { code: 'invalid_query' });
    const page = db.listSignalsPage(parsed, now(), signalExpireMs);
    const nextCursor = page.nextCursor ? signalsCursor.encode(JSON.stringify([page.nextCursor.lastSeenAt, page.nextCursor.id])) : null;
    http.send(res, 200, { items: page.items, nextCursor });
  }

  async function handleDismissSignal(signalId: string, req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, { optional: true, allowedKeys: ['note'] });
    if (!parsed.ok) return;
    if (parsed.value.note !== undefined && (typeof parsed.value.note !== 'string' || parsed.value.note.length > 500)) {
      return sendProblem(res, 422, 'note must be a string of at most 500 characters', { code: 'invalid_note' });
    }
    const note = typeof parsed.value.note === 'string' ? parsed.value.note.trim() || null : null;
    const outcome = db.dismissSignal(signalId, note, now());
    if (outcome.outcome === 'not_found') return sendProblem(res, 404, `Signal not found: ${signalId}`, { code: 'signal_not_found' });
    if (outcome.outcome === 'resolved') return sendProblem(res, 409, 'Signal is already resolved and cannot be dismissed.', { code: 'signal_resolved' });
    const snap = buildSnapshot();
    const { overallStatus, counts } = snap
      ? { overallStatus: snap.overallStatus, counts: snap.counts }
      : deriveHealth([], db.listActiveSignals(now(), signalExpireMs));
    http.send(res, 200, {
      signal: outcome.signal,
      overallStatus,
      counts,
      ...(snap && { checkedAt: snap.checkedAt, snapshotId: snap.snapshotId }),
    });
  }

  function scanReclaimableCoalesced(): Promise<StorageBreakdown> {
    if (inflightPreviewScan) return inflightPreviewScan;
    const scan = (async () => {
      const checkCtx = makeCheckCtx();
      const activeSessions = await getActiveSessionKeys(checkCtx);
      return scanStorage({
        dataDir,
        fs: overrides.storageFs,
        activeSessionKeys: activeSessions,
        staleDays: staleWorkdirDays,
        nowMs: now(),
        reclaimableOnly: true,
      });
    })();
    inflightPreviewScan = scan;
    const clear = () => { if (inflightPreviewScan === scan) inflightPreviewScan = undefined; };
    void scan.then(clear, clear);
    return scan;
  }

  async function handleCleanupPreview(req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, { optional: true, allowedKeys: ['checkId'] });
    if (!parsed.ok) return;
    if (parsed.value.checkId !== undefined && typeof parsed.value.checkId !== 'string') {
      return sendProblem(res, 422, 'checkId must be a string', { code: 'invalid_check_id' });
    }
    const checkId = (parsed.value.checkId as string | undefined)?.trim() || 'runtime.disk';
    if (!isKnownCheckId(checkId)) return sendProblem(res, 404, `Unknown check: ${checkId}`, { code: 'check_not_found' });
    if (checkId !== 'runtime.disk') return sendProblem(res, 422, `Cleanup is not supported for check ${checkId}`, { code: 'cleanup_unsupported' });
    try {
      const breakdown = await scanReclaimableCoalesced();
      const preview = await cleanupMgr.createPreview(checkId, breakdown);
      http.send(res, 200, preview);
    } catch (err) {
      if (isStorageScanTimeout(err)) {
        return sendProblem(res, 504, 'Storage scan timed out; try again shortly.', { code: 'scan_timeout' });
      }
      throw err;
    }
  }

  async function executeCleanupLoop(job: CleanupJob, targets: readonly CleanupTarget[]): Promise<void> {
    const processed = new Set<string>([
      ...job.deleted.map((t) => t.id),
      ...(job.failed ?? []).map((f) => f.id),
    ]);
    const remaining = targets.filter((t) => !processed.has(t.id));
    for (let i = 0; i < remaining.length; i += CLEANUP_CHUNK_SIZE) {
      if (stopped) return;
      const chunk = remaining.slice(i, i + CLEANUP_CHUNK_SIZE);
      const activeSessions = await getActiveSessionKeys(makeCheckCtx());
      if (stopped) return;
      const res = await cleanupMgr.deleteTargetsChunk(chunk, activeSessions);
      job.deleted.push(...res.deleted);
      if (res.failed.length > 0) job.failed = [...(job.failed ?? []), ...res.failed];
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
    if (updated) {
      job.check = updated.check;
      job.overallStatus = updated.overallStatus;
      job.counts = updated.counts;
      job.checkedAt = updated.checkedAt;
      job.snapshotId = updated.snapshotId;
    }
    db.saveCleanupJob(job, targets);
  }

  function runCleanupJob(initialJob: CleanupJob, targets: readonly CleanupTarget[]): void {
    const job: CleanupJob = {
      ...initialJob,
      status: 'running',
      deleted: [...initialJob.deleted],
      ...(initialJob.failed && { failed: [...initialJob.failed] }),
    };
    activeCleanup = job;
    db.saveCleanupJob(job, targets);
    const task = executeCleanupLoop(job, targets)
      .catch((err) => {
        if (stopped) return;
        job.status = 'failed';
        job.completedAt = new Date(now()).toISOString();
        job.error = err instanceof Error ? err.message : String(err);
        db.saveCleanupJob(job, targets);
      })
      .finally(() => {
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
    const parsed = await readJsonBody(req, res, { optional: false, allowedKeys: ['targetIds'] });
    if (!parsed.ok) return;
    const targetIds = parseTargetIds(parsed.value.targetIds);
    if (!targetIds) return sendProblem(res, 422, 'targetIds must be a non-empty array of unique strings.', { code: 'invalid_target_ids' });
    if (activeCleanup || cleanupClaimed) {
      return sendProblem(res, 409, 'A storage cleanup is already in progress.', {
        code: 'cleanup_in_progress',
        ...(activeCleanup && { activeJobId: activeCleanup.id }),
      });
    }
    cleanupClaimed = true;
    try {
      const checkCtx = makeCheckCtx();
      const activeSessions = await getActiveSessionKeys(checkCtx);
      const prepared = await cleanupMgr.prepareConfirm(previewId, targetIds, activeSessions);
      if (!prepared.ok) return sendProblem(res, prepared.status, prepared.detail, { code: prepared.code });
      const job: CleanupJob = {
        id: `clnj_${randomUUID().slice(0, 12)}`,
        previewId,
        checkId: prepared.checkId,
        status: 'running',
        totalTargets: prepared.selected.length,
        completedTargets: 0,
        totalBytes: prepared.selected.reduce((sum, t) => sum + t.bytes, 0),
        reclaimedBytes: 0,
        deleted: [],
        startedAt: new Date(now()).toISOString(),
      };
      runCleanupJob(job, prepared.selected);
      res.setHeader('location', `/apps/doctor/cleanups/jobs/${encodeURIComponent(job.id)}`);
      http.send(res, 202, job);
    } finally {
      cleanupClaimed = false;
    }
  }

  async function handlePostCheckups(req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, { optional: true, allowedKeys: ['trigger', 'scope'] });
    if (!parsed.ok) return;
    const trigger = parseTrigger(parsed.value.trigger);
    if (!trigger) return sendProblem(res, 422, 'trigger must be manual or scheduled', { code: 'invalid_trigger' });
    const scopeRes = parseCheckupScope(parsed.value.scope, (id) => Boolean(db.getSignal(id)));
    if (!scopeRes.ok) return sendProblem(res, 422, scopeRes.detail, { code: 'invalid_scope' });
    const started = checkups.start(trigger, scopeRes.scope);
    if (!started.ok) return sendProblem(res, 409, 'A checkup is already in progress.', { code: 'checkup_in_progress', activeCheckupId: started.activeCheckupId });
    res.setHeader('location', `/apps/doctor/checkups/${encodeURIComponent(started.checkup.id)}`);
    http.send(res, 202, started.checkup);
  }

  type ParamRoute = {
    re: RegExp;
    method: 'GET' | 'POST';
    notFound: { detail: string; code: string };
    run: (id: string, req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  };

  const paramRoutes: readonly ParamRoute[] = [
    {
      re: /^\/runs\/([^/]+)$/,
      method: 'GET',
      notFound: { detail: 'Run not found.', code: 'run_not_found' },
      run: (id, _req, res) => {
        const run = db.getRun(id);
        return run ? http.send(res, 200, run) : sendProblem(res, 404, 'Run not found.', { code: 'run_not_found' });
      },
    },
    {
      re: /^\/checks\/([^/]+)\/retest$/,
      method: 'POST',
      notFound: { detail: 'Check not found.', code: 'check_not_found' },
      run: (id, _req, res) => handleRetestCheck(id, res),
    },
    {
      re: /^\/signals\/([^/]+)\/dismiss$/,
      method: 'POST',
      notFound: { detail: 'Signal not found.', code: 'signal_not_found' },
      run: (id, req, res) => handleDismissSignal(id, req, res),
    },
    {
      re: /^\/signals\/([^/]+)$/,
      method: 'GET',
      notFound: { detail: 'Signal not found.', code: 'signal_not_found' },
      run: (id, _req, res) => {
        const sig = db.getSignal(id);
        return sig ? http.send(res, 200, sig) : sendProblem(res, 404, 'Signal not found.', { code: 'signal_not_found' });
      },
    },
    {
      re: /^\/cleanups\/jobs\/([^/]+)$/,
      method: 'GET',
      notFound: { detail: 'Cleanup job not found.', code: 'cleanup_job_not_found' },
      run: (id, _req, res) => {
        const job = db.getCleanupJob(id);
        return job ? http.send(res, 200, job) : sendProblem(res, 404, 'Cleanup job not found.', { code: 'cleanup_job_not_found' });
      },
    },
    {
      re: /^\/cleanups\/([^/]+)\/confirm$/,
      method: 'POST',
      notFound: { detail: 'Cleanup preview not found.', code: 'preview_not_found' },
      run: (id, req, res) => handleCleanupConfirm(id, req, res),
    },
    {
      re: /^\/checkups\/([^/]+)$/,
      method: 'GET',
      notFound: { detail: 'Checkup not found.', code: 'checkup_not_found' },
      run: (id, _req, res) => {
        const chk = checkups.get(id);
        return chk ? http.send(res, 200, chk) : sendProblem(res, 404, 'Checkup not found.', { code: 'checkup_not_found' });
      },
    },
  ];

  async function dispatchParameterized(pathname: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    for (const route of paramRoutes) {
      const m = route.re.exec(pathname);
      if (!m) continue;
      if (method !== route.method) return methodNotAllowed(res, route.method), true;
      const id = safeDecode(m[1]!);
      if (!id) return sendProblem(res, 404, route.notFound.detail, { code: route.notFound.code }), true;
      await route.run(id, req, res);
      return true;
    }
    return false;
  }

  const staticRoutes: Record<string, { method: 'GET' | 'POST'; run: (url: URL, req: IncomingMessage, res: ServerResponse) => void | Promise<void> }> = {
    '/status': {
      method: 'GET',
      run: (_url, _req, res) => {
        const snap = buildSnapshot();
        if (snap) http.send(res, 200, snap);
        else sendProblem(res, 503, 'No completed health snapshot is available yet.', { code: 'no_snapshot' });
      },
    },
    '/runs': { method: 'POST', run: (_url, req, res) => handlePostRuns(req, res) },
    '/signals': { method: 'GET', run: (url, _req, res) => handleListSignals(url, res) },
    '/cleanups/preview': { method: 'POST', run: (_url, req, res) => handleCleanupPreview(req, res) },
    '/checkups': { method: 'POST', run: (_url, req, res) => handlePostCheckups(req, res) },
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://doctor');
    const method = req.method ?? 'GET';
    if (url.pathname === '/mcp') return mcp(req, res);
    const exact = Object.hasOwn(staticRoutes, url.pathname) ? staticRoutes[url.pathname] : undefined;
    if (exact) {
      if (method !== exact.method) return methodNotAllowed(res, exact.method);
      await exact.run(url, req, res);
      return;
    }
    if (await dispatchParameterized(url.pathname, method, req, res)) return;
    sendProblem(res, 404, 'Not found.', { code: 'not_found' });
  }

  function start(): void {
    resumePendingCleanups();
    if (stopped || overrides.autoRunOnStart === false || db.getLatestSnapshot()) return;
    const setT = overrides.setTimer ?? ((fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms);
      h.unref?.();
      return h;
    });
    const delay = overrides.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    startupTimer = setT(() => {
      startupTimer = undefined;
      if (!stopped && !activeRun) startFullRun('scheduled');
    }, delay);
  }

  async function invokeAction(name: string): Promise<TriggerActionResult> {
    if (name === 'run_checks') {
      const started = startFullRun('scheduled');
      return started.ok
        ? { ok: true, status: 202, data: { runId: started.run.id } }
        : { ok: false, status: 409, detail: 'A full check run is already in progress.' };
    }
    if (name === 'run_checkup') {
      const started = checkups.start('scheduled', {});
      return started.ok
        ? { ok: true, status: 202, data: { checkupId: started.checkup.id } }
        : { ok: false, status: 409, detail: 'A checkup is already in progress.' };
    }
    return { ok: false, status: 404, detail: `Unknown doctor action: ${name}` };
  }

  async function waitIdle(): Promise<void> {
    while (runTasks.size > 0) await Promise.allSettled(runTasks);
    await checkups.waitIdle();
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (startupTimer !== undefined) {
      const clearT = overrides.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
      clearT(startupTimer);
      startupTimer = undefined;
    }
    unsubscribe();
    await waitIdle();
    db.close();
  }

  return { handle, start, stop, invokeAction, recordSignal, waitIdle };
}
