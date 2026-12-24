import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, methodNotAllowed, pageCursor, safeDecode, sendProblem, serviceHttp, submitToSession, tooLarge, type App, type AppContext } from '@quack/sdk';
import { openDoctorDb, type IncidentCursor } from './db.ts';
import { runProbes } from './probes.ts';
import { createScanner, type ScanHints } from './scanner.ts';
import { doctorMcpTools } from './tools.ts';
import type { DiagnosticCategory, DiagnosticSeverity, DoctorSettings, IncidentAudience, IncidentStatus } from './types.ts';

const http = serviceHttp();
const incidentsCursor = pageCursor('doctor-incidents');
const MAX_JOBS = 100;
const MAX_IDEMPOTENCY = 200;
const STATUS_SET = new Set<IncidentStatus>(['open', 'acknowledged', 'resolved']);
const SEVERITY_SET = new Set<DiagnosticSeverity>(['critical', 'warn', 'info']);
const CATEGORY_SET = new Set<DiagnosticCategory>(['auth', 'quota', 'connection', 'sandbox_env', 'tool_error', 'model_fault', 'judge_outage', 'loop_guard']);
const AUDIENCE_SET = new Set<IncidentAudience>(['operator', 'internal']);

export function doctorSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['doctor settings must be an object'];
  const s = raw as Record<string, unknown>;
  const probs: string[] = [];
  if (s.maxConcurrency !== undefined && (!Number.isInteger(s.maxConcurrency) || (s.maxConcurrency as number) < 1 || (s.maxConcurrency as number) > 4)) {
    probs.push('doctor.maxConcurrency must be an integer between 1 and 4');
  }
  if (s.windowHours !== undefined && (!Number.isInteger(s.windowHours) || (s.windowHours as number) < 1 || (s.windowHours as number) > 720)) {
    probs.push('doctor.windowHours must be an integer between 1 and 720');
  }
  return probs;
}

export type DoctorJob = {
  id: string;
  kind: 'scan' | 'probe';
  status: 'running' | 'succeeded' | 'failed';
  startedAt: number;
  finishedAt?: number;
  result?: unknown;
  error?: string;
};

export type DoctorApp = App & { waitIdle(): Promise<void>; stop(): Promise<void> };
export type DoctorAppOverrides = { probeFetch?: typeof fetch; now?: () => number; maxJobs?: number };

function wantsAsync(req: IncomingMessage, url: URL): boolean {
  if (url.searchParams.get('async') === 'true') return true;
  const prefer = req.headers.prefer;
  const raw = Array.isArray(prefer) ? prefer.join(',') : (prefer ?? '');
  return raw.split(',').some((p) => p.trim().toLowerCase().split(';')[0]?.trim() === 'respond-async');
}

