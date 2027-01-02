import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { answerQuestion, type AnswerInput, Approvals, failedRows, Failures, isPlainObject, pendingApprovals, pendingQuestions, type Principal, Questions, resolveApproval, safeDecode, safeEqual, sendError, serviceHttp, withdrawnText } from '@quack/sdk';
import { sealedOf, sessionExport } from './export.ts';
import { liveUpgrade } from './live.ts';
import type { Session } from './runtime.ts';

const { send, problem, json: readJson } = serviceHttp();
const reply = (res: ServerResponse, status: number, body: unknown) => (status >= 400 ? problem(res, status, (body as { error: string }).error, body as Record<string, unknown>) : send(res, status, body));

/** Names who decided on a request from the distributor; the session trusts it only beside the launch token. */
export const PRINCIPAL_HEADER = 'x-quack-principal';
export const principalHeader = (p: Principal) => encodeURIComponent(JSON.stringify(p));

function parsePrincipal(raw: string | string[] | undefined): Principal | undefined {
  try {
    const p = JSON.parse(decodeURIComponent(String(raw))) as Record<string, unknown>;
    if (p?.kind === 'tailnet') return { kind: 'tailnet' };
    return p?.kind === 'person' && typeof p.name === 'string' && p.name ? { kind: 'person', name: p.name } : undefined;
  } catch { return undefined; }
}

function parseVerdict(body: unknown): { decision: 'approve' | 'reject'; reason?: string } | string {
  if (!isPlainObject(body)) return 'body must be a JSON object';
  const { decision, reason } = body;
  if (decision !== 'approve' && decision !== 'reject') return 'decision must be approve or reject';
  return reason !== undefined && typeof reason !== 'string' ? 'reason must be a string' : { decision, reason };
}

type Invocation = { input: string; requestId?: string; wait?: boolean; whenBusy?: 'followUp' | 'steer'; title?: string; meta?: Record<string, unknown>; skills?: string[]; coalesceKey?: string };

const isValidSkills = (v: unknown): v is string[] | undefined =>
  v === undefined || (Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim().length > 0));

const isValidMeta = (v: unknown): v is Record<string, unknown> | undefined =>
  v === undefined || (isPlainObject(v) && typeof v.id === 'string');

const isOptionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
const isOptionalNonEmpty = (v: unknown): v is string | undefined => v === undefined || (typeof v === 'string' && v.trim().length > 0);

function parseInvocation(body: unknown): Invocation | string {
  if (!isPlainObject(body)) return 'body must be a JSON object';
  const { input, requestId, wait, whenBusy, title, meta, skills, coalesceKey } = body;
  if (typeof input !== 'string' || !input) return 'input must be a non-empty string';
  if (!isOptionalString(requestId)) return 'requestId must be a string';
  if (wait !== undefined && typeof wait !== 'boolean') return 'wait must be a boolean';
  if (![undefined, 'followUp', 'steer'].includes(whenBusy as string)) return 'whenBusy must be followUp or steer';
  if (!isOptionalString(title)) return 'title must be a string';
  if (!isValidMeta(meta)) return 'meta must be an object with a string id';
  if (!isValidSkills(skills)) return 'skills must be an array of non-empty strings';
  if (!isOptionalNonEmpty(coalesceKey)) return 'coalesceKey must be a non-empty string';
  return { input, requestId, wait, whenBusy: whenBusy as Invocation['whenBusy'], title, meta, skills, coalesceKey };
}

type Route = (session: Session, req: IncomingMessage, match: RegExpExecArray, who: Principal | undefined) => Promise<[number, unknown]>;
const NO_PRINCIPAL: [number, unknown] = [400, { error: 'the distributor names who decided' }];
const ANSWER_STATUS = { ok: 200, 'not-asking': 404, answered: 409, 'bad-choice': 400 } as const;
const ctx = BACKGROUND_CONTEXT;

async function answer(session: Session, req: IncomingMessage, match: RegExpExecArray, who: Principal | undefined): Promise<[number, unknown]> {
  if (!who) return NO_PRINCIPAL;
  const { choice, note, text } = ((await readJson(req)) as Record<string, unknown> | null) ?? {};
  if ([choice, note, text].some((v) => v !== undefined && typeof v !== 'string') || (choice === undefined && text === undefined)) return [400, { error: 'choice or text must be a string' }];
  const id = safeDecode(match[1]!);
  if (id === undefined) return [400, { error: 'malformed question id' }];
  const result = await answerQuestion(session.root, id, { choice, note, text } as AnswerInput, who, ctx);
  return [ANSWER_STATUS[result], result === 'ok' ? { answered: true } : { error: result }];
}

async function invoke(session: Session, req: IncomingMessage, _match: RegExpExecArray, who: Principal | undefined): Promise<[number, unknown]> {
  const inv = parseInvocation(await readJson(req));
  if (typeof inv === 'string') return [400, { error: inv }];
  if (inv.skills?.length) await session.activateSkills(inv.skills);
  if (inv.title) await session.recordTitle(inv.title);
  if (inv.meta) await session.recordMeta(inv.meta);
  return [inv.wait ? 200 : 202, await session.submit(inv.input, inv.requestId, inv.wait, inv.whenBusy, [], who, undefined, inv.coalesceKey)];
}

