import type { GoogleDb } from './db.ts';

// gmail.modify covers read, send, drafts, labels, and trash while withholding permanent delete; gmail.settings.basic covers mail filters.
// Calendar scopes cover calendar list, event CRUD, and freebusy without calendar deletion or sharing.
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.freebusy',
] as const;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const EXPIRY_MARGIN_MS = 60_000;

export type OAuthClientConfig = {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
};

/** Builds the Google OAuth2 authorization URL, prompting account selection and offline refresh consent. */
export function buildAuthUrl(opts: { clientId: string; redirectUri: string; state: string; loginHint?: string }): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: opts.loginHint ? 'consent' : 'select_account consent',
    include_granted_scopes: 'true',
    scope: GOOGLE_SCOPES.join(' '),
    state: opts.state,
    ...(opts.loginHint && { login_hint: opts.loginHint }),
  });
  return `${AUTH_URL}?${params}`;
}

type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };

async function postForm<T>(doFetch: typeof fetch, url: string, body: Record<string, string>): Promise<{ ok: boolean; status: number; data: T | null }> {
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const data = (await res.json().catch(() => null)) as T | null;
  return { ok: res.ok, status: res.status, data };
}

/** Exchanges an authorization code for tokens and resolves the account email via Google's userinfo endpoint. */
export async function exchangeCode(opts: {
  clientId: string; clientSecret: string; redirectUri: string; code: string; fetch?: typeof fetch;
}): Promise<{ email: string; accessToken: string; refreshToken: string; expiresIn: number; scopes: string[] }> {
  const doFetch = opts.fetch ?? fetch;
  const tok = await postForm<TokenReply>(doFetch, TOKEN_URL, {
    code: opts.code,
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    redirect_uri: opts.redirectUri,
    grant_type: 'authorization_code',
  });
  if (!tok.ok || !tok.data?.access_token) {
    throw new Error(tok.data?.error_description ?? tok.data?.error ?? `token exchange failed (HTTP ${tok.status})`);
  }
  if (!tok.data.refresh_token) {
    throw new Error('Google did not return a refresh token; revoke existing access in Google Account and reconnect');
  }
  const infoRes = await doFetch(USERINFO_URL, { headers: { authorization: `Bearer ${tok.data.access_token}` } });
  const info = (await infoRes.json().catch(() => null)) as { email?: string } | null;
  if (!infoRes.ok || !info?.email) throw new Error(`could not read Google account email (HTTP ${infoRes.status})`);
  const scopes = (tok.data.scope ?? GOOGLE_SCOPES.join(' ')).split(' ').filter(Boolean);
  return { email: info.email.toLowerCase(), accessToken: tok.data.access_token, refreshToken: tok.data.refresh_token, expiresIn: tok.data.expires_in ?? 3600, scopes };
}

export type TokenManager = ReturnType<typeof createTokenManager>;

/** Caches short-lived access tokens per account and deduplicates concurrent refreshes. */
export function createTokenManager(db: GoogleDb, cfg: OAuthClientConfig) {
  const doFetch = cfg.fetch ?? fetch;
  const now = cfg.now ?? Date.now;
  const cache = new Map<string, { token: string; expiresAt: number }>();
  const inflight = new Map<string, Promise<string>>();

  async function refresh(email: string): Promise<string> {
    const account = db.getAccount(email);
    if (!account) throw new Error(`Google account ${email} is no longer connected`);
    const reply = await postForm<TokenReply>(doFetch, TOKEN_URL, {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: account.refreshToken,
      grant_type: 'refresh_token',
    });
    if (!reply.ok || !reply.data?.access_token) {
      const code = reply.data?.error ?? `HTTP ${reply.status}`;
      const msg = code === 'invalid_grant'
        ? `Google session expired or revoked for ${account.email}; reconnect in Quack under Google.`
        : `Google token refresh failed for ${account.email}: ${reply.data?.error_description ?? code}`;
      if (code === 'invalid_grant') db.setAccountError(account.email, msg);
      throw new Error(msg);
    }
    if (account.lastError) db.setAccountError(account.email, null);
    const expiresAt = now() + (reply.data.expires_in ?? 3600) * 1000;
    cache.set(account.email, { token: reply.data.access_token, expiresAt });
    return reply.data.access_token;
  }

  return {
    seed(email: string, token: string, expiresInSec: number) {
      cache.set(email.toLowerCase(), { token, expiresAt: now() + expiresInSec * 1000 });
    },
    invalidate(email: string) {
      cache.delete(email.toLowerCase());
    },
    async getAccessToken(email: string): Promise<string> {
      const key = email.toLowerCase();
      const cached = cache.get(key);
      if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > now()) return cached.token;
      const pending = inflight.get(key);
      if (pending) return pending;
      const next = refresh(key).finally(() => inflight.delete(key));
      inflight.set(key, next);
      return next;
    },
    async revoke(refreshToken: string): Promise<void> {
      await postForm(doFetch, REVOKE_URL, { token: refreshToken }).catch(() => undefined);
    },
  };
}
