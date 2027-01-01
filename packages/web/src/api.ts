// Every call to the distributor, so its contract lives in one place.
import { escapeTerm } from '@quack/sdk/query';
import { apiFetch, probeSignIn } from './auth.ts';
import { dismissAskNotification } from './notifications.ts';
export { apiFetch, probeSignIn };
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
/** What a session has spent: tokens by kind, and `cost` in dollars at the deployment's cloud-equivalent prices (0 when unpriced). */
export type Spend = { cost: number; tokens: Tokens };
/** Money as the Sessions API sends it: millionths of the unit as a decimal string. */
export type Money = { currencyCode: string; amountMicros: string };
export type Failure = { step: string; error: string };
/** A running session queued for a model slot: when it began waiting (epoch ms) and how many are ahead; with `error`, parked until its endpoint answers. */
export type ModelWait = { since: number; ahead: number; provider: string; error?: string };
export type SessionState = 'running' | 'idle' | 'stopped' | 'archived';
export type SessionTicket = { ref: string; url?: string };
export interface SessionLabel {
  path: string;
  source: 'rule' | 'model' | 'user';
  rule?: string;
  locked?: boolean;
}
export interface SessionLabelSuggestion {
  path: string;
  reason: string;
}
export interface SessionDeliverable {
  kind: string;
  ref?: string;
  url?: string;
  status?: 'open' | 'merged' | 'closed' | 'delivered';
  deliveredAt?: string;
}
export type SessionMetadataPatch = {
  group?: string | null;
  pinned?: boolean;
  ticket?: SessionTicket | null;
  expectedDeliverables?: Array<string | SessionDeliverable> | null;
  labels?: Array<string | SessionLabel> | null;
  labelSuggestions?: SessionLabelSuggestion[] | null;
  dismissedLabels?: string[] | null;
};
/** A session row of the catalog; dates are RFC 3339. */
export type Session = {
  key: string; agent: string; title?: string; state: SessionState; createdAt: string; lastActivity: string; cost: Money; tokens: Tokens;
  pendingAsks: number; /** Asks a person answered whose answer the session is checking; they wait on no one. */ checkingAsks?: number; oldestAskAt?: string; waiting?: ModelWait; lastRun?: { outcome: 'succeeded' | 'denied' | 'failed' | 'aborted'; endedAt: string; failedSteps: Failure[] };
  group?: string; pinned?: boolean; ticket?: SessionTicket; expectedDeliverables?: SessionDeliverable[];
  labels?: SessionLabel[]; labelSuggestions?: SessionLabelSuggestion[]; dismissedLabels?: string[];
};
export const spendOf = (s: Pick<Session, 'cost' | 'tokens'>): Spend => ({ cost: Number(s.cost.amountMicros) / 1e6, tokens: s.tokens });
export type AgentSummary = { name: string; version: number; status: 'draft' | 'promoted'; model?: string; description?: string };
export type WorkflowSummary = { name: string; description?: string; retention?: { idleDays: number }; aliases?: string[] };
export type RubricCheck = { label?: string; weight?: number | 'gate' };
export type AgentRubric = { criteria: Array<{ id: string; checks: RubricCheck[] }> };
export type AgentDetail = { name: string; version: number; status: 'draft' | 'promoted'; definition: Record<string, unknown>; prompt: string; rubric?: AgentRubric; versions: Array<{ version: number; status: 'draft' | 'promoted' }> };
/** What the approval gates found on a person's approve; `decided` is false when they could not run (no model answered), and `detail`
 * is the judge's verdict when the judge checked it. */
export type ApprovalChecks = { at: number; passed: boolean; decided?: boolean; feedback: string[]; detail: Verdict | null };
/** `approving`: the person's approve is being checked; `checks`: the last approve's checks, which could not run (a failure rejects it). */
export type Approval = { id: string; tool: string; args: unknown; requestedAt: number; approving?: boolean; checks?: ApprovalChecks };
/** A gated tool call approved by auto-permissions (`by.kind === 'auto'`), matched to its transcript step by `callId` or task `id`. */
export type AutoApproved = { id: string; callId?: string; tool: string; reason: string | null; at: number };
export type Check = { criterion: string; id: string; label: string; weight: number | 'gate'; /** A decided yes/no fold sends a boolean; only a number is a share. */ met: boolean | number | null; notes: string[]; scope?: string; /** Items the check ran over, or the groups of a grouped fold; `marks` set means it counts none. */ units?: number; groups?: number; marks?: string[];
  /** Settled items by resolver: `code`, or the modelId that answered; `reused` maps items answered in an earlier round to that version. */ resolvers?: Record<string, number>; reused?: Record<string, number>;
  /** Items that left the decision model, by cause (declared, unsure, pass-only-no, over-window, refused, outage); absent when none. */ escalated?: Record<string, number>;
  /** Not run on this verdict: it runs when a person approves the version, or once a version passes its gates. */ deferred?: 'approval' | 'gate' };