function readIdempotencyKey(req: IncomingMessage): { ok: true; key?: string } | { ok: false } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return { ok: true };
  const value = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  const trimmed = value.trim();
  return trimmed ? { ok: true, key: trimmed } : { ok: false };
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(',')}}`;
}

const payloadHash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');

function decodeIncidentCursor(raw: string | null): IncidentCursor | null | undefined {
  if (raw === null) return undefined;
  if (!raw) return null;
  try {
    const decoded = incidentsCursor.decode(raw);
    if (!decoded) return null;
    const parsed = JSON.parse(decoded) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === 'number' &&
      Number.isInteger(parsed[0]) &&
      parsed[0] >= 0 &&
      parsed[0] <= 2 &&
      typeof parsed[1] === 'number' &&
      Number.isFinite(parsed[1]) &&
      typeof parsed[2] === 'string' &&
      parsed[2]
    ) {
      return { severityRank: parsed[0], lastSeen: parsed[1], fingerprint: parsed[2] };
    }
  } catch { /* falls through */ }
  return null;
}

const parsePosInt = (raw: string | null, fallback: number) => {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

function parseEnum<T extends string>(raw: string | null, valid: ReadonlySet<T>): T | null | undefined {
  if (!raw) return undefined;
  return valid.has(raw as T) ? (raw as T) : null;
}

function parseIncidentQuery(url: URL, defaultWindowHours: number, nowMs: number) {
  const status = parseEnum(url.searchParams.get('status'), STATUS_SET);
  if (status === null) return 'invalid status';
  const severity = parseEnum(url.searchParams.get('severity'), SEVERITY_SET);
  if (severity === null) return 'invalid severity';
  const category = parseEnum(url.searchParams.get('category'), CATEGORY_SET);
  if (category === null) return 'invalid category';
  const audience = parseEnum(url.searchParams.get('audience'), AUDIENCE_SET);
  if (audience === null) return 'invalid audience';
  const windowHours = parsePosInt(url.searchParams.get('windowHours'), defaultWindowHours);
  if (!windowHours) return 'windowHours must be a positive integer';
  const limit = parsePosInt(url.searchParams.get('limit'), 50);
  if (!limit) return 'limit must be a positive integer';
  const after = decodeIncidentCursor(url.searchParams.get('cursor'));
  if (after === null) return 'invalid cursor';
  const since = url.searchParams.has('windowHours') ? nowMs - windowHours * 3_600_000 : undefined;
  return { status, severity, category, audience, since, limit, after };
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse, optional = false): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  try {
    const raw = await http.readBody(req);
    if (!raw.length && optional) return { ok: true, value: {} };
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendProblem(res, 400, 'body must be a JSON object');
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    sendProblem(res, tooLarge(err) ? 413 : 400, tooLarge(err) ? 'request body too large' : 'invalid JSON body');
    return { ok: false };
  }
}

function parseRunEndedHints(raw: unknown): ScanHints {
  if (!raw || typeof raw !== 'object') return {};
  const data = raw as Record<string, unknown>;
  const outcome = typeof data.outcome === 'string' ? data.outcome : undefined;
  const rawSteps = Array.isArray(data.failedSteps) ? data.failedSteps : undefined;
  const failedSteps = rawSteps?.filter((x): x is { step: string; error: string } => Boolean(x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string'));
  return { outcome, failedSteps };
}

/** Creates the in-process `/apps/doctor/*` app with SQLite incident storage, background scanning, live probes, and MCP tools. */
export function createDoctorApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'deployment' | 'env' | 'subscribe' | 'emit'>,
  overrides: DoctorAppOverrides = {},
): DoctorApp {
  const settings = checkedSettings<DoctorSettings | undefined>('doctor', ctx.settings, doctorSettingsProblems) ?? {};
  const now = overrides.now ?? Date.now;
  const defaultWindowHours = settings.windowHours ?? 168;
  const db = openDoctorDb(ctx.dbPath);
  const scanner = createScanner({ db, distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, emit: ctx.emit, maxConcurrency: settings.maxConcurrency, now });

  const unsubscribe = ctx.subscribe((session, event) => {
    if (event.type === 'run.ended') scanner.enqueue(session, parseRunEndedHints(event.data));
  });

  const summaryFor = (windowHours = defaultWindowHours) => db.summary(now() - windowHours * 3_600_000);
  const probeAll = () => runProbes({ deployment: ctx.deployment as never, env: ctx.env, fetch: overrides.probeFetch ?? fetch, now });
  const maxJobs = Math.max(1, overrides.maxJobs ?? MAX_JOBS);
  const jobs = new Map<string, DoctorJob>();
  const jobTasks = new Set<Promise<void>>();
  type InvestigateResult = { session: string; title: string };
  type InvestigateCache = { hash: string; result?: InvestigateResult; pending?: Promise<InvestigateResult | null> };
  const investigateKeys = new Map<string, InvestigateCache>();

  function makeRoomForJob(): boolean {
    if (jobs.size < maxJobs) return true;
    for (const [id, j] of jobs) {
      if (j.status !== 'running') {
        jobs.delete(id);
        return true;
      }
    }
    return false;
  }

  function startAsyncJob(kind: 'scan' | 'probe', run: () => Promise<unknown>, res: ServerResponse) {
    if (!makeRoomForJob()) {
      res.setHeader('retry-after', '2');
      return sendProblem(res, 503, 'too many running doctor jobs; try again later');
    }
    const job: DoctorJob = { id: randomUUID(), kind, status: 'running', startedAt: now() };
    jobs.set(job.id, job);
    const task = (async () => {
      try {
        job.result = await run();
        job.status = 'succeeded';
      } catch (err) {
        job.error = err instanceof Error ? err.message : String(err);
        job.status = 'failed';
      } finally {
        job.finishedAt = now();
      }
    })();
    jobTasks.add(task);
    void task.finally(() => { jobTasks.delete(task); });
    res.setHeader('location', `/jobs/${encodeURIComponent(job.id)}`);
    res.setHeader('retry-after', '2');
    http.send(res, 202, { ...job });
  }

  const mcp = createMcpHandler({
    name: 'quack-doctor',
    version: '1.0.0',
    tools: doctorMcpTools({
      summary: summaryFor,
      evidence: ({ fingerprint, sessionKey, limit }) => ({
        incident: fingerprint ? db.getIncident(fingerprint) : undefined,
        occurrences: fingerprint ? db.listOccurrences(fingerprint, limit) : sessionKey ? db.listSessionOccurrences(sessionKey, limit) : [],
      }),
      probe: probeAll,
      scan: (limit) => scanner.scanRecent(limit),
      ack: (fp, status, note) => db.ackIncident(fp, status, note ?? null, now()),
    }),
  });

  async function handleAck(fp: string, req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return;
    const status = (typeof parsed.value.status === 'string' ? parsed.value.status : 'acknowledged') as IncidentStatus;
    if (!STATUS_SET.has(status)) return sendProblem(res, 400, 'status must be open, acknowledged, or resolved');
    const note = typeof parsed.value.note === 'string' ? parsed.value.note.trim() || null : null;
    if (!db.ackIncident(fp, status, note, now())) return sendProblem(res, 404, `incident not found: ${fp}`);
    http.send(res, 200, { incident: db.getIncident(fp) });
  }

  function handleListIncidents(url: URL, res: ServerResponse) {
    const parsed = parseIncidentQuery(url, defaultWindowHours, now());
    if (typeof parsed === 'string') return sendProblem(res, 400, parsed);
    const { incidents, nextCursor } = db.listIncidentsPage(parsed);
    const encoded = nextCursor
      ? incidentsCursor.encode(JSON.stringify([nextCursor.severityRank, nextCursor.lastSeen, nextCursor.fingerprint]))
      : undefined;
    http.send(res, 200, { incidents, ...(encoded && { nextCursor: encoded }) });
  }

  function sendAcceptedSession(res: ServerResponse, session: string, title: string) {
    res.setHeader('location', `/sessions/${encodeURIComponent(session)}`);
    http.send(res, 202, { session, title });
  }

  type FixSessionStatus = 'active' | 'succeeded' | 'terminal' | 'missing' | 'unknown';

  async function inspectFixSession(sessionKey: string): Promise<FixSessionStatus> {
    const baseUrl = ctx.distributorUrl.replace(/\/+$/, '');
    try {
      const reply = await ctx.fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionKey)}`);
      if (reply.status === 404) return 'missing';
      if (!reply.ok) return 'unknown';
      const data = (await reply.json()) as { state?: unknown; lastRun?: { outcome?: unknown } };
      if (typeof data.state !== 'string') return 'unknown';
      if (data.state === 'running' || data.state === 'queued') return 'active';
      const outcome = data.lastRun && typeof data.lastRun === 'object' ? data.lastRun.outcome : undefined;
      if (typeof outcome !== 'string' || !outcome) return 'unknown';
      return outcome === 'succeeded' ? 'succeeded' : 'terminal';
    } catch {
      return 'unknown';
    }
  }

  function buildFixPrompt(inc: NonNullable<ReturnType<typeof db.getIncident>>): string {
    const occurrences = db.listOccurrences(inc.fingerprint, 5);
    const evidence = occurrences.length
      ? occurrences.map((o) => `- session \`${o.sessionKey}\` (${o.tool}, ${o.outcome}): ${o.excerpt}`).join('\n')
      : `- sample (${inc.tool}): ${inc.sampleExcerpt}`;
    return [
      `Load the implementer skill and investigate and fix the defect in \`fagerbergj/quack\` for doctor incident \`${inc.fingerprint}\` ("${inc.title}", category: ${inc.category}, severity: ${inc.severity}, tool: ${inc.tool}, ${inc.count} occurrences across ${inc.sessionCount} sessions).`,
      `Verbatim evidence and affected session keys:\n${evidence}`,
      'Reproduce the defect with a regression test, implement the minimal root-cause fix, verify tests, typecheck, linters, and sloplint, and open a PR citing the verbatim evidence and affected session keys.',
    ].join('\n\n');
  }

  async function resolveExistingFixSession(
    inc: NonNullable<ReturnType<typeof db.getIncident>>,
    title: string,
    force: boolean,
    res: ServerResponse,
  ): Promise<boolean> {
    if (!inc.fixSessionKey) return true;
    const status = await inspectFixSession(inc.fixSessionKey);
    if (status === 'active') {
      sendProblem(res, 409, 'a fix session is already running for this incident', { existingSession: inc.fixSessionKey });
      return false;
    }
    if (!force && (status === 'succeeded' || status === 'unknown')) {
      sendAcceptedSession(res, inc.fixSessionKey, title);
      return false;
    }
    if (status === 'terminal' || status === 'missing') db.setFixSession(inc.fingerprint, null, now());
    return true;
  }

  async function handleFixPr(fp: string, req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, true);
    if (!parsed.ok) return;
    const force = parsed.value.force === true;
    const inc = db.getIncident(fp);
    if (!inc) return sendProblem(res, 404, `incident not found: ${fp}`);
    if (inc.status === 'resolved') return sendProblem(res, 409, 'incident is already resolved');
    if (inc.audience !== 'internal') return sendProblem(res, 422, 'fix-pr is only for internal defects');
    const title = `Fix: ${inc.title}`;
    if (!(await resolveExistingFixSession(inc, title, force, res))) return;
    const session = `impl:doctor-${inc.fingerprint}`;
    const reply = await submitToSession(
      ctx.distributorUrl,
      { key: session, agent: 'quack', title, requestId: `doctor-fix:${randomUUID().slice(0, 8)}`, input: buildFixPrompt(inc) },
      ctx.fetch,
    );
    if (!reply.ok) return sendProblem(res, 502, `could not start fix session: HTTP ${reply.status}`);
    if (!db.setFixSession(inc.fingerprint, session, now())) return sendProblem(res, 500, 'could not persist fix session');
    sendAcceptedSession(res, session, title);
  }

  function handleFixPrCancel(fp: string, res: ServerResponse) {
    const inc = db.getIncident(fp);
    if (!inc) return sendProblem(res, 404, `incident not found: ${fp}`);
    const cleared = inc.fixSessionKey;
    if (cleared) db.setFixSession(inc.fingerprint, null, now());
    http.send(res, 200, { incident: db.getIncident(fp), cleared });
  }

  function sendIncident(fp: string, res: ServerResponse) {
    const inc = db.getIncident(fp);
    if (inc) http.send(res, 200, { incident: inc, occurrences: db.listOccurrences(inc.fingerprint, 25) });
    else sendProblem(res, 404, 'incident not found');
  }

  async function handleIncidentRoute(pathname: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const match = /^\/incidents\/([^/]+)(?:\/(ack|fix-pr|fix-pr\/cancel))?$/.exec(pathname);
    if (!match) return false;
    const action = match[2];
    const expected = action ? 'POST' : 'GET';
    if (method !== expected) return methodNotAllowed(res, expected), true;
    const fp = safeDecode(match[1]!);
    if (!fp) return sendProblem(res, action ? 400 : 404, action ? 'invalid fingerprint' : 'incident not found'), true;
    if (action === 'ack') await handleAck(fp, req, res);
    else if (action === 'fix-pr') await handleFixPr(fp, req, res);
    else if (action === 'fix-pr/cancel') handleFixPrCancel(fp, res);
    else sendIncident(fp, res);
    return true;
  }

  function rememberInvestigateKey(key: string, entry: InvestigateCache) {
    if (!investigateKeys.has(key) && investigateKeys.size >= MAX_IDEMPOTENCY) {
      const oldest = investigateKeys.keys().next().value;
      if (oldest) investigateKeys.delete(oldest);
    }
    investigateKeys.set(key, entry);
  }

  type InvestigateClaim =
    | { kind: 'conflict' }
    | { kind: 'replay'; result: InvestigateResult }
    | { kind: 'waiter'; pending: Promise<InvestigateResult | null> }
    | { kind: 'owner'; finish: (result: InvestigateResult | null) => void };

  function claimInvestigateKey(key: string, hash: string): InvestigateClaim {
    const existing = investigateKeys.get(key);
    if (existing) {
      if (existing.hash !== hash) return { kind: 'conflict' };
      if (existing.result) return { kind: 'replay', result: existing.result };
      if (existing.pending) return { kind: 'waiter', pending: existing.pending };
    }
    let resolvePending!: (v: InvestigateResult | null) => void;
    const pending = new Promise<InvestigateResult | null>((r) => { resolvePending = r; });
    rememberInvestigateKey(key, { hash, pending });
    const finish = (result: InvestigateResult | null) => {
      if (result) rememberInvestigateKey(key, { hash, result });
      else investigateKeys.delete(key);
      resolvePending(result);
    };
    return { kind: 'owner', finish };
  }

  async function acquireInvestigateSlot(
    key: string,
    hash: string,
    res: ServerResponse,
  ): Promise<((result: InvestigateResult | null) => void) | null> {
    while (true) {
      const claim = claimInvestigateKey(key, hash);
      if (claim.kind === 'conflict') {
        sendProblem(res, 409, 'Idempotency-Key already used with a different request payload');
        return null;
      }
      if (claim.kind === 'replay') {
        res.setHeader('idempotency-replayed', 'true');
        sendAcceptedSession(res, claim.result.session, claim.result.title);
        return null;
      }
      if (claim.kind === 'owner') return claim.finish;
      const settled = await claim.pending;
      if (settled) {
        res.setHeader('idempotency-replayed', 'true');
        sendAcceptedSession(res, settled.session, settled.title);
        return null;
      }
    }
  }

  async function launchInvestigateSession(inc: ReturnType<typeof db.getIncident>) {
    const id = randomUUID().slice(0, 8);
    const session = `doctor:${inc ? `issue-${id}` : `healthcheck-${id}`}`;
    const title = inc ? `Doctor: ${inc.title}` : 'Doctor Healthcheck';
    const input = inc
      ? `Load the doctor skill and investigate open incident \`${inc.fingerprint}\` ("${inc.title}", tool: ${inc.tool}, ${inc.count} occurrences across ${inc.sessionCount} sessions). Use doctor_evidence, doctor_probe, and memory search_tool_results to validate whether this is still active, identify the true root cause, combine any related open incidents, and deliver a concise doctor.report artifact.`
      : 'Load the doctor skill and run a full Quack healthcheck: run doctor_probe and doctor_summary, investigate open incidents with doctor_evidence and memory search_tool_results, group duplicates by root cause, validate whether each issue is still active or stale, and deliver a concise doctor.report artifact.';
    const reply = await submitToSession(ctx.distributorUrl, { key: session, agent: 'quack', title, requestId: `doctor:${id}`, input }, ctx.fetch);
    return reply.ok ? { ok: true as const, session, title } : { ok: false as const, status: reply.status };
  }

  async function handleInvestigate(req: IncomingMessage, res: ServerResponse) {
    const idem = readIdempotencyKey(req);
    if (!idem.ok) return sendProblem(res, 400, 'Idempotency-Key must be a non-empty string');
    const parsed = await readJsonBody(req, res, true);
    if (!parsed.ok) return;
    let finish: ((result: InvestigateResult | null) => void) | undefined;
    if (idem.key) {
      const claimed = await acquireInvestigateSlot(idem.key, payloadHash(parsed.value), res);
      if (!claimed) return;
      finish = claimed;
    }
    try {
      const rawFp = parsed.value.fingerprint;
      const fp = typeof rawFp === 'string' && rawFp.trim() ? rawFp.trim() : undefined;
      const inc = fp ? db.getIncident(fp) : undefined;
      if (fp && !inc) return sendProblem(res, 404, `incident not found: ${fp}`);
      const launched = await launchInvestigateSession(inc);
      if (!launched.ok) return sendProblem(res, 502, `could not start doctor session: HTTP ${launched.status}`);
      const result = { session: launched.session, title: launched.title };
      finish?.(result);
      finish = undefined;
      sendAcceptedSession(res, result.session, result.title);
    } finally {
      finish?.(null);
    }
  }

  function handleJobRoute(pathname: string, method: string, res: ServerResponse): boolean {
    const match = /^\/jobs\/([^/]+)$/.exec(pathname);
    if (!match) return false;
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const id = safeDecode(match[1]!);
    const job = id ? jobs.get(id) : undefined;
    if (!job) return sendProblem(res, 404, 'job not found'), true;
    return http.send(res, 200, { ...job }), true;
  }

  async function handleActionRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/probe') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      if (wantsAsync(req, url)) return startAsyncJob('probe', async () => ({ probes: await probeAll() }), res), true;
      return http.send(res, 200, { probes: await probeAll() }), true;
    }
    if (url.pathname === '/scan') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      const limit = parsePosInt(url.searchParams.get('limit'), 50);
      if (!limit) return sendProblem(res, 400, 'limit must be a positive integer'), true;
      if (wantsAsync(req, url)) return startAsyncJob('scan', () => scanner.scanRecent(limit), res), true;
      return http.send(res, 200, await scanner.scanRecent(limit)), true;
    }
    if (url.pathname === '/investigate') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      return await handleInvestigate(req, res), true;
    }
    return handleJobRoute(url.pathname, method, res);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://doctor');
    const method = req.method ?? 'GET';
    if (url.pathname === '/mcp') return mcp(req, res);
    if (url.pathname === '/summary') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const hours = parsePosInt(url.searchParams.get('windowHours'), defaultWindowHours);
      return hours ? http.send(res, 200, summaryFor(hours)) : sendProblem(res, 400, 'windowHours must be a positive integer');
    }
    if (url.pathname === '/incidents') return method === 'GET' ? handleListIncidents(url, res) : methodNotAllowed(res, 'GET');
    if (await handleActionRoute(url, method, req, res)) return;
    if (await handleIncidentRoute(url.pathname, method, req, res)) return;
    sendProblem(res, 404, 'not found');
  }

  async function drainJobs() {
    while (jobTasks.size > 0) await Promise.allSettled(jobTasks);
  }

  return {
    handle,
    waitIdle: async () => { await scanner.waitIdle(); await drainJobs(); },
    stop: async () => { unsubscribe(); await scanner.stop(); await drainJobs(); db.close(); },
  };
}
