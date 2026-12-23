// The distributor's HTTP API as the CLI uses it: the same routes as packages/web/src/api.ts.
import { randomUUID } from 'node:crypto';
import type { ConfigSnapshot, ExtensionConfigView, MasterKeyStatus, ProviderConfigView, ProviderTestResult, SecretRef, SecretWrite } from '@quack/sdk';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export type Client = ReturnType<typeof client>;
export type SessionSummary = { key: string; agent: string; state: string; pendingAsks?: number; title?: string; lastActivity?: string };
export type AskSummary = { id: string; session?: string; type: string; createdAt?: string; toolCall?: { tool?: string }; prompt?: { question?: string } };
export type ArtifactSummary = { session?: string; kind: string; version: number; sealedAt?: string; summary?: string; content?: string };
export type VerdictCheck = { criterion: string; id: string; met: number | null; weight: 'gate' | number; notes?: string[]; label?: string };
export type Verdict = { passed: boolean; limitReached?: boolean; cap?: string; score: number; rubric?: string; gatesFailed?: string[]; checks: VerdictCheck[] };
export type LedgerEntry = { kind: string; version: number; verdict?: Verdict | null };
export type AgentSummary = { name: string; version?: string | number };
export type ViewItem = { entry?: { model?: Array<{ role: string; content: unknown }> } };
export type Paged<K extends string, T> = Record<K, T[]> & { nextPageToken?: string };
type GeneralConfigPatch = { defaultModel?: string; fallbackModel?: string; defaultPermissions?: 'auto' | 'ask' };
type ProviderWrite = { name?: string; baseUrl: string; api?: string; apis?: string[]; capacity?: number; hide?: string[]; apiKey?: SecretWrite };
type ProviderTestRequest = { id?: string; baseUrl?: string; api?: string; apiKey?: SecretWrite };
type ExtensionConfigPatch = { values?: Record<string, unknown>; secrets?: Record<string, SecretWrite> };
type ExtensionSearchHit = { name: string; version: string; description: string; author?: string; date?: string };
type Frame = { type: string; error?: string; items?: unknown[]; live?: { run?: unknown }; artifacts?: LedgerEntry[]; submissionId?: string; status?: string };
/** The paging every list of the Sessions API shares; `q` is Lucene, so values from people go through escapeTerm. */
export type Page = { q?: string; orderBy?: string; pageSize?: string; pageToken?: string };

const query = (p: Page) => {
  const s = new URLSearchParams(Object.entries(p).filter((e): e is [string, string] => !!e[1])).toString();
  return s ? `?${s}` : '';
};

/** Every row of a list, following nextPageToken to the end, for a read that must be whole. */
export async function whole<K extends string, T>(get: (p: Page) => Promise<Paged<K, T>>, field: K, p: Page = {}): Promise<T[]> {
  const rows: T[] = [];
  for (let pageToken: string | undefined; ;) {
    const page = await get({ ...p, pageToken });
    rows.push(...page[field]);
    if (!page.nextPageToken) return rows;
    pageToken = page.nextPageToken;
  }
}

const SOCKET_MS = 10_000;
const INVOKE_ATTEMPTS = 3;