// Gates and positive checks fail when not fully met; a pitfall (negative weight) fails when it showed up. Not applicable never fails.
export const checkFailed = (c: Check) => c.met !== null && (c.weight === 'gate' || c.weight > 0 ? Number(c.met) < 1 : Number(c.met) > 0);
/** How many items fell short, when the judge counted them: a share over several items, not a single yes/no. */
export function shortOf(c: Check): { n: number; of: number } | undefined {
  const of = c.groups ?? c.units;
  if (typeof c.met !== 'number' || of === undefined || !(c.groups === undefined ? of > 1 && !c.marks : of > 1)) return undefined;
  return { n: Math.round((c.weight !== 'gate' && c.weight < 0 ? c.met : 1 - c.met) * of), of };
}
export type Verdict = { passed: boolean; /** The judge released it unpassed at a limit: `cap` says whether the revision limit or the limit on rounds in a row that failed a code gate. */ limitReached?: boolean; cap?: 'revisions' | 'gates'; gatesFailed: string[]; score: number; checks: Check[] };
export type ArtifactLink = { label: string; url: string };
/** A sealed version as the session socket sends it; `verdict` is null while the judge works and absent when read over REST, which carries none. */
export type SealedArtifact = { kind: string; version: number; hash: string; /** Only the newest version of a kind carries it on the live socket; see useContent. */ content?: string; sealedAt: number; verdict?: Verdict | null; /** The kind's own reading of the version, stored at seal (a spec's "v3", a review's verdict). */ outcome?: string; links?: ArtifactLink[]; summary?: string; /** What the version was written against (a review's head commit). */ basis?: string };

/** HTTP error thrown by `json()` carrying status and optional RFC 9457 `code`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const p = (await res.json().catch(() => null)) as { detail?: string; error?: string; code?: string } | null;
    throw new ApiError(res.status, p?.detail ?? p?.error ?? `HTTP ${res.status}`, p?.code);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Builds a `?k=v` query string omitting undefined, null, and empty-string entries. */
