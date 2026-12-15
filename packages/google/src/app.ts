import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, inProcessFetch, methodNotAllowed, safeDecode, sendProblem, serviceHttp, tooLarge, type App, type AppContext } from '@quack/sdk';
import { createCalendarClient } from './calendar.ts';
import { openGoogleDb, toPublicAccount, type AccountRecord } from './db.ts';
import { createGmailClient, type AuthFetcher } from './gmail.ts';
import { buildAuthUrl, createTokenManager, exchangeCode } from './oauth.ts';
import { settingsProblems, type GoogleSettings } from './settings.ts';
import { googleClient, googleMcpTools } from './tools.ts';
import { postOneClickUnsubscribe, type UnsubscribePoster } from './unsubscribe.ts';
import { createGoogleWatcher } from './watch.ts';

const STATE_TTL_MS = 10 * 60_000;
const MAX_BODY_BYTES = 512 * 1024;

type JsonBody = Record<string, unknown>;
type HttpError = Error & { status?: number };
const httpErr = (status: number, message: string): HttpError => Object.assign(new Error(message), { status });

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

const redirect = (res: ServerResponse, location: string) => {
  res.writeHead(302, { location, 'cache-control': 'no-store' }).end();
};

const sendHtml = (res: ServerResponse, html: string) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(html);
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function renderPopupCallbackHtml(result: { connected?: string; error?: string }, fallbackUrl: string): string {
  const payload = JSON.stringify({ type: 'quack-google-oauth', ...result }).replace(/</g, '\\u003c');
  const heading = result.connected ? 'Google account connected' : 'Google sign-in failed';
  const detail = result.connected
    ? `Connected ${result.connected}. You can close this window and return to Quack.`
    : (result.error ?? 'Could not connect Google account.');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(heading)}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:15px/1.5 system-ui,sans-serif;background:#faf9f7;color:#1c1917}
    @media(prefers-color-scheme:dark){body{background:#121110;color:#f5f5f4}.card{background:#1c1917;border-color:#292524}.btn{background:#f5f5f4;color:#1c1917}p{color:#a8a29e}}
    .card{max-width:420px;width:100%;padding:24px;border-radius:16px;border:1px solid #e7e5e4;background:#fff}
    h1{margin:0 0 8px;font-size:18px}
    p{margin:0 0 18px;color:#57534e}
    .actions{display:flex;gap:12px;align-items:center}
    .btn{appearance:none;border:0;border-radius:10px;padding:9px 14px;font:inherit;font-weight:600;background:#1c1917;color:#fff;cursor:pointer}
    a{color:inherit;font-size:14px}
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
    <div class="actions">
      <button class="btn" id="close" type="button">Return to Quack</button>
      <a href="${escapeHtml(fallbackUrl)}">Open in this tab</a>
    </div>
  </main>
  <script>
    (function () {
      var msg = ${payload};
      try { var ch = new BroadcastChannel('quack-google-oauth'); ch.postMessage(msg); ch.close(); } catch (e) {}
      try { if (window.opener) window.opener.postMessage(msg, location.origin); } catch (e) {}
      document.getElementById('close').addEventListener('click', function () { window.close(); });
      window.close();
    })();
  </script>
</body>
</html>`;
}

const http = serviceHttp({ maxBody: MAX_BODY_BYTES });

async function readJson(req: IncomingMessage): Promise<JsonBody> {
  const buf = await http.readBody(req).catch((err) => { throw tooLarge(err) ? httpErr(413, 'request body too large') : err; });
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpErr(400, 'body must be a JSON object');
    return parsed as JsonBody;
  } catch (err) {
    if ((err as HttpError).status) throw err;
    throw httpErr(400, 'malformed JSON body');
  }
}

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const reqStr = (v: unknown, field: string): string => {
  const s = optStr(v);
  if (!s) throw httpErr(400, `${field} is required`);
  return s;
};
const strArray = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : undefined);
function uiBasePath(settings: GoogleSettings | undefined): string {
  if (!settings?.publicBaseUrl) return '';
  return new URL(settings.publicBaseUrl).pathname.replace(/\/+$/, '');
}

// All-day events carry bare YYYY-MM-DD (UTC midnight); timed events carry offsets, so compare parsed instants.
const byStart = (a: { start: string }, z: { start: string }) => Date.parse(a.start) - Date.parse(z.start);

const emailPayload = (b: JsonBody) => ({
  to: reqStr(b.to, 'to'), cc: optStr(b.cc), bcc: optStr(b.bcc), subject: reqStr(b.subject, 'subject'), body: reqStr(b.body, 'body'),
  threadId: optStr(b.threadId), inReplyTo: optStr(b.inReplyTo), references: optStr(b.references),
});

const sendPayload = (b: JsonBody) => ({
  to: optStr(b.to), cc: optStr(b.cc), bcc: optStr(b.bcc), subject: optStr(b.subject), body: reqStr(b.body, 'body'),
  replyToMessageId: optStr(b.replyToMessageId), threadId: optStr(b.threadId), inReplyTo: optStr(b.inReplyTo), references: optStr(b.references),
});

const filterPayload = (b: JsonBody) => {
  const sizeComparison: 'larger' | 'smaller' | undefined =
    b.sizeComparison === 'larger' || b.sizeComparison === 'smaller' ? b.sizeComparison : undefined;
  return {
    criteria: {
      from: optStr(b.from),
      to: optStr(b.to),
      subject: optStr(b.subject),
      query: optStr(b.query),
      negatedQuery: optStr(b.negatedQuery),
      ...(typeof b.hasAttachment === 'boolean' && { hasAttachment: b.hasAttachment }),
      ...(typeof b.excludeChats === 'boolean' && { excludeChats: b.excludeChats }),
      ...(typeof b.size === 'number' && { size: b.size }),
      ...(sizeComparison && { sizeComparison }),
    },
    action: {
      addLabelIds: strArray(b.addLabelIds),
      removeLabelIds: strArray(b.removeLabelIds),
    },
  };
};

type GoogleApiErrorBody = {
  error?: string | {
    message?: string;
    errors?: Array<{ reason?: string }>;
    details?: Array<{ reason?: string }>;
  };
};

function isInsufficientScope(status: number, data: GoogleApiErrorBody | null, msg?: string): boolean {
  if (status !== 403) return false;
  const err = typeof data?.error === 'object' ? data.error : undefined;
  const reasons = [...(err?.errors ?? []), ...(err?.details ?? [])].map((e) => e.reason ?? '');
  return reasons.includes('insufficientPermissions')
    || reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')
    || /insufficient.*(permission|scope)/i.test(msg ?? '');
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
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i]!;
    if (r.status === 'fulfilled') items.push(...r.value.items);
    else errors.push({ account: accounts[i]!.email, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  }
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

  const needConfigured = () => {
    if (!configured) throw httpErr(503, `Google extension is not configured (missing ${missingEnv.join(', ')})`);
  };

  const callGoogle: AuthFetcher = async <T>(email: string, url: string, init?: RequestInit): Promise<T> => {
    needConfigured();
    const attempt = async () => {
      const token = await tokens.getAccessToken(email);
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${token}`);
      if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
      return doFetch(url, { ...init, headers });
    };
    let res = await attempt();
    if (res.status === 401) {
      tokens.invalidate(email);
      res = await attempt();
    }
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => null)) as GoogleApiErrorBody | null;
    if (!res.ok) {
      const msg = typeof data?.error === 'string' ? data.error : data?.error?.message;
      if (isInsufficientScope(res.status, data, msg)) {
        throw httpErr(403, `Google account ${email} is missing required Gmail permissions (${msg ?? 'insufficientPermissions'}). Reconnect this account on #/google to grant the updated scopes.`);
      }
      throw httpErr(res.status >= 500 ? 502 : res.status, msg ?? `Google API returned HTTP ${res.status}`);
    }
    return data as T;
  };

  const gmail = createGmailClient(callGoogle);
  const calendar = createCalendarClient(callGoogle, (ctx.deployment as { timeZone?: string }).timeZone);

  const pickOne = (ref?: string): AccountRecord => {
    const resolved = db.resolveAccount(ref);
    if (!resolved.ok) throw httpErr(400, resolved.error);
    return resolved.account;
  };

  const pickMany = (ref?: string): AccountRecord[] => {
    if (ref?.trim()) return [pickOne(ref)];
    const all = db.listAccounts();
    if (!all.length) throw httpErr(400, 'No Google accounts connected. Connect one in Quack under Google.');
    return all;
  };

  type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL, match: RegExpExecArray) => Promise<void> | void;

  const uiHash = (query: string) => `${uiBasePath(settings)}/#/google?${query}`;

  const finishAuth = (res: ServerResponse, popup: boolean, result: { connected?: string; error?: string }) => {
    const query = result.connected ? `connected=${encodeURIComponent(result.connected)}` : `error=${encodeURIComponent(result.error ?? 'oauth_failed')}`;
    const target = uiHash(query);
    if (popup) {
      sendHtml(res, renderPopupCallbackHtml(result, target));
      return;
    }
    redirect(res, target);
  };

  const handleAuthStart: RouteHandler = (req, res, url) => {
    needConfigured();
    const state = nextState();
    const redirectUri = resolveRedirectUri(settings, ctx.env, req);
    db.createState(state, now(), redirectUri, url.searchParams.get('popup') === '1');
    const loginHint = optStr(url.searchParams.get('account'));
    redirect(res, buildAuthUrl({ clientId, redirectUri, state, loginHint }));
  };

  const handleAuthCallback: RouteHandler = async (req, res, url) => {
    const state = optStr(url.searchParams.get('state'));
    const consumed = state ? db.consumeState(state, now(), STATE_TTL_MS) : { ok: false as const };
    // Popup mode lives on the CSRF state row, so missing or expired states fall back to a normal redirect.
    const popup = consumed.ok && consumed.popup;
    const oauthErr = optStr(url.searchParams.get('error'));
    if (oauthErr) return finishAuth(res, popup, { error: oauthErr });
    const code = optStr(url.searchParams.get('code'));
    if (!code || !consumed.ok) return finishAuth(res, popup, { error: 'invalid_oauth_state' });
    try {
      needConfigured();
      const redirectUri = consumed.redirectUri || resolveRedirectUri(settings, ctx.env, req);
      const got = await exchangeCode({ clientId, clientSecret, redirectUri, code, fetch: doFetch });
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
    if (!email) throw httpErr(400, 'malformed account email');
    if (req.method === 'PATCH') {
      const b = await readJson(req);
      const updated = db.updateAccount(email, { ...(typeof b.label === 'string' && { label: b.label }), ...(b.isDefault === true && { isDefault: true }) });
      if (!updated) throw httpErr(404, 'no such Google account');
      sendJson(res, 200, { account: toPublicAccount(updated) });
      return;
    }
    if (req.method === 'DELETE') {
      const removed = db.removeAccount(email);
      if (!removed) throw httpErr(404, 'no such Google account');
      tokens.invalidate(removed.email);
      await tokens.revoke(removed.refreshToken);
      sendJson(res, 200, { removed: removed.email });
      return;
    }
    methodNotAllowed(res, 'PATCH, DELETE');
  };

  const listOrCreateRoute = <T>(
    key: string,
    listFor: (email: string) => Promise<T[]>,
    createFor: (email: string, body: JsonBody) => Promise<{ status: number; payload: unknown }>,
  ): RouteHandler => async (req, res, url) => {
    if (req.method === 'GET') {
      const accounts = pickMany(optStr(url.searchParams.get('account')));
      const { items, errors } = await fanOut(accounts, async (email) => (await listFor(email)).map((item) => ({ account: email, ...item })));
      sendJson(res, 200, { [key]: items, ...(errors.length && { errors }) });
      return;
    }
    if (req.method === 'POST') {
      const b = await readJson(req);
      const out = await createFor(pickOne(optStr(b.account)).email, b);
      sendJson(res, out.status, out.payload);
      return;
    }
    methodNotAllowed(res, 'GET, POST');
  };

  const routes: Array<[string, RegExp, RouteHandler]> = [
    ['GET', /^\/status$/, (req, res) => sendJson(res, 200, { configured, missingEnv, redirectUri: resolveRedirectUri(settings, ctx.env, req), accounts: db.listAccounts().map(toPublicAccount) })],
    ['POST', /^\/sync$/, async (_req, res) => sendJson(res, 200, await watcher.sync())],
    ['GET', /^\/accounts$/, (_req, res) => sendJson(res, 200, { accounts: db.listAccounts().map(toPublicAccount) })],
    ['GET', /^\/auth\/start$/, handleAuthStart],
    ['GET', /^\/auth\/callback$/, handleAuthCallback],
    ['*', /^\/accounts\/([^/]+)$/, handleAccountRoute],
    ['POST', /^\/gmail\/search$/, async (req, res) => {
      const b = await readJson(req);
      const accounts = pickMany(optStr(b.account));
      const pageToken = optStr(b.pageToken);
      if (pageToken && accounts.length > 1) throw httpErr(400, 'pageToken requires a specific account when multiple accounts are connected');
      const searchOpts = { query: optStr(b.query), maxResults: typeof b.maxResults === 'number' ? b.maxResults : undefined, labelIds: strArray(b.labelIds), pageToken };
      if (accounts.length === 1) {
        const page = await gmail.searchPage(accounts[0]!.email, searchOpts);
        sendJson(res, 200, { messages: page.messages, ...(page.nextPageToken && { nextPageToken: page.nextPageToken }) });
        return;
      }
      const { items, errors } = await fanOut(accounts, (email) => gmail.search(email, searchOpts));
      sendJson(res, 200, { messages: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/gmail\/read$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const messages = await gmail.read(acct.email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId) });
      sendJson(res, 200, { account: acct.email, messages });
    }],
    ['*', /^\/gmail\/labels$/, listOrCreateRoute(
      'labels',
      (email) => gmail.listLabels(email),
      async (email, b) => {
        const out = await gmail.createLabel(email, reqStr(b.name, 'name'));
        return { status: out.created ? 201 : 200, payload: out };
      },
    )],
    ['POST', /^\/gmail\/drafts$/, async (req, res) => {
      const b = await readJson(req);
      sendJson(res, 201, await gmail.createDraft(pickOne(optStr(b.account)).email, emailPayload(b)));
    }],
    ['POST', /^\/gmail\/send$/, async (req, res) => {
      const b = await readJson(req);
      sendJson(res, 200, await gmail.send(pickOne(optStr(b.account)).email, sendPayload(b)));
    }],
    ['*', /^\/gmail\/filters$/, listOrCreateRoute(
      'filters',
      (email) => gmail.listFilters(email),
      async (email, b) => ({ status: 201, payload: await gmail.createFilter(email, filterPayload(b)) }),
    )],
    ['POST', /^\/gmail\/filters\/delete$/, async (req, res) => {
      const b = await readJson(req);
      sendJson(res, 200, await gmail.deleteFilter(pickOne(optStr(b.account)).email, reqStr(b.filterId, 'filterId')));
    }],
    ['POST', /^\/gmail\/modify$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const out = await gmail.modifyLabels(acct.email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds), addLabels: strArray(b.addLabels), removeLabels: strArray(b.removeLabels) });
      sendJson(res, 200, out);
    }],
    ['POST', /^\/gmail\/trash$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const out = await gmail.trash(acct.email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds) });
      sendJson(res, 200, out);
    }],
    ['POST', /^\/gmail\/preview$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      if (b.includeReplyContext === true) {
        const replyContext = await gmail.replyContext(acct.email, { replyToMessageId: optStr(b.replyToMessageId), threadId: optStr(b.threadId) });
        sendJson(res, 200, { account: acct.email, replyContext });
        return;
      }
      if (b.includeUnsubscribe === true && optStr(b.messageId)) {
        const meta = await gmail.unsubscribeMeta(acct.email, optStr(b.messageId)!);
        sendJson(res, 200, { account: acct.email, items: [{ id: meta.messageId, from: meta.from, subject: meta.subject, unsubscribe: meta.unsubscribe }] });
        return;
      }
      const items = await gmail.preview(acct.email, { messageId: optStr(b.messageId), threadId: optStr(b.threadId), messageIds: strArray(b.messageIds) });
      sendJson(res, 200, { account: acct.email, items });
    }],
    ['POST', /^\/gmail\/unsubscribe$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const meta = await gmail.unsubscribeMeta(acct.email, reqStr(b.messageId, 'messageId'));
      if (!meta.unsubscribe) {
        sendJson(res, 200, { account: meta.account, messageId: meta.messageId, from: meta.from, status: 'no_unsubscribe_header' });
        return;
      }
      if (!meta.unsubscribe.oneClick || !meta.unsubscribe.httpsUrl) {
        sendJson(res, 200, { account: meta.account, messageId: meta.messageId, from: meta.from, status: 'manual_required', httpsUrl: meta.unsubscribe.httpsUrl, mailto: meta.unsubscribe.mailto });
        return;
      }
      const posted = await postOneClickUnsubscribe(meta.unsubscribe.httpsUrl, { post: deps.unsubscribePost });
      sendJson(res, 200, { account: meta.account, messageId: meta.messageId, from: meta.from, status: posted.ok ? 'unsubscribed' : 'failed', httpStatus: posted.status, url: meta.unsubscribe.httpsUrl, ...(posted.detail && { detail: posted.detail }) });
    }],
    ['GET', /^\/calendar\/list$/, async (_req, res, url) => {
      const accounts = pickMany(optStr(url.searchParams.get('account')));
      const { items, errors } = await fanOut(accounts, (email) => calendar.listCalendars(email));
      sendJson(res, 200, { calendars: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/events$/, async (req, res) => {
      const b = await readJson(req);
      const accounts = pickMany(optStr(b.account));
      const { items, errors } = await fanOut(accounts, (email) => calendar.listEvents(email, { calendarId: optStr(b.calendarId), timeMin: optStr(b.timeMin), timeMax: optStr(b.timeMax), query: optStr(b.query), maxResults: typeof b.maxResults === 'number' ? b.maxResults : undefined }));
      items.sort(byStart);
      sendJson(res, 200, { events: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/freebusy$/, async (req, res) => {
      const b = await readJson(req);
      const timeMin = reqStr(b.timeMin, 'timeMin');
      const timeMax = reqStr(b.timeMax, 'timeMax');
      const accounts = pickMany(optStr(b.account));
      const { items, errors } = await fanOut(accounts, async (email) => (await calendar.freeBusy(email, { timeMin, timeMax, calendarIds: strArray(b.calendarIds), timeZone: optStr(b.timeZone) })).busy);
      items.sort(byStart);
      sendJson(res, 200, { busy: items, ...(errors.length && { errors }) });
    }],
    ['POST', /^\/calendar\/events\/create$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const event = await calendar.createEvent(acct.email, { calendarId: optStr(b.calendarId), summary: reqStr(b.summary, 'summary'), start: reqStr(b.start, 'start'), end: reqStr(b.end, 'end'), timeZone: optStr(b.timeZone), location: optStr(b.location), description: optStr(b.description) });
      sendJson(res, 201, { event });
    }],
    ['POST', /^\/calendar\/events\/update$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const event = await calendar.updateEvent(acct.email, { calendarId: optStr(b.calendarId), eventId: reqStr(b.eventId, 'eventId'), summary: optStr(b.summary), start: optStr(b.start), end: optStr(b.end), timeZone: optStr(b.timeZone), location: typeof b.location === 'string' ? b.location : undefined, description: typeof b.description === 'string' ? b.description : undefined });
      sendJson(res, 200, { event });
    }],
    ['POST', /^\/calendar\/events\/delete$/, async (req, res) => {
      const b = await readJson(req);
      const acct = pickOne(optStr(b.account));
      const out = await calendar.deleteEvent(acct.email, { calendarId: optStr(b.calendarId), eventId: reqStr(b.eventId, 'eventId') });
      sendJson(res, 200, out);
    }],
  ];

  const handle: App['handle'] = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    try {
      if (url.pathname === '/mcp') { await mcpHandler(req, res); return; }
      for (const [m, pattern, fn] of routes) {
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        if (m !== '*' && m !== method) { methodNotAllowed(res, m); return; }
        await fn(req, res, url, match);
        return;
      }
      sendProblem(res, 404, 'not found');
    } catch (err) {
      const status = (err as HttpError).status ?? 500;
      sendProblem(res, status, err instanceof Error ? err.message : String(err));
    }
  };

  const watcher = createGoogleWatcher({ db, gmail, calendar, emit: ctx.emit ? (ev) => ctx.emit!(ev) : undefined, now, lookaheadMin: settings?.calendarLookaheadMin });
  const pollMs = settings?.pollIntervalMs ?? 0;
  let stopTimer: (() => void) | undefined;
  let stopped = false;

  const selfReq = googleClient({ endpoint: { url: 'http://google.local', token: '' }, fetch: inProcessFetch(handle) });
  const mcpHandler = createMcpHandler({ name: 'quack-google', version: '1.0.0', tools: googleMcpTools(selfReq) });

  return {
    handle,
    start() {
      if (pollMs <= 0) return;
      const schedule = deps.setTimer ?? ((fn, ms) => { const t = setInterval(fn, ms).unref(); return () => clearInterval(t); });
      const poll = () => {
        void watcher.sync().catch((err) => console.warn(`google: watch failed: ${err instanceof Error ? err.message : String(err)}`));
      };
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
