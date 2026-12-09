import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, methodNotAllowed, safeDecode, sendProblem, serviceHttp, type App, type AppContext } from '@quack/sdk';
import { createMessagesClient, SidecarError, type MessagesClient } from './client.ts';
import { settingsProblems, type MessagesSettings } from './settings.ts';

const http = serviceHttp();
const { send } = http;

const parsePosInt = (raw: string | null): number | undefined => {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const MAX_PAIR_BODY_BYTES = 64 * 1024;

async function readOptionalJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_PAIR_BODY_BYTES) throw new SidecarError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SidecarError(400, 'malformed JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SidecarError(400, 'body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseStartPairingCookies(body: Record<string, unknown> | undefined): string | Record<string, string> | undefined {
  if (!body || Object.keys(body).length === 0) return undefined;
  const cookies = body.cookies;
  if (typeof cookies === 'string') return cookies;
  if (cookies && typeof cookies === 'object' && !Array.isArray(cookies)) return cookies as Record<string, string>;
  throw new SidecarError(400, 'cookies must be a string or an object');
}

type RouteHandler = (req: IncomingMessage, url: URL, res: ServerResponse, match: RegExpExecArray) => Promise<void>;

export function createMessagesApp(ctx: AppContext, opts: { client?: MessagesClient; fetch?: typeof fetch; timeoutMs?: number } = {}): App {
  const settings = checkedSettings<MessagesSettings>('messages', ctx.settings, settingsProblems) ?? {};
  const urlEnv = settings.urlEnv ?? 'GMESSAGES_URL';
  const tokenEnv = settings.tokenEnv ?? 'GMESSAGES_TOKEN';
  const baseUrl = settings.baseUrl ?? ctx.env[urlEnv]?.trim();
  const token = ctx.env[tokenEnv]?.trim() || undefined;
  // Sidecar lives over real HTTP, never ctx.fetch (which dispatches in-process into the distributor).
  const client = opts.client ?? (baseUrl ? createMessagesClient({ baseUrl, token, fetch: opts.fetch, timeoutMs: opts.timeoutMs }) : undefined);

  const requireClient = (): MessagesClient => {
    if (!client) throw new SidecarError(503, `Google Messages sidecar is not configured (set ${urlEnv})`);
    return client;
  };

  async function handleStatus(_req: IncomingMessage, _url: URL, res: ServerResponse) {
    if (!client) return send(res, 200, { configured: false, missingEnv: [urlEnv] });
    try {
      const status = await client.status();
      return send(res, 200, { configured: true, missingEnv: [], ...status });
    } catch (err) {
      return send(res, 200, { configured: true, missingEnv: [], state: 'error', phoneResponding: false, conversationCount: 0, messageCount: 0, error: (err as Error).message });
    }
  }

  const routes: Array<[string, RegExp, RouteHandler]> = [
    ['GET', /^\/status$/, handleStatus],
    ['POST', /^\/pair\/start$/, async (req, _u, res) => {
      const cookies = parseStartPairingCookies(await readOptionalJson(req));
      send(res, 200, await requireClient().startPairing(cookies !== undefined ? { cookies } : undefined));
    }],
    ['POST', /^\/pair\/cancel$/, async (_req, _u, res) => send(res, 200, await requireClient().cancelPairing())],
    ['POST', /^\/pair\/disconnect$/, async (_req, u, res) => send(res, 200, await requireClient().disconnect(u.searchParams.get('clearData') === 'true'))],
    ['POST', /^\/sync$/, async (_req, _u, res) => send(res, 200, await requireClient().sync())],
    ['GET', /^\/conversations$/, async (_req, u, res) => send(res, 200, await requireClient().listConversations({
      q: u.searchParams.get('q') ?? undefined,
      unreadOnly: u.searchParams.get('unreadOnly') === 'true',
      limit: parsePosInt(u.searchParams.get('limit')),
    }))],
    ['GET', /^\/conversations\/([^/]+)\/messages$/, async (_req, u, res, match) => {
      const id = safeDecode(match[1]!);
      if (id === undefined) return sendProblem(res, 400, 'invalid conversation id');
      send(res, 200, await requireClient().readMessages(id, { limit: parsePosInt(u.searchParams.get('limit')), before: parsePosInt(u.searchParams.get('before')) }));
    }],
    ['GET', /^\/search$/, async (_req, u, res) => {
      const q = u.searchParams.get('q')?.trim() ?? '';
      if (!q) return sendProblem(res, 400, 'q is required');
      send(res, 200, await requireClient().search({ q, conversationId: u.searchParams.get('conversationId') ?? undefined, limit: parsePosInt(u.searchParams.get('limit')) }));
    }],
    ['GET', /^\/unanswered$/, async (_req, u, res) => send(res, 200, await requireClient().unanswered({
      days: parsePosInt(u.searchParams.get('days')),
      limit: parsePosInt(u.searchParams.get('limit')),
    }))],
  ];

  async function dispatch(req: IncomingMessage, method: string, url: URL, res: ServerResponse): Promise<void> {
    let matchedPath = false;
    const allowed: string[] = [];
    for (const [m, re, fn] of routes) {
      const match = re.exec(url.pathname);
      if (!match) continue;
      matchedPath = true;
      allowed.push(m);
      if (m === method) return fn(req, url, res, match);
    }
    if (matchedPath) return methodNotAllowed(res, allowed.join(', '));
    return sendProblem(res, 404, 'not found');
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse) {
      try {
        await dispatch(req, req.method ?? 'GET', new URL(req.url ?? '', 'http://x'), res);
      } catch (err) {
        if (err instanceof SidecarError) return sendProblem(res, err.status >= 400 && err.status < 600 ? err.status : 502, err.message);
        sendProblem(res, 502, (err as Error).message);
      }
    },
  };
}