export function toQuery(params?: Record<string, string | number | boolean | null | undefined>): string {
  if (!params) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

const JSON_HEADER = { 'content-type': 'application/json' };

/** Scoped REST client for extension apps (`createClient('apps/eval')`), handling JSON encoding and error extraction. */
export function createClient(prefix: string) {
  const clean = prefix.replace(/\/+$/, '');
  const full = (path: string) => (path ? `${clean}${path.startsWith('/') || path.startsWith('?') ? path : `/${path}`}` : clean);
  const send = <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> =>
    apiFetch(full(path), {
      method,
      ...(body !== undefined ? { headers: { ...JSON_HEADER, ...headers }, body: JSON.stringify(body) } : headers ? { headers } : {}),
    }).then((r) => json<T>(r));
  return {
    raw: (path: string, init?: RequestInit) => apiFetch(full(path), init),
    get: <T>(path: string, params?: Record<string, string | number | boolean | null | undefined>, init?: RequestInit) =>
      apiFetch(`${full(path)}${toQuery(params)}`, init).then((r) => json<T>(r)),
    post: <T>(path: string, body?: unknown, headers?: Record<string, string>) => send<T>('POST', path, body, headers),
    patch: <T>(path: string, body?: unknown, headers?: Record<string, string>) => send<T>('PATCH', path, body, headers),
    put: <T>(path: string, body?: unknown, headers?: Record<string, string>) => send<T>('PUT', path, body, headers),
    del: <T = void>(path: string, body?: unknown) => send<T>('DELETE', path, body),
  };
}

// Paths are relative to the page so the bundle works under any prefix (/ locally, /v1/ behind the proxy).
const base = (key: string) => `sessions/${encodeURIComponent(key)}`;

/** Every row of a list matching `q` (Lucene, its terms built with escapeTerm): pages are followed to the end, so none is dropped. */
export async function listAll<T>(path: string, field: string, q?: string, orderBy?: string): Promise<T[]> {
  const rows: T[] = [];
  for (let token = ''; ;) {
    const query = new URLSearchParams({ pageSize: '1000', ...(q && { q }), ...(orderBy && { orderBy }), ...(token && { pageToken: token }) });
    const page = await json<Record<string, T[] | undefined> & { nextPageToken?: string }>(await apiFetch(`${path}?${query}`));
    rows.push(...(page[field] ?? []));
    if (!page.nextPageToken) return rows;
    token = page.nextPageToken;
  }
}
// A page token only fits the order it was issued under, so every page of one list carries the same orderBy.
export const listSessions = (q?: string) => listAll<Session>('sessions', 'sessions', q, 'lastActivity');
export const listAgents = async () => (await json<{ agents: AgentSummary[] }>(await apiFetch('agents'))).agents;
// Older distributors without GET /workflows answer 404; other failures propagate so callers surface errors.
export async function listWorkflows(): Promise<WorkflowSummary[]> {
  const res = await apiFetch('workflows');
  if (res.status === 404) return [];
  const body = await json<{ workflows?: WorkflowSummary[] }>(res);
  return Array.isArray(body.workflows) ? body.workflows : [];
}
export async function listTargets(): Promise<{ agents: AgentSummary[]; workflows: WorkflowSummary[]; targets: string[] }> {
  const [agents, workflows] = await Promise.all([listAgents(), listWorkflows()]);
  const targets = [...new Set([...agents.map((a) => a.name), ...workflows.map((w) => w.name)])].sort();
  return { agents, workflows, targets };
}
export const getAgent = async (name: string, version?: number) => json<AgentDetail>(await apiFetch(`agents/${encodeURIComponent(name)}${version === undefined ? '' : `?version=${version}`}`));
export const promoteAgent = async (name: string, version: number) => {
  await json(await apiFetch(`agents/${encodeURIComponent(name)}/promote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version }) }));
};
// Verdicts sealed before checks carried a label have none; their id reads well enough.
const named = (a: SealedArtifact): SealedArtifact =>
  a.verdict ? { ...a, verdict: { ...a.verdict, checks: a.verdict.checks.map((c) => ({ ...c, label: c.label ?? c.id.replace(/_/g, ' ') })) } } : a;
/** One sealed version as the Sessions API lists it; `content` is in the per-session list only. */
export type Artifact = { session: string; kind: string; version: number; hash: string; content?: string; sealedAt: string; summary?: string; deliveries?: Array<{ where: string; link: string; at: string }> };
/** A session's sealed versions with their content, newest first. */
export const listArtifacts = async (key: string): Promise<SealedArtifact[]> =>
  (await listAll<Artifact>(`${base(key)}/artifacts`, 'artifacts')).map((a) => ({ kind: a.kind, version: a.version, hash: a.hash, content: a.content ?? '', sealedAt: Date.parse(a.sealedAt), summary: a.summary }));
/** One sealed version's content, from the Sessions API; the socket carries it for a kind's newest version only. */
export async function versionContent(key: string, kind: string, version: number): Promise<string> {
  const q = new URLSearchParams({ q: `kind:${escapeTerm(kind)} AND version:${version}`, pageSize: '1' });
  const a = (await json<{ artifacts?: Artifact[] }>(await apiFetch(`${base(key)}/artifacts?${q}`))).artifacts?.[0];
  if (a?.content === undefined) throw new Error('That version is no longer in its session.');
  return a.content;
}
/** One kind's sealed versions in a session, newest first and without content or verdicts: the list a version menu needs. */
export const listVersions = async (key: string, kind: string): Promise<SealedArtifact[]> =>
  (await listAllArtifacts(`session:${escapeTerm(key)} AND kind:${escapeTerm(kind)}`)).map((a) => ({ kind: a.kind, version: a.version, hash: a.hash, sealedAt: Date.parse(a.sealedAt), summary: a.summary }));
/** Sealed versions across sessions, without content, newest first. */
export const listAllArtifacts = (q?: string) => listAll<Artifact>('artifacts', 'artifacts', q);
/** Sealed versions as the session socket sends them, with the judge's verdicts. */
export const sealedFrom = (artifacts: SealedArtifact[]) => artifacts.map(named);
export type ConversationMessages = { messages: Array<{ role: 'user' | 'assistant'; text: string }>; hasMore?: boolean };
/** A subagent conversation's newest messages (oldest first, capped at 200), as the session records them. */
export const conversationMessages = async (key: string, conversation: string, limit = 200) =>
  json<ConversationMessages>(await apiFetch(`${base(key)}/messages?conversation=${encodeURIComponent(conversation)}&limit=${limit}`));
// Records a session's caller attached to its invocations (a PR's files and checks); empty when there are none.
export const getMeta = async (key: string) => (await json<{ meta: Array<Record<string, unknown>> }>(await apiFetch(`${base(key)}/meta`))).meta;
const housekeep = async (path: string, method: string, body: object) => {
  await json(await apiFetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
};
export const renameSession = (key: string, title: string) => housekeep(base(key), 'PATCH', { title });
export const updateSessionMetadata = (key: string, patch: SessionMetadataPatch) => housekeep(base(key), 'PATCH', patch);
export type TriageSettings = { aiTriage: boolean };
export const getTriageSettings = () => apiFetch('apps/automations/triage').then((r) => json<TriageSettings>(r));
export const updateTriageSettings = (settings: TriageSettings) =>
  apiFetch('apps/automations/triage', { method: 'PUT', headers: JSON_HEADER, body: JSON.stringify(settings) }).then((r) => json<TriageSettings>(r));
// Unarchiving returns the session to stopped; the server refuses to archive a running one.
export const archiveSession = (key: string, archived: boolean) => housekeep(base(key), 'PATCH', { state: archived ? 'archived' : 'stopped' });
export const deleteSession = async (key: string) => { await json(await apiFetch(base(key), { method: 'DELETE' })); };

/** A model a session may run: `name` is provider/model. */
export type ModelInfo = { name: string; contextWindow?: number; images?: boolean; reasoning?: boolean };
const inFlight = new Map<string, Promise<unknown>>();
function coalesce<T>(key: string, run: () => Promise<T>): Promise<T> {
  const hit = inFlight.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const p = run().finally(() => { if (inFlight.get(key) === p) inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

/** The available models, `defaultModel`, and whether a speech-to-text model is available for voice input. */
export const listModels = () => coalesce('models', async () => json<{ models: ModelInfo[]; defaultModel?: string; transcription?: boolean }>(await apiFetch('models')));

/** Transcribes a recorded WAV/MP3/FLAC audio clip via the distributor's speech-to-text proxy. */
export async function transcribeAudio(audio: Blob, signal?: AbortSignal): Promise<string> {
  const res = await apiFetch('transcribe', {
    method: 'POST',
    headers: { 'content-type': audio.type || 'audio/wav' },
    body: audio,
    signal,
  });
  return (await json<{ text: string }>(res)).text;
}
/** How a session handles gated tool approvals. */
export type PermissionsMode = 'ask' | 'auto';
/** The session's own pick (`model`, absent when it has none) and the model its next run resolves to, plus permissions mode. */
export type SessionModel = { model?: string; resolvedModel?: string; permissions?: PermissionsMode; resolvedPermissions?: PermissionsMode };
const sessionModelListeners = new Set<(key: string, next: SessionModel) => void>();
export function onSessionModelChange(fn: (key: string, next: SessionModel) => void): () => void {
  sessionModelListeners.add(fn);
  return () => { sessionModelListeners.delete(fn); };
}
export const getSessionModel = (key: string) => coalesce(`session:${key}`, async () => json<SessionModel>(await apiFetch(base(key))));
export const setSessionModel = async (key: string, model: string | null) => {
  const next = await json<SessionModel>(await apiFetch(base(key), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }));
  for (const fn of sessionModelListeners) fn(key, next);
  return next;
};
export const setSessionPermissions = async (key: string, permissions: PermissionsMode | null) => {
  const next = await json<SessionModel>(await apiFetch(base(key), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions }) }));
  for (const fn of sessionModelListeners) fn(key, next);
  return next;
};
export const getSettings = () => coalesce('settings', async () => json<{ defaultModel?: string; defaultPermissions?: PermissionsMode }>(await apiFetch('settings')));
/** Where the session downloads as one JSON file; a plain link, so the browser saves it. */
export const exportUrl = (key: string) => `${base(key)}/export`;
export const abortRun = async (key: string) => { await json(await apiFetch(`${base(key)}/abort`, { method: 'POST' })); };
export const resumeRun = async (key: string) => { await json(await apiFetch(`${base(key)}/resume`, { method: 'POST' })); };

/** A question an extension escalated to a person; `askedAt` is when it was asked. */
export type Question = { id: string; question: string; options: string[]; evidence: string | null; askedAt: number; header?: string | null; title?: string | null; detail?: string | null; optionDescriptions?: Record<string, string>; suggested?: number | null; freeText?: boolean };
type Prompt = Omit<Question, 'id' | 'askedAt' | 'evidence' | 'freeText'> & { evidence?: string | null; freeText: boolean };
/** An approval or a question of one session, as the Sessions API lists them. */
export type Ask = {
  session: string; id: string; type: 'approval' | 'question'; state: 'pending' | 'checking' | 'resolved' | 'cancelled'; createdAt: string; resolvedAt?: string;
  resolution?: { by: { kind: 'person'; id: string } | { kind: 'tailnet' } | { kind: 'checks' } | { kind: 'auto' }; choice: string; text?: string; reason?: string };
  toolCall?: { tool: string; args: unknown }; prompt?: Prompt;
};
/** Asks across sessions, oldest first, or one session's; `state:pending` is everything waiting on a person. */
export const listAsks = (q: string, key?: string) => listAll<Ask>(key ? `${base(key)}/asks` : 'asks', 'asks', q);
export const approvalOf = (a: Ask): Approval => ({ id: a.id, tool: a.toolCall?.tool ?? '', args: a.toolCall?.args, requestedAt: Date.parse(a.createdAt) });
export const questionOf = (a: Ask): Question => ({ question: '', options: [], ...a.prompt, evidence: a.prompt?.evidence ?? null, id: a.id, askedAt: Date.parse(a.createdAt) });

/** A question's choice is an option's label, or the free text itself; an approval's is approve or reject. */
export type Resolution = { choice: string; text?: string; reason?: string };
const resolveAsk = (key: string, id: string, resolution: Resolution) =>
  apiFetch(`${base(key)}/asks/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resolution }) });
