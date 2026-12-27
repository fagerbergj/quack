import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest, checkedSettings, createMcpHandler, escapeHtml, HttpError, inProcessFetch, methodNotAllowed,
  notFound, safeDecode, sendError, sendProblem, serviceHttp, type App, type AppContext,
} from '@quack/sdk';
import { createCalendarClient, RSVP_RESPONSES, SEND_UPDATES_MODES, type RsvpResponse, type SendUpdates } from './calendar.ts';
import { openGoogleDb, toPublicAccount, type AccountRecord } from './db.ts';
import { createGmailClient, type AuthFetcher } from './gmail.ts';
import { buildAuthUrl, createTokenManager, exchangeCode } from './oauth.ts';
import { settingsProblems, type GoogleSettings } from './settings.ts';
import { googleClient, googleMcpTools } from './tools.ts';
import { postOneClickUnsubscribe, type UnsubscribePoster } from './unsubscribe.ts';
import { createGoogleWatcher } from './watch.ts';

const STATE_TTL_MS = 10 * 60_000;
const http = serviceHttp({ maxBody: 512 * 1024 });
const { send } = http;
type JsonBody = Record<string, unknown>;

const redirect = (res: ServerResponse, location: string) => void res.writeHead(302, { location, 'cache-control': 'no-store' }).end();
const sendHtml = (res: ServerResponse, html: string) =>
  void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(html);

function renderPopupCallbackHtml(result: { connected?: string; error?: string }, fallbackUrl: string): string {
  const payload = JSON.stringify({ type: 'quack-google-oauth', ...result }).replace(/</g, '\\u003c');
  const heading = result.connected ? 'Google account connected' : 'Google sign-in failed';
  const detail = result.connected
    ? `Connected ${result.connected}. You can close this window and return to Quack.`
    : (result.error ?? 'Could not connect Google account.');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(heading)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:15px/1.5 system-ui,sans-serif;background:#faf9f7;color:#1c1917}@media(prefers-color-scheme:dark){body{background:#121110;color:#f5f5f4}.card{background:#1c1917;border-color:#292524}.btn{background:#f5f5f4;color:#1c1917}p{color:#a8a29e}}.card{max-width:420px;width:100%;padding:24px;border-radius:16px;border:1px solid #e7e5e4;background:#fff}h1{margin:0 0 8px;font-size:18px}p{margin:0 0 18px;color:#57534e}.actions{display:flex;gap:12px;align-items:center}.btn{appearance:none;border:0;border-radius:10px;padding:9px 14px;font:inherit;font-weight:600;background:#1c1917;color:#fff;cursor:pointer}a{color:inherit;font-size:14px}</style>
</head>
<body>
  <main class="card"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(detail)}</p>
    <div class="actions"><button class="btn" id="close" type="button">Return to Quack</button><a href="${escapeHtml(fallbackUrl)}">Open in this tab</a></div>
  </main>
  <script>(function(){var msg=${payload};try{var ch=new BroadcastChannel('quack-google-oauth');ch.postMessage(msg);ch.close();}catch(e){}try{if(window.opener)window.opener.postMessage(msg,location.origin);}catch(e){}document.getElementById('close').addEventListener('click',function(){window.close();});window.close();})();</script>
</body></html>`;
}

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const reqStr = (v: unknown, field: string): string => {
  const s = optStr(v);
  if (!s) throw badRequest(`${field} is required`);
  return s;
};
const strArray = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : undefined);
const uiBasePath = (s: GoogleSettings | undefined) => (s?.publicBaseUrl ? new URL(s.publicBaseUrl).pathname.replace(/\/+$/, '') : '');
// All-day events carry bare YYYY-MM-DD (UTC midnight); timed events carry offsets, so compare parsed instants.
const byStart = (a: { start: string }, z: { start: string }) => Date.parse(a.start) - Date.parse(z.start);

const emailPayload = (b: JsonBody) => ({
  to: reqStr(b.to, 'to'), cc: optStr(b.cc), bcc: optStr(b.bcc), subject: reqStr(b.subject, 'subject'), body: reqStr(b.body, 'body'),
  threadId: optStr(b.threadId), inReplyTo: optStr(b.inReplyTo), references: optStr(b.references),
});

const filterPayload = (b: JsonBody) => ({
  criteria: {
    from: optStr(b.from), to: optStr(b.to), subject: optStr(b.subject), query: optStr(b.query), negatedQuery: optStr(b.negatedQuery),
    ...(typeof b.hasAttachment === 'boolean' && { hasAttachment: b.hasAttachment }),
  },
  action: { addLabelIds: strArray(b.addLabelIds), removeLabelIds: strArray(b.removeLabelIds) },
});

type GoogleApiErrorBody = { error?: string | { message?: string; errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string }> } };

function isInsufficientScope(status: number, data: GoogleApiErrorBody | null, msg?: string): boolean {
  if (status !== 403) return false;
  const err = typeof data?.error === 'object' ? data.error : undefined;
  const reasons = [...(err?.errors ?? []), ...(err?.details ?? [])].map((e) => e.reason ?? '');
  return reasons.includes('insufficientPermissions') || reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || /insufficient.*(permission|scope)/i.test(msg ?? '');
}

function resolveRedirectUri(settings: GoogleSettings | undefined, env: NodeJS.ProcessEnv, req?: IncomingMessage): string {
  const explicit = settings?.redirectUri ?? env.GOOGLE_REDIRECT_URI;
  if (explicit) return explicit;
  if (settings?.publicBaseUrl) return `${settings.publicBaseUrl.replace(/\/+$/, '')}/apps/google/auth/callback`;
  const proto = String(req?.headers['x-forwarded-proto'] ?? 'http').split(',')[0]!.trim();
  const host = String(req?.headers['x-forwarded-host'] ?? req?.headers.host ?? 'localhost:8080').split(',')[0]!.trim();
  return `${proto}://${host}/apps/google/auth/callback`;
}

