import { type IncomingMessage, type ServerResponse } from 'node:http';
import { createMcpHandler, invocationRequest, PageError, pageCursor, sendProblem, serviceHttp, tooLarge, type App, type AppContext } from '@quack/sdk';
import type { RmClient, RmEntry } from './client.ts';
import { createIngestQueue, INGEST_CONCURRENCY, type QueuedItem } from './queue.ts';
import { openStore } from './store.ts';
import { remarkableMcpTools } from './tools.ts';

export type ServiceConfig = {
  /** SQLite file on the service's volume; ':memory:' for tests. */
  dbPath: string;
  distributorUrl: string;
  /** Reaches the distributor; in the distributor's process it is an in-process call. */
  fetch?: typeof fetch;
  /** Workflow id (e.g. `remarkable.ingest`) or legacy agent name that runs ingest. */
  workflow?: string;
  agent?: string;
  client: Pick<RmClient, 'tree' | 'documents' | 'downloadPdf' | 'downloadRmdoc'>;
  now?: () => Date;
  /** Called after each document's answer is recorded; lets tests wait on it instead of polling. */
  onSettle?: (batch: string, document: string) => void;
  /** Backoff between resubmits of a wait the distributor dropped; tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** Documents ingesting at once; the rest wait in the store. */
  concurrency?: number;
  /** Emits `remarkable.document.changed` events onto the distributor event stream for `@quack/schedules`. */
  emit?: AppContext['emit'];
  /** Subscribes to `artifact.sealed` so event-triggered transcripts mark documents current in the store. */
  subscribe?: AppContext['subscribe'];
  /** Periodic sync interval in ms; when positive, polls rmfakecloud and emits events for new/changed notebooks. */
  pollIntervalMs?: number;
  /** Injectable timer seam for periodic polling tests. */
  setTimer?: (fn: () => void, ms: number) => () => void;
};

const MAX_BACKOFF_MS = 60_000;

const { send, json: readJson } = serviceHttp();


/** A request the service refuses with a problem document; `extra` rides it as RFC 9457 extension members. */
class Reject extends Error {
  status: number;
  extra?: object;
  headers?: Record<string, string>;
  constructor(status: number, detail: string, extra?: object, headers?: Record<string, string>) {
    super(detail);
    this.status = status;
    this.extra = extra;
    this.headers = headers;
  }
}

function reply(res: ServerResponse, { status, message, extra, headers }: Reject) {
  for (const [k, v] of Object.entries(headers ?? {})) res.setHeader(k, v);
  sendProblem(res, status, message, extra as Record<string, unknown> | undefined);
}

// The body must be a JSON object with no field outside `known`.
async function closedBody(req: IncomingMessage, known: string[]): Promise<Record<string, unknown>> {
  const body = (await readJson(req).catch((err) => { throw tooLarge(err) ? err : new Reject(400, 'body is not JSON'); })) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Reject(400, 'body must be a JSON object');
  const unknown = Object.keys(body).filter((k) => !known.includes(k));
  if (unknown.length) throw new Reject(400, `unknown field: ${unknown.join(', ')}`);
  return body;
}

const cursor = pageCursor('topics');

function pageArgs(params: URLSearchParams): { limit: number; after: string } {
  try {
    return { limit: cursor.pageSize(params.get('pageSize')), after: cursor.decode(params.get('pageToken')) ?? '' };
  } catch (err) {
    throw err instanceof PageError ? new Reject(400, err.message) : err;
  }
}

// A 200 only means the session answered; an unanswered result (an operator abort, say) is not an ingested document.
function failure(res: { status: number; text: string }): string | undefined {
  if (res.status < 200 || res.status >= 300) return `distributor answered ${res.status}`;
  try {
    const result = JSON.parse(res.text) as { status?: string; reason?: string; detail?: string };
    // detail carries a failed workflow's error message; the reason alone is just "failed".
    return result.status === 'unanswered' ? `session unanswered: ${result.reason ?? 'no reason'}${result.detail ? `: ${result.detail}` : ''}` : undefined;
  } catch {
    return 'distributor answer was not JSON';
  }
}

// A gateway error or reset means the hold broke, not that the run did; the same request id joins it again.
const dropped = (res: { status: number }) => res.status === 502 || res.status === 504;
const isReset = (err: unknown) => ['ECONNRESET', 'UND_ERR_SOCKET'].includes((err as { cause?: { code?: string } }).cause?.code ?? '');

// Only rmfakecloud failures are the upstream's fault; store errors and the like are this service's own.
const upstream = (err: unknown) => err instanceof Error && (err.message.startsWith('rmfakecloud') || err.message === 'fetch failed');