export function client(root: string, adminToken?: string, socketMs = SOCKET_MS) {
  root = root.replace(/\/+$/, '');
  const path = (key: string) => `sessions/${encodeURIComponent(key)}`;
  const under = (key?: string) => (key ? `${path(key)}/` : '');

  async function call<T = unknown>(route: string, method = 'GET', body?: object | null, token = adminToken): Promise<T> {
    const hasBody = body !== undefined;
    const headers = { ...(hasBody && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) };
    const res = await fetch(`${root}/${route}`, { method, headers, body: hasBody ? JSON.stringify(body) : undefined }).catch((e: Error) => {
      throw new ApiError(`cannot reach ${root}: ${e.cause instanceof Error ? e.cause.message : e.message}`, 0);
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const msg = typeof data?.detail === 'string' ? data.detail : typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`;
      throw new ApiError(msg, res.status);
    }
    return data as T;
  }

  // Resolves with the first frame `want` returns a value for; a close or error before that rejects.
  // `ms` 0 waits without a deadline, for a stream that ends when the run does.
  function socket<T>(key: string, onOpen: ((ws: WebSocket) => void) | undefined, want: (frame: Frame) => T | undefined, ms = socketMs): Promise<T> {
    const url = new URL(`${root}/${path(key)}/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const fail = (m: string) => { clearTimeout(timer); ws.close(); reject(new ApiError(m, 0)); };
      const timer = ms ? setTimeout(() => fail(`cannot reach ${url.origin}: no answer in ${ms / 1000}s`), ms) : undefined;
      ws.onopen = () => onOpen?.(ws);
      ws.onerror = () => fail(`cannot reach ${url.origin}`);
      ws.onclose = () => fail('connection closed before the server answered');
      ws.onmessage = ({ data }) => {
        const frame = JSON.parse(String(data)) as Frame;
        if (frame.type === 'error') return fail(frame.error ?? 'socket error');
        const got = want(frame);
        if (got === undefined) return;
        clearTimeout(timer);
        ws.onclose = null;
        ws.close();
        resolve(got);
      };
    });
  }

  return {
    sessions: (p: Page): Promise<Paged<'sessions', SessionSummary>> => call(`sessions${query(p)}`),
    session: async (key: string): Promise<SessionSummary> => call(path(key)),
    agents: async (): Promise<AgentSummary[]> => (await call<{ agents: AgentSummary[] }>('agents')).agents,
    extensions: (): Promise<{ nodes: Array<{ name: string; source: string; state: string; requires: string[]; optional: string[]; peers: string[]; dependents: string[] }>; edges: Array<{ from: string; to: string; kind: 'requires' | 'optional' | 'peers' }>; loadOrder: string[] }> => call('extensions'),
    loadExtension: (name: string): Promise<unknown> => call(`extensions/${encodeURIComponent(name)}/load`, 'POST', { includeDeps: true }),
    unloadExtension: (name: string, cascade = false): Promise<unknown> => call(`extensions/${encodeURIComponent(name)}/unload`, 'POST', { cascade }),
    installExtension: (spec: string, load = true): Promise<unknown> => call('extensions/install', 'POST', { spec, load }),
    removeExtension: (name: string, cascade = false): Promise<unknown> => call(`extensions/${encodeURIComponent(name)}${cascade ? '?cascade=true' : ''}`, 'DELETE'),
    searchExtensions: (q: string): Promise<{ query: string; results: ExtensionSearchHit[] }> => call(`extensions/search?q=${encodeURIComponent(q)}`),
    config: (): Promise<ConfigSnapshot> => call('config'),
    updateGeneralConfig: (patch: GeneralConfigPatch): Promise<{ general: ConfigSnapshot['general'] }> => call('config/general', 'PATCH', patch),
    saveProvider: (id: string, body: ProviderWrite): Promise<{ provider: ProviderConfigView }> => call(`config/providers/${encodeURIComponent(id)}`, 'PUT', body),
    deleteProvider: (id: string): Promise<{ ok: true }> => call(`config/providers/${encodeURIComponent(id)}`, 'DELETE'),
    testProvider: (body: ProviderTestRequest): Promise<ProviderTestResult> => call('config/providers/test', 'POST', body),
    updateExtensionConfig: (name: string, patch: ExtensionConfigPatch): Promise<{ extension: ExtensionConfigView }> => call(`config/extensions/${encodeURIComponent(name)}`, 'PATCH', patch),
    setSecret: (scope: string, key: string, body: SecretWrite): Promise<{ ok: true; ref: SecretRef }> => call(`config/secrets/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`, 'PUT', body),
    deleteSecret: (scope: string, key: string): Promise<{ ok: true }> => call(`config/secrets/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`, 'DELETE'),
    rotateMasterKey: (): Promise<{ masterKey: MasterKeyStatus }> => call('config/rotate-key', 'POST'),
    completeOnboarding: (): Promise<{ onboardingNeeded: false }> => call('config/onboarding/complete', 'POST'),
    exportConfig: (): Promise<Record<string, unknown>> => call('config/export'),
    version: (): Promise<unknown> => call('version'),
    /** Pending and past asks of one session, or of every session without a key. */
    asks: (p: Page, key?: string): Promise<Paged<'asks', AskSummary>> => call(`${under(key)}asks${query(p)}`),
    artifacts: (p: Page, key?: string): Promise<Paged<'artifacts', ArtifactSummary>> => call(`${under(key)}artifacts${query(p)}`),
    messages: async (key: string, limit: number): Promise<Array<{ role: string; text: string }>> =>
      (await call<{ messages: Array<{ role: string; text: string }> }>(`${path(key)}/messages?limit=${limit}`)).messages,
    exported: async (key: string): Promise<unknown> => call(`${path(key)}/export`),
    resolve: (key: string, id: string, resolution: { choice: string; text?: string; reason?: string }) =>
      call<{ state?: string }>(`${path(key)}/asks/${encodeURIComponent(id)}`, 'PATCH', { resolution }),
    abort: (key: string) => call(`${path(key)}/abort`, 'POST'),
    resume: (key: string) => call(`${path(key)}/resume`, 'POST'),
    rename: (key: string, title: string) => call(path(key), 'PATCH', { title }),
    archive: (key: string) => call(path(key), 'PATCH', { state: 'archived' }),
    unarchive: (key: string) => call(path(key), 'PATCH', { state: 'stopped' }),
    /** The distributor creates the session on its first invocation. With `wait` the answer is the run's outcome; a long run holds the request open. */
    invoke: async (key: string, input: string, o: { agent?: string; wait?: boolean } = {}): Promise<{ status: string; answer?: string; reason?: string; detail?: string }> => {
      const route = `${path(key)}/invocations${o.agent ? `?agent=${encodeURIComponent(o.agent)}` : ''}`;
      // One id per logical request: a retry after a dropped connection joins the run the first attempt started.
      const body = { input, requestId: `cli:${randomUUID()}`, wait: o.wait };
      for (let attempt = 1; ; attempt++) {
        try {
          return await call(route, 'POST', body);
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 0) || attempt >= INVOKE_ATTEMPTS) throw e;
        }
      }
    },
    /** Calls `onFrame` for every view frame and resolves when the run is over (at once if none is running). */
    follow: (key: string, onFrame: (items: ViewItem[] | undefined) => void) =>
      socket<true>(key, undefined, (f) => (f.type !== 'view' ? undefined : (onFrame(f.items as ViewItem[] | undefined), f.live?.run === undefined ? true : undefined)), 0),
    remove: (key: string) => call(path(key), 'DELETE'),
    /** The session's sealed versions as its socket sends them, with the judge's verdicts, which REST rows do not carry. */
    ledger: (key: string) => socket<LedgerEntry[]>(key, undefined, (f) => (f.type === 'artifacts' ? f.artifacts : undefined)),
    /** A GET of an extension app's route, `route` starting with / and carrying its own query. It sends no bearer:
     * the app gateway takes one only as a session's launch credential and refuses the admin token with 401. */
    app: (name: string, route: string): Promise<unknown> => call(`apps/${encodeURIComponent(name)}${route}`, 'GET', undefined, ''),
    /** Returns once the server accepts the message; the run is not streamed. A steer goes into the running turn instead of queueing behind it. */
    send: (key: string, input: string, whenBusy?: 'steer') =>
      socket<{ submissionId: string; status: string }>(key, (ws) => ws.send(JSON.stringify({ type: 'input', input, whenBusy })), (f) => (f.type === 'accepted' ? (f as { submissionId: string; status: string }) : undefined)),
    /** False when `id` is not a queued follow-up. The server acknowledges a withdraw only by pushing the queue without it. */
    // shortcut: a follow-up the run takes during the withdraw also leaves the queue and reads as withdrawn; fine until the socket acks withdraws.
    withdraw: (key: string, id: string) => {
      let open: WebSocket;
      let asked = false;
      return socket<boolean>(key, (ws) => (open = ws), (f) => {
        if (f.type !== 'queued') return undefined;
        if (!((f.items ?? []) as Array<{ id: string }>).some((i) => i.id === id)) return asked;
        if (!asked) open.send(JSON.stringify({ type: 'withdraw', id }));
        asked = true;
        return undefined;
      });
    },
  };
}
