import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, methodNotAllowed, safeDecode, sendProblem, serviceHttp, submitToSession, tooLarge, type App, type AppContext } from '@quack/sdk';
import { openDoctorDb } from './db.ts';
import { runProbes } from './probes.ts';
import { createScanner, type ScanHints } from './scanner.ts';
import { doctorMcpTools } from './tools.ts';
import type { DiagnosticCategory, DiagnosticSeverity, DoctorSettings, IncidentAudience, IncidentStatus } from './types.ts';

const http = serviceHttp();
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

export type DoctorApp = App & { waitIdle(): Promise<void>; stop(): Promise<void> };
export type DoctorAppOverrides = { probeFetch?: typeof fetch; now?: () => number };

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
  const since = url.searchParams.has('windowHours') ? nowMs - windowHours * 3_600_000 : undefined;
  return { status, severity, category, audience, since, limit };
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
    http.send(res, 200, { incidents: db.listIncidents(parsed) });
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
      return data.lastRun?.outcome === 'succeeded' ? 'succeeded' : 'terminal';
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

  async function handleInvestigate(req: IncomingMessage, res: ServerResponse) {
    const parsed = await readJsonBody(req, res, true);
    if (!parsed.ok) return;
    const rawFp = parsed.value.fingerprint;
    const fp = typeof rawFp === 'string' && rawFp.trim() ? rawFp.trim() : undefined;
    const inc = fp ? db.getIncident(fp) : undefined;
    if (fp && !inc) return sendProblem(res, 404, `incident not found: ${fp}`);
    const id = randomUUID().slice(0, 8);
    const session = `doctor:${inc ? `issue-${id}` : `healthcheck-${id}`}`;
    const title = inc ? `Doctor: ${inc.title}` : 'Doctor Healthcheck';
    const input = inc
      ? `Load the doctor skill and investigate open incident \`${inc.fingerprint}\` ("${inc.title}", tool: ${inc.tool}, ${inc.count} occurrences across ${inc.sessionCount} sessions). Use doctor_evidence, doctor_probe, and memory search_tool_results to validate whether this is still active, identify the true root cause, combine any related open incidents, and deliver a concise doctor.report artifact.`
      : 'Load the doctor skill and run a full Quack healthcheck: run doctor_probe and doctor_summary, investigate open incidents with doctor_evidence and memory search_tool_results, group duplicates by root cause, validate whether each issue is still active or stale, and deliver a concise doctor.report artifact.';
    const reply = await submitToSession(ctx.distributorUrl, { key: session, agent: 'quack', title, requestId: `doctor:${id}`, input }, ctx.fetch);
    if (!reply.ok) return sendProblem(res, 502, `could not start doctor session: HTTP ${reply.status}`);
    sendAcceptedSession(res, session, title);
  }

  async function handleActionRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/probe') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      return http.send(res, 200, { probes: await probeAll() }), true;
    }
    if (url.pathname === '/scan') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      return http.send(res, 200, await scanner.scanRecent(parsePosInt(url.searchParams.get('limit'), 50) ?? 50)), true;
    }
    if (url.pathname === '/investigate') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      return await handleInvestigate(req, res), true;
    }
    return false;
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

  return {
    handle,
    waitIdle: () => scanner.waitIdle(),
    stop: async () => { unsubscribe(); await scanner.stop(); db.close(); },
  };
}