export function createRemarkableService(config: ServiceConfig): App & { settled(): Promise<void>; sync(): Promise<{ checked: number; emitted: number }>; stop(): Promise<void> } {
  const store = openStore(config.dbPath, config.now ?? (() => new Date()));
  const aborts = new Set<() => void>();
  let stopped = false;

  // Aborting a held request is how stop() cuts the wait; an in-process fetch has no socket to time out, and tests inject a real URL.
  const post = (url: string, body: string) => {
    const ac = new AbortController();
    const abort = () => ac.abort();
    aborts.add(abort);
    return (config.fetch ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ac.signal })
      .then(async (res) => ({ status: res.status, text: await res.text() }))
      .finally(() => aborts.delete(abort));
  };

  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); aborts.delete(done); resolve(); }
    aborts.add(done);
  }));

  // The version is the request id, so a replay (a later batch, or a resubmit after restart) joins the existing run.
  async function submit({ batch, document: id, name, version, attempt }: QueuedItem): Promise<void> {
    const target = config.workflow ? { workflow: config.workflow } : { agent: config.agent! };
    const { url, body } = invocationRequest(config.distributorUrl, { key: `remarkable:${id}`, ...target, input: JSON.stringify({ id, name, version }), requestId: attempt ? `${version}#${attempt}` : version, title: name, wait: true });
    try {
      for (let n = 0; ; n++) {
        if (stopped) return;
        const res = await post(url, body).catch((err) => (isReset(err) ? { status: 502, text: '' } : Promise.reject(err)));
        if (stopped) return;
        if (!dropped(res)) {
          store.settle(batch, id, failure(res));
          break;
        }
        await sleep(Math.min(1000 * 2 ** n, MAX_BACKOFF_MS));
      }
    } catch (err) {
      if (stopped) return;
      store.settle(batch, id, `distributor unreachable: ${(err as Error).message}`);
    }
    config.onSettle?.(batch, id);
  }

  const queue = createIngestQueue(store, submit, config.concurrency ?? INGEST_CONCURRENCY);

  // A notebook's ingest state for the page: never ingested, edited since, still running, failed, or current.
  function stateOf(d: Pick<RmEntry, 'id' | 'version'>) {
    const n = store.newest(d.id);
    if (!n) return { state: 'new' };
    if (n.version !== d.version) return { state: 'changed' };
    if (n.status === 'failed') return { state: 'failed', ...(n.error ? { error: n.error } : {}) };
    return { state: n.status === 'pending' ? 'ingesting' : 'current' };
  }
  const withState = (es: RmEntry[]): unknown[] => es.map((e) => (e.folder ? { ...e, children: withState(e.children ?? []) } : { ...e, ...stateOf(e) }));

  async function queueIngest(ids: string[], requestId?: string): Promise<{ batch: string }> {
    const original = requestId === undefined ? undefined : store.batchFor(requestId);
    if (original) return { batch: original };
    const wanted = [...new Set(ids)];
    const listed = new Map((await config.client.documents()).map((d) => [d.id, d]));
    const missing = wanted.filter((id) => !listed.has(id));
    if (missing.length) throw new Reject(404, 'unknown document ids', { ids: missing });
    // A retry is a new attempt at the same version, so the workflow starts a fresh run instead of joining the failed one.
    const jobs = wanted.map((id) => {
      const d = listed.get(id)!;
      const last = store.last(d.id, d.version);
      return { id: d.id, name: d.name, version: d.version, attempt: last?.status === 'failed' ? last.attempt + 1 : (last?.attempt ?? 0) };
    });
    const batch = store.create(jobs.map((j) => ({ document: j.id, name: j.name, version: j.version, attempt: j.attempt })), requestId);
    queue.pump();
    return { batch };
  }

  async function ingest(req: IncomingMessage): Promise<[number, unknown]> {
    const { ids, requestId } = await closedBody(req, ['ids', 'requestId']);
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((i) => typeof i === 'string' && i.length > 0)) throw new Reject(400, 'ids must be a non-empty array of document ids');
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId)) throw new Reject(400, 'requestId must be a non-empty string');
    return [202, await queueIngest(ids as string[], requestId as string | undefined)];
  }

  async function addTopic(req: IncomingMessage): Promise<[number, unknown]> {
    const raw = (await closedBody(req, ['name'])).name;
    const name = (typeof raw === 'string' ? raw : '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40) throw new Reject(400, 'name must be 1 to 40 characters');
    const existing = store.topic(name);
    if (existing) return [200, { name: existing }];
    store.addTopic(name);
    return [201, { name }];
  }

  function listTopics(url: URL): [number, unknown] {
    const { limit, after } = pageArgs(url.searchParams);
    const found = store.topicsAfter(after, limit + 1);
    const page = found.slice(0, limit);
    return [200, { topics: page, ...(found.length > limit && { nextPageToken: cursor.encode(page.at(-1)!) }) }];
  }

  async function sync(): Promise<{ checked: number; emitted: number }> {
    const docs = await config.client.documents();
    let emitted = 0;
    for (const d of docs) {
      const { state } = stateOf(d);
      if ((state !== 'new' && state !== 'changed') || store.wasEmitted(d.id, d.version)) continue;
      store.markEmitted(d.id, d.version, d.name);
      config.emit?.({
        id: `remarkable:${d.id}:${d.version}`,
        type: 'remarkable.document.changed',
        trust: 'private',
        data: { id: d.id, name: d.name, version: d.version, state },
      });
      emitted++;
    }
    return { checked: docs.length, emitted };
  }

  async function route(req: IncomingMessage): Promise<[number, unknown]> {
    const url = new URL(req.url ?? '', 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return [200, { tree: withState(await config.client.tree()) }];
    if (req.method === 'POST' && url.pathname === '/ingest') return ingest(req);
    if (req.method === 'POST' && url.pathname === '/sync') return [200, await sync()];
    if (url.pathname === '/topics') {
      if (req.method === 'POST') return addTopic(req);
      if (req.method !== 'GET') throw new Reject(405, '/topics allows GET, POST', undefined, { allow: 'GET, POST' });
      return listTopics(url);
    }
    throw new Reject(404, 'not found');
  }

  async function download(res: ServerResponse, id: string, kind: string) {
    if (!(await config.client.documents()).some((d) => d.id === id)) throw new Reject(404, `document ${id} is not in the notebook`);
    // Download before writing headers: a failure after writeHead would make the catch's send throw and kill the process.
    const body = kind === 'pdf' ? await config.client.downloadPdf(id) : await config.client.downloadRmdoc(id);
    res.writeHead(200, { 'content-type': kind === 'pdf' ? 'application/pdf' : 'application/zip' }).end(body);
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-remarkable',
    version: '1.0.0',
    tools: remarkableMcpTools({
      listTree: async () => withState(await config.client.tree()) as never,
      ingestIds: (ids, requestId) => queueIngest(ids, requestId),
    }),
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const pathname = new URL(req.url ?? '', 'http://x').pathname;
      if (pathname === '/mcp') return await mcpHandler(req, res);
      const file = req.method === 'GET' ? /^\/documents\/([^/]+)\/(pdf|rmdoc)$/.exec(pathname) : null;
      if (file) return await download(res, decodeURIComponent(file[1]), file[2]);
      send(res, ...(await route(req)));
    } catch (err) {
      if (err instanceof Reject) return reply(res, err);
      if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
      const bad = err instanceof SyntaxError || err instanceof URIError;
      sendProblem(res, bad ? 400 : upstream(err) ? 502 : 500, (err as Error).message);
    }
  }
  const unsubscribe = config.subscribe?.((session, event) => {
    if (event.type !== 'artifact.sealed' || !session.startsWith('remarkable:')) return;
    const kind = (event.data as { kind?: unknown } | undefined)?.kind;
    if (kind !== 'remarkable.transcript') return;
    const docId = session.slice('remarkable:'.length);
    const last = store.lastEmitted(docId);
    if (last && store.newest(docId)?.version !== last.version) store.recordDone(docId, last.name, last.version);
  });

  const schedule = config.setTimer ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  });
  let cancelPoll: (() => void) | undefined;
  const pollMs = config.pollIntervalMs;
  const armPoll = () => {
    if (stopped || !pollMs || pollMs <= 0) return;
    cancelPoll = schedule(() => {
      void sync().catch((err) => console.warn(`remarkable: sync failed: ${String(err)}`)).finally(armPoll);
    }, pollMs);
  };

  queue.pump();
  return {
    handle,
    sync,
    async start() {
      if (!pollMs || pollMs <= 0) return;
      await sync().catch((err) => console.warn(`remarkable: initial sync failed: ${String(err)}`));
      armPoll();
    },
    /** Resolves when every queued submission has been answered. */
    settled: () => queue.drained(),
    stop: async () => {
      stopped = true;
      cancelPoll?.();
      unsubscribe?.();
      queue.stop();
      aborts.forEach((abort) => abort());
      await queue.drained();
      store.close();
    },
  };
}
