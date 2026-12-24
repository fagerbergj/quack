import type { IncomingMessage, ServerResponse } from 'node:http';
import { methodNotAllowed, PageError, pageCursor, safeDecode, sendProblem, serviceHttp, type App } from '@quack/sdk';
import { realClock } from './gate.ts';
import { LeaseLedger, LeaseTokenMismatchError, type LedgerConfig } from './ledger.ts';
import { resolveCapacity } from './limits.ts';

export type ServiceConfig = {
  /** SQLite file on the service's volume; ':memory:' for tests. */
  dbPath: string;
  /** Capacity per endpoint, for example { "local": 6 }. */
  capacity: Record<string, number>;
  leaseTtlMs?: number;
  now?: () => number;
  setTimer?: LedgerConfig['setTimer'];
};

const { send } = serviceHttp();
const endpointsCursor = pageCursor('capacity-endpoints');
const ENDPOINTS_DEFAULT_LIMIT = 50;
const ENDPOINTS_MAX_LIMIT = 200;

function parseEndpointsLimit(raw: string | null): number {
  if (raw === null) return ENDPOINTS_DEFAULT_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > ENDPOINTS_MAX_LIMIT) throw new BadRequest(`limit must be an integer from 1 to ${ENDPOINTS_MAX_LIMIT}`);
  return n;
}

function parseEndpointsCursor(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  if (!raw) throw new BadRequest('invalid cursor');
  try {
    return endpointsCursor.decode(raw);
  } catch (err) {
    throw err instanceof PageError ? new BadRequest(err.message) : err;
  }
}

const LEASE = /^\/endpoints\/([^/]+)\/leases\/([^/:]+)(:heartbeat)?$/;
const ENDPOINT = /^\/endpoints\/([^/]+)$/;

class BadRequest extends Error {}
const decode = (segment: string) => {
  const decoded = safeDecode(segment);
  if (decoded === undefined) throw new BadRequest(`${segment} is not valid percent-encoding`);
  return decoded;
};

const tokenOf = (req: IncomingMessage): string | undefined => {
  const raw = req.headers['x-lease-token'];
  return Array.isArray(raw) ? raw[0] : raw;
};

export function createCapacityService(config: ServiceConfig): Omit<App, 'stop'> & { stop(): void } {
  const ledger = new LeaseLedger({ dbPath: config.dbPath, capacity: config.capacity, ttlMs: config.leaseTtlMs ?? 30_000, now: config.now ?? Date.now, setTimer: config.setTimer ?? ((fn, ms) => realClock.setTimer(fn, ms)) });

  // `ahead` is the place the client last saw: the acquire is held until that changes. A client that hangs up drops its place.
  async function acquire(endpoint: string, holder: string, ahead: string | null, res: ServerResponse) {
    if (ahead === null) return send(res, 200, ledger.acquire(endpoint, holder));
    if (!/^\d{1,9}$/.test(ahead)) throw new BadRequest('ahead must be a non-negative integer');
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const lease = await ledger.wait(endpoint, holder, Number(ahead), gone.signal).catch((err) => { if (!gone.signal.aborted) throw err; });
    if (lease) send(res, 200, lease);
  }

  function lease(method: string, endpoint: string, holder: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'PUT') return acquire(endpoint, holder, url.searchParams.get('ahead'), res);
    if (method === 'DELETE') return (ledger.release(endpoint, holder, tokenOf(req)), res.writeHead(204).end());
    if (method !== 'GET') return methodNotAllowed(res, 'DELETE, GET, PUT');
    const found = ledger.lease(endpoint, holder);
    return found ? send(res, 200, found) : sendProblem(res, 404, 'no lease for this holder');
  }

  function heartbeat(method: string, endpoint: string, holder: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const found = ledger.heartbeat(endpoint, holder, tokenOf(req));
    if (!found) return sendProblem(res, 404, 'no lease for this holder; acquire again');
    return found.state === 'queued' ? sendProblem(res, 409, 'the lease is queued, not held') : send(res, 200, found);
  }

  function resolve(method: string, url: URL, res: ServerResponse) {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const provider = url.searchParams.get('provider')?.trim();
    if (!provider) return sendProblem(res, 422, 'provider query parameter is required');
    const model = url.searchParams.get('model')?.trim() || undefined;
    return send(res, 200, resolveCapacity(provider, model, ledger.capacity()));
  }

  function listEndpoints(url: URL) {
    const p = url.searchParams;
    if (!p.has('limit') && !p.has('cursor')) return { endpoints: ledger.endpoints() };
    const limit = parseEndpointsLimit(p.get('limit'));
    const after = parseEndpointsCursor(p.get('cursor'));
    const sorted = ledger.endpoints().sort((a, b) => (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0));
    const remaining = after !== undefined ? sorted.filter((e) => e.endpoint > after) : sorted;
    const endpoints = remaining.slice(0, limit);
    const nextCursor = remaining.length > limit && endpoints.length ? endpointsCursor.encode(endpoints.at(-1)!.endpoint) : undefined;
    return { endpoints, ...(nextCursor && { nextCursor }) };
  }

  function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '', 'http://x');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const one = LEASE.exec(path);
    if (one) return one[3] ? heartbeat(method, decode(one[1]!), decode(one[2]!), req, res) : lease(method, decode(one[1]!), decode(one[2]!), url, req, res);
    if (path === '/endpoints') return method === 'GET' ? send(res, 200, listEndpoints(url)) : methodNotAllowed(res, 'GET');
    if (path === '/limits') return method === 'GET' ? send(res, 200, { capacity: ledger.capacity() }) : methodNotAllowed(res, 'GET');
    if (path === '/resolve') return resolve(method, url, res);
    const endpoint = ENDPOINT.exec(path);
    if (!endpoint) return sendProblem(res, 404, 'not found');
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const view = ledger.endpoint(decode(endpoint[1]!));
    return view ? send(res, 200, view) : sendProblem(res, 404, 'no such gated endpoint');
  }

  // An unhandled rejection would kill the process, so a disk fault answers 500 instead.
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof LeaseTokenMismatchError) return sendProblem(res, 403, err.message, { code: 'lease_token_mismatch' });
      sendProblem(res, err instanceof BadRequest ? 400 : 500, (err as Error).message);
    }
  };
  return { handle, stop: () => ledger.close() };
}