async function decide(session: Session, req: IncomingMessage, match: RegExpExecArray, who: Principal | undefined): Promise<[number, unknown]> {
  if (!who) return NO_PRINCIPAL;
  const verdict = parseVerdict(await readJson(req));
  if (typeof verdict === 'string') return [400, { error: verdict }];
  const id = safeDecode(match[1]!);
  if (id === undefined) return [400, { error: 'malformed approval id' }];
  await session.withdrawEnded();
  const took = await resolveApproval(session.root, id, { ...verdict, by: who }, ctx);
  const item = (await session.harness.snapshot(Approvals, session.root.id, ctx))?.items[id];
  if (took) return item?.verdict ? [200, { resolved: true }] : [202, { resolved: false, held: true }];
  const w = !item?.verdict && item?.withdrawn;
  return w ? [409, { error: withdrawnText(w.reason), withdrawn: { reason: w.reason, supersededBy: w.supersededBy } }] : [409, { error: 'unknown or already decided' }];
}

const MAX_MESSAGES_LIMIT = 200;

async function messages(session: Session, req: IncomingMessage): Promise<[number, unknown]> {
  const params = new URL(req.url ?? '', 'http://x').searchParams;
  const conversation = params.get('conversation') ?? undefined;
  if (conversation !== undefined && !(await session.readable(conversation))) return [404, { error: 'no such conversation' }];
  const parsed = Math.floor(Number(params.get('limit')));
  const limit = parsed > 0 ? Math.min(MAX_MESSAGES_LIMIT, parsed) : 10;
  const found = await session.messages(limit + 1, conversation);
  const hasMore = found.length > limit;
  return [200, { messages: hasMore ? found.slice(-limit) : found, ...(hasMore && { hasMore: true }) }];
}

const ROUTES: Array<[string, RegExp, Route]> = [
  ['GET', /^\/ping$/, async (s) => {
    const { busy, waitingOnHuman, wakeAt, waiting, note } = await s.standing();
    return [200, { status: busy ? 'HealthyBusy' : 'Healthy', pid: process.pid, waitingOnHuman, wake: { at: wakeAt }, note: note ?? undefined, waiting: waiting ?? undefined }];
  }],
  ['POST', /^\/invocations$/, invoke],
  ['GET', /^\/messages$/, messages],
  ['GET', /^\/meta$/, async (s) => [200, { meta: await s.meta() }]],
  ['GET', /^\/approvals$/, async (s) => (await s.withdrawEnded(), [200, { approvals: await pendingApprovals(s.root, ctx) }])],
  ['GET', /^\/artifacts$/, async (s) => [200, { artifacts: await sealedOf(s.harness, s.root) }]],
  ['GET', /^\/export$/, async (s) => [200, await sessionExport(s.harness, s.root)]],
  ['POST', /^\/abort$/, async (s, _r, _m, who) => (await s.abort(who ?? 'service'), [200, { aborted: true }])],
  ['POST', /^\/resume$/, async (s) => {
    const result = await s.resume();
    return result === 'busy' ? [409, { error: 'session busy: a run is in progress' }] : result ? [202, result] : [409, { error: 'no failed run to resume' }];
  }],
  ['POST', /^\/approvals\/([^/]+)$/, decide],
  ['GET', /^\/questions$/, async (s) => [200, { questions: pendingQuestions(await s.harness.snapshot(Questions, s.root.id, ctx)) }]],
  ['POST', /^\/questions\/([^/]+)$/, answer],
  ['GET', /^\/failures$/, async (s) => [200, { failures: failedRows(await s.harness.snapshot(Failures, s.root.id, ctx)) }]],
];

/** With `token`, each request and socket must carry it as a bearer, so only the distributor reaches the session and the principal it names decides. */
export function createSessionServer(session: Session, opts: { token?: string } = {}) {
  const admitted = (req: IncomingMessage) => opts.token === undefined || safeEqual(req.headers.authorization ?? '', `Bearer ${opts.token}`);
  const who = (req: IncomingMessage): Principal | undefined => (opts.token === undefined ? { kind: 'tailnet' } : parsePrincipal(req.headers[PRINCIPAL_HEADER]));
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!admitted(req)) return problem(res, 401, 'unauthorized');
      const path = new URL(req.url ?? '', 'http://x').pathname;
      for (const [method, pattern, route] of ROUTES) {
        const match = req.method === method ? pattern.exec(path) : null;
        if (match) return reply(res, ...(await route(session, req, match, who(req))));
      }
      problem(res, 404, 'not found');
    } catch (err) {
      sendError(res, err);
    }
  };
  const server = createServer((req, res) => { void handle(req, res); });
  const live = new Set<Duplex>();
  const upgrade = liveUpgrade(session);
  server.on('upgrade', (req, socket, head) => {
    if (!admitted(req)) return socket.destroy();
    live.add(socket);
    socket.once('close', () => live.delete(socket));
    upgrade(req, socket, head, who(req));
  });
  const shutdown = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
    for (const socket of live) socket.destroy();
  });
  return Object.assign(server, { shutdown });
}

/** Shuts the server down on SIGTERM or SIGINT, or when the parent holding this process's IPC channel goes away, then runs `cleanup` and exits. */
export function exitOnStop(server: ReturnType<typeof createSessionServer>, cleanup: () => Promise<unknown>) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.shutdown().then(cleanup).then(() => process.exit(0), (err) => { console.error('session shutdown failed:', err); process.exit(1); });
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, stop);
  if (process.channel) process.once('disconnect', stop);
}