export const answerQuestion = async (key: string, id: string, resolution: Resolution) => {
  const res = await resolveAsk(key, id, resolution);
  if (res.status === 409) void dismissAskNotification(key, id);
  await json(res);
  void dismissAskNotification(key, id);
};

const STEERED = "the request was withdrawn: a person's message reached the run while it waited";

/** False when the server answers 409 because the approval is already decided, or a person's message withdrew it, so the
 * caller's view of it is stale; one withdrawn for another reason throws it, which the person is shown. */
export async function decideApproval(key: string, id: string, decision: 'approve' | 'reject', reason?: string): Promise<boolean> {
  const res = await resolveAsk(key, id, { choice: decision, ...(reason ? { reason } : {}) });
  if (res.status !== 409) {
    await json(res);
    void dismissAskNotification(key, id);
    return true;
  }
  void dismissAskNotification(key, id);
  const p = (await res.json().catch(() => null)) as { detail?: string; withdrawn?: { reason?: string } } | null;
  // The Sessions API names a withdrawal's cause in prose only, so the steered text stands in where `withdrawn.reason` is absent.
  if (p?.withdrawn?.reason === 'steered' || p?.detail === STEERED) return false;
  if (p?.detail?.startsWith('the request was withdrawn')) throw new Error(p.detail);
  return false;
}

// The distributor refuses a socket for a key it does not know, so a conversation's first message goes through invocations, which create it.
export async function postInvocation(key: string, agent: string, body: Record<string, unknown>, model?: string): Promise<void> {
  const qs = new URLSearchParams({ agent, ...(model && { model }) });
  await json(await apiFetch(`${base(key)}/invocations?${qs}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
}
export const startSession = (key: string, agent: string, input: string, model?: string) =>
  postInvocation(key, agent, { input, requestId: `ui-start:${Date.now()}` }, model);

export function socketUrl(key: string, agent?: string) {
  const url = new URL(`${base(key)}/ws${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

export type Version = { commit: string | null; builtAt: string | null };
let version: Promise<Version | null> | undefined;
// One request per page load, but a failure is not cached: a deploy restart can refuse the first read, and the next caller retries instead of staying blind.
export const getVersion = () => (version ??= apiFetch('version').then((r) => json<Version>(r)).catch(() => { version = undefined; return null; }));
export const forgetVersion = () => { version = undefined; };