async function fanOut<T>(accounts: AccountRecord[], fn: (email: string) => Promise<T[]>): Promise<{ items: T[]; errors: Array<{ account: string; error: string }> }> {
  const settled = await Promise.allSettled(accounts.map(async (a) => ({ email: a.email, items: await fn(a.email) })));
  const items: T[] = [];
  const errors: Array<{ account: string; error: string }> = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') items.push(...r.value.items);
    else errors.push({ account: accounts[i]!.email, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  });
  return { items, errors };
}

export type GoogleAppDeps = {
  googleFetch?: typeof fetch;
  unsubscribePost?: UnsubscribePoster;
  now?: () => number;
  randomState?: () => string;
  setTimer?: (fn: () => void, ms: number) => () => void;
};

/** Builds the `/apps/google` service: OAuth2 account manager plus Gmail and Calendar API proxy routes. */
export function createGoogleApp(ctx: AppContext, deps: GoogleAppDeps = {}): App {
  const settings = checkedSettings<GoogleSettings | undefined>('google', ctx.settings, settingsProblems);
  const clientIdEnv = settings?.clientIdEnv ?? 'GOOGLE_CLIENT_ID';
  const clientSecretEnv = settings?.clientSecretEnv ?? 'GOOGLE_CLIENT_SECRET';
  const clientId = ctx.env[clientIdEnv]?.trim() ?? '';
  const clientSecret = ctx.env[clientSecretEnv]?.trim() ?? '';
  const configured = Boolean(clientId && clientSecret);
  const missingEnv = [!clientId && clientIdEnv, !clientSecret && clientSecretEnv].filter(Boolean) as string[];
  const doFetch = deps.googleFetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nextState = deps.randomState ?? (() => randomBytes(24).toString('hex'));
  const db = openGoogleDb(ctx.dbPath);
  const tokens = createTokenManager(db, { clientId, clientSecret, fetch: doFetch, now });

  const needConfigured = () => { if (!configured) throw new HttpError(503, `Google extension is not configured (missing ${missingEnv.join(', ')})`); };

  const callGoogle: AuthFetcher = async <T>(email: string, url: string, init?: RequestInit): Promise<T> => {
    needConfigured();
    const attempt = async () => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${await tokens.getAccessToken(email)}`);
      if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
      return doFetch(url, { ...init, headers });
    };
    let res = await attempt();
    if (res.status === 401) { tokens.invalidate(email); res = await attempt(); }
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => null)) as GoogleApiErrorBody | null;
    if (!res.ok) {
      const msg = typeof data?.error === 'string' ? data.error : data?.error?.message;
      if (isInsufficientScope(res.status, data, msg)) {
        throw new HttpError(403, `Google account ${email} is missing required permissions (${msg ?? 'insufficientPermissions'}). Reconnect this account on #/google to grant the updated scopes.`);
      }
      throw new HttpError(res.status >= 500 ? 502 : res.status, msg ?? `Google API returned HTTP ${res.status}`);
    }
    return data as T;
  };

  const gmail = createGmailClient(callGoogle);
  const calendar = createCalendarClient(callGoogle, (ctx.deployment as { timeZone?: string }).timeZone);

  const pickOne = (ref?: string): AccountRecord => {
    const resolved = db.resolveAccount(ref);
    if (!resolved.ok) throw badRequest(resolved.error);
    return resolved.account;
  };
  const pickMany = (ref?: string): AccountRecord[] => {
    if (ref?.trim()) return [pickOne(ref)];
    const all = db.listAccounts();
    if (!all.length) throw badRequest('No Google accounts connected. Connect one in Quack under Google.');
    return all;
  };

  type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL, match: RegExpExecArray) => Promise<void> | void;
  const readObj = (req: IncomingMessage) => http.jsonObject(req, { optional: true });
  const postOne = (fn: (email: string, b: JsonBody) => Promise<unknown>, status = 200): RouteHandler =>
    async (req, res) => { const b = await readObj(req); send(res, status, await fn(pickOne(optStr(b.account)).email, b)); };

  const finishAuth = (res: ServerResponse, popup: boolean, result: { connected?: string; error?: string }) => {
    const q = result.connected ? `connected=${encodeURIComponent(result.connected)}` : `error=${encodeURIComponent(result.error ?? 'oauth_failed')}`;
    const target = `${uiBasePath(settings)}/#/google?${q}`;
    return popup ? sendHtml(res, renderPopupCallbackHtml(result, target)) : redirect(res, target);
  };

  const handleAuthStart: RouteHandler = (req, res, url) => {
    needConfigured();
    const state = nextState();
    const redirectUri = resolveRedirectUri(settings, ctx.env, req);
    db.createState(state, now(), redirectUri, url.searchParams.get('popup') === '1');
    redirect(res, buildAuthUrl({ clientId, redirectUri, state, loginHint: optStr(url.searchParams.get('account')) }));
  };

  const handleAuthCallback: RouteHandler = async (req, res, url) => {
    const state = optStr(url.searchParams.get('state'));
    const consumed = state ? db.consumeState(state, now(), STATE_TTL_MS) : { ok: false as const };
    const popup = consumed.ok && consumed.popup;
    const oauthErr = optStr(url.searchParams.get('error'));
    if (oauthErr) return finishAuth(res, popup, { error: oauthErr });
    const code = optStr(url.searchParams.get('code'));
    if (!code || !consumed.ok) return finishAuth(res, popup, { error: 'invalid_oauth_state' });
    try {
      needConfigured();
      const got = await exchangeCode({ clientId, clientSecret, redirectUri: consumed.redirectUri || resolveRedirectUri(settings, ctx.env, req), code, fetch: doFetch });
      const acct = db.upsertAccount({ email: got.email, refreshToken: got.refreshToken, scopes: got.scopes, connectedAt: now() });
      tokens.seed(got.email, got.accessToken, got.expiresIn);
      ctx.emit?.({ id: `google:account:${acct.email}:${acct.connectedAt}`, type: 'google.account.connected', trust: 'private', at: acct.connectedAt, data: { account: acct.email, label: acct.label } });
      finishAuth(res, popup, { connected: got.email });
    } catch (err) {
      finishAuth(res, popup, { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleAccountRoute: RouteHandler = async (req, res, _url, match) => {
    const email = safeDecode(match[1]!);
    if (!email) throw badRequest('malformed account email');
    if (req.method === 'PATCH') {
      const b = await readObj(req);
      const updated = db.updateAccount(email, { ...(typeof b.label === 'string' && { label: b.label }), ...(b.isDefault === true && { isDefault: true }) });
      if (!updated) throw notFound('no such Google account');
      return send(res, 200, { account: toPublicAccount(updated) });
    }
    if (req.method !== 'DELETE') return methodNotAllowed(res, 'PATCH, DELETE');
    const removed = db.removeAccount(email);
    if (!removed) throw notFound('no such Google account');
    tokens.invalidate(removed.email);
    await tokens.revoke(removed.refreshToken);
    send(res, 200, { removed: removed.email });
  };

  const listOrCreateRoute = <T>(key: string, listFor: (email: string) => Promise<T[]>, createFor: (email: string, b: JsonBody) => Promise<{ status: number; payload: unknown }>): RouteHandler =>
    async (req, res, url) => {
      if (req.method === 'GET') {
        const { items, errors } = await fanOut(pickMany(optStr(url.searchParams.get('account'))), async (email) => (await listFor(email)).map((item) => ({ account: email, ...item })));
        return send(res, 200, { [key]: items, ...(errors.length && { errors }) });
      }
      if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const b = await readObj(req);
      const out = await createFor(pickOne(optStr(b.account)).email, b);
      send(res, out.status, out.payload);
    };

  const routes: Array<[string, RegExp, RouteHandler]> = [
    ['GET', /^\/status$/, (req, res) => send(res, 200, { configured, missingEnv, redirectUri: resolveRedirectUri(settings, ctx.env, req), accounts: db.listAccounts().map(toPublicAccount) })],
    ['POST', /^\/sync$/, async (_req, res) => send(res, 200, await watcher.sync())],
    ['GET', /^\/accounts$/, (_req, res) => send(res, 200, { accounts: db.listAccounts().map(toPublicAccount) })],
    ['GET', /^\/auth\/start$/, handleAuthStart],
    ['GET', /^\/auth\/callback$/, handleAuthCallback],
    ['*', /^\/accounts\/([^/]+)$/, handleAccountRoute],
    ['POST', /^\/gmail\/search$/, async (req, res) => {
      const b = await readObj(req);
      const accounts = pickMany(optStr(b.account));
      const pageToken = optStr(b.pageToken);
      if (pageToken && accounts.length > 1) throw badRequest('pageToken requires a specific account when multiple accounts are connected');
      const opts = { query: optStr(b.query), maxResults: typeof b.maxResults === 'number' ? b.maxResults : undefined, labelIds: strArray(b.labelIds), pageToken };
      if (accounts.length === 1) {
        const page = await gmail.searchPage(accounts[0]!.email, opts);
        return send(res, 200, { messages: page.messages, ...(page.nextPageToken && { nextPageToken: page.nextPageToken }) });
      }
      const { items, errors } = await fanOut(accounts, (email) => gmail.search(email, opts));
      send(res, 200, { messages: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/gmail\/read$/, postOne(async (email, b) => ({ account: email, messages: await gmail.read(email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId) }) }))],
    ['*', /^\/gmail\/labels$/, listOrCreateRoute('labels', (e) => gmail.listLabels(e), async (e, b) => {
      const out = await gmail.createLabel(e, reqStr(b.name, 'name'));
      return { status: out.created ? 201 : 200, payload: out };
    })],
    ['POST', /^\/gmail\/drafts$/, postOne((e, b) => gmail.createDraft(e, emailPayload(b)), 201)],
    ['*', /^\/gmail\/filters$/, listOrCreateRoute('filters', (e) => gmail.listFilters(e), async (e, b) => ({ status: 201, payload: await gmail.createFilter(e, filterPayload(b)) }))],
    ['POST', /^\/gmail\/filters\/delete$/, postOne((e, b) => gmail.deleteFilter(e, reqStr(b.filterId, 'filterId')))],
    ['POST', /^\/gmail\/modify$/, postOne((e, b) => gmail.modifyLabels(e, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds), addLabels: strArray(b.addLabels), removeLabels: strArray(b.removeLabels) }))],
    ['POST', /^\/gmail\/trash$/, postOne((e, b) => gmail.trash(e, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds) }))],
    ['POST', /^\/gmail\/preview$/, postOne(async (email, b) => {
      if (b.includeUnsubscribe === true && optStr(b.messageId)) {
        const meta = await gmail.unsubscribeMeta(email, optStr(b.messageId)!);
        return { account: email, items: [{ id: meta.messageId, from: meta.from, subject: meta.subject, unsubscribe: meta.unsubscribe }] };
      }
      return { account: email, items: await gmail.preview(email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds) }) };
    })],
    ['POST', /^\/gmail\/unsubscribe$/, postOne(async (email, b) => {
      const meta = await gmail.unsubscribeMeta(email, reqStr(b.messageId, 'messageId'));
      const base = { account: meta.account, messageId: meta.messageId, from: meta.from };
      if (!meta.unsubscribe) return { ...base, status: 'no_unsubscribe_header' };
      if (!meta.unsubscribe.oneClick || !meta.unsubscribe.httpsUrl) {
        return { ...base, status: 'manual_required', httpsUrl: meta.unsubscribe.httpsUrl, mailto: meta.unsubscribe.mailto };
      }
      const posted = await postOneClickUnsubscribe(meta.unsubscribe.httpsUrl, { post: deps.unsubscribePost });
      return { ...base, status: posted.ok ? 'unsubscribed' : 'failed', httpStatus: posted.status, url: meta.unsubscribe.httpsUrl, ...(posted.detail && { detail: posted.detail }) };
    })],
    ['GET', /^\/calendar\/list$/, async (_req, res, url) => {
      const { items, errors } = await fanOut(pickMany(optStr(url.searchParams.get('account'))), (e) => calendar.listCalendars(e));
      send(res, 200, { calendars: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/events$/, async (req, res) => {
      const b = await readObj(req);
      const { items, errors } = await fanOut(pickMany(optStr(b.account)), (e) => calendar.listEvents(e, { calendarId: optStr(b.calendarId), timeMin: optStr(b.timeMin), timeMax: optStr(b.timeMax), query: optStr(b.query), maxResults: typeof b.maxResults === 'number' ? b.maxResults : undefined }));
      items.sort(byStart);
      send(res, 200, { events: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/freebusy$/, async (req, res) => {
      const b = await readObj(req);
      const [timeMin, timeMax] = [reqStr(b.timeMin, 'timeMin'), reqStr(b.timeMax, 'timeMax')];
      const { items, errors } = await fanOut(pickMany(optStr(b.account)), async (e) => (await calendar.freeBusy(e, { timeMin, timeMax, calendarIds: strArray(b.calendarIds), timeZone: optStr(b.timeZone) })).busy);
      items.sort(byStart);
      send(res, 200, { busy: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/events\/create$/, postOne(async (e, b) => ({ event: await calendar.createEvent(e, { calendarId: optStr(b.calendarId), summary: reqStr(b.summary, 'summary'), start: reqStr(b.start, 'start'), end: reqStr(b.end, 'end'), timeZone: optStr(b.timeZone), location: optStr(b.location), description: optStr(b.description) }) }), 201)],
    ['POST', /^\/calendar\/events\/get$/, postOne(async (e, b) => ({ event: await calendar.getEvent(e, { calendarId: optStr(b.calendarId), eventId: reqStr(b.eventId, 'eventId') }) }))],
    ['POST', /^\/calendar\/events\/update$/, postOne(async (e, b) => ({ event: await calendar.updateEvent(e, { calendarId: optStr(b.calendarId), eventId: reqStr(b.eventId, 'eventId'), summary: optStr(b.summary), start: optStr(b.start), end: optStr(b.end), timeZone: optStr(b.timeZone), location: typeof b.location === 'string' ? b.location : undefined, description: typeof b.description === 'string' ? b.description : undefined }) }))],
    ['POST', /^\/calendar\/events\/respond$/, postOne(async (e, b) => {
      const responseStatus = reqStr(b.responseStatus, 'responseStatus') as RsvpResponse;
      if (!RSVP_RESPONSES.includes(responseStatus)) throw badRequest(`responseStatus must be one of: ${RSVP_RESPONSES.join(', ')}`);
      const rawSend = optStr(b.sendUpdates);
      const sendUpdates = (rawSend ?? 'all') as SendUpdates;
      if (rawSend && !SEND_UPDATES_MODES.includes(sendUpdates)) throw badRequest(`sendUpdates must be one of: ${SEND_UPDATES_MODES.join(', ')}`);
      const event = await calendar.respondEvent(e, {
        calendarId: optStr(b.calendarId),
        eventId: reqStr(b.eventId, 'eventId'),
        responseStatus,
        comment: typeof b.comment === 'string' ? b.comment : undefined,
        sendUpdates,
      });
      return { event, responseStatus, sendUpdates };
    })],
    ['POST', /^\/calendar\/events\/delete$/, postOne((e, b) => calendar.deleteEvent(e, { calendarId: optStr(b.calendarId), eventId: reqStr(b.eventId, 'eventId') }))],
  ];

  const handle: App['handle'] = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    try {
      if (url.pathname === '/mcp') return await mcpHandler(req, res);
      for (const [m, pattern, fn] of routes) {
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        if (m !== '*' && m !== method) return methodNotAllowed(res, m);
        return await fn(req, res, url, match);
      }
      sendProblem(res, 404, 'not found');
    } catch (err) {
      sendError(res, err);
    }
  };

  const watcher = createGoogleWatcher({ db, gmail, calendar, emit: ctx.emit ? (ev) => ctx.emit!(ev) : undefined, now, lookaheadMin: settings?.calendarLookaheadMin });
  const pollMs = settings?.pollIntervalMs ?? 0;
  let stopTimer: (() => void) | undefined;
  let stopped = false;

  const mcpHandler = createMcpHandler({
    name: 'quack-google', version: '1.0.0',
    tools: googleMcpTools(googleClient({ endpoint: { url: 'http://google.local', token: '' }, fetch: inProcessFetch(handle) })),
  });

  return {
    handle,
    start() {
      if (pollMs <= 0) return;
      const schedule = deps.setTimer ?? ((fn, ms) => { const t = setInterval(fn, ms).unref(); return () => clearInterval(t); });
      const poll = () => void watcher.sync().catch((err) => console.warn(`google: watch failed: ${err instanceof Error ? err.message : String(err)}`));
      poll();
      stopTimer = schedule(poll, pollMs);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      stopTimer?.();
      stopTimer = undefined;
      db.close();
    },
  };
}
