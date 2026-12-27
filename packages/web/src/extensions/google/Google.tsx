import { Suspense, useCallback, useEffect, useRef, useState, type RefObject, type SubmitEvent } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { lazyPick } from '../../extension.ts';
import { errMsg, plural, usePoll } from '../../format.ts';
import { installed } from '../../push.ts';
import { ActionMenu, Badge, Button, Card, EmptyState, Field, ListCard, MenuItem, PageHeader, Section } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  BRIEFING_SESSION_KEY, connectGoogleUrl, disconnectGoogleAccount, getGoogleStatus,
  getLatestBriefingDashboard, getLatestBriefingVersion, refreshBriefingDashboard, updateGoogleAccount,
  type GoogleAccount,
} from './api.ts';

const A2uiSurfaceCard = lazyPick(() => import('./A2uiSurfaceCard.tsx'), 'A2uiSurfaceCard');

type OAuthNotice = { connected?: string; error?: string };

const GOOGLE_AUTH_PREFIX = 'https://www.googleapis.com/auth/';
const IDENTITY_SCOPES = new Set(['userinfo.email', 'userinfo.profile', 'openid', 'email', 'profile']);
const CONNECTED_DATE_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const DASHBOARD_POLL_MS = 3000;
const DASHBOARD_POLL_MAX = 40;

function readCallbackNotice(): OAuthNotice {
  const hash = typeof location === 'undefined' ? '' : location.hash;
  const q = hash.includes('?') ? new URLSearchParams(hash.slice(hash.indexOf('?') + 1)) : undefined;
  return { connected: q?.get('connected') ?? undefined, error: q?.get('error') ?? undefined };
}

function useGoogleOAuthPopup(awaitingRef: RefObject<boolean>, onResult: (notice: OAuthNotice) => void, onResume: () => void) {
  useEffect(() => {
    const apply = (data: unknown) => {
      if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'quack-google-oauth') return;
      awaitingRef.current = false;
      const { connected, error } = data as OAuthNotice;
      onResult({ connected, error });
    };
    const onMessage = (e: MessageEvent) => { if (e.origin === location.origin) apply(e.data); };
    const handleResume = () => {
      if (document.visibilityState === 'hidden' || !awaitingRef.current) return;
      awaitingRef.current = false;
      onResume();
    };
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('quack-google-oauth') : undefined;
    if (channel) channel.onmessage = (e) => apply(e.data);
    window.addEventListener('message', onMessage);
    window.addEventListener('focus', handleResume);
    document.addEventListener('visibilitychange', handleResume);
    return () => {
      channel?.close();
      window.removeEventListener('message', onMessage);
      window.removeEventListener('focus', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
    };
  }, [awaitingRef, onResult, onResume]);
}

function summarizeService(tokens: string[], service: 'gmail' | 'calendar', label: string): string {
  const hits = tokens.filter((t) => t === service || t.startsWith(`${service}.`));
  return !hits.length ? '' : hits.every((t) => t.endsWith('.readonly')) ? `${label} (read-only)` : label;
}

function formatScopes(scopes: string[] | undefined): string {
  const tokens = (scopes ?? []).map((s) => s.trim().replace(GOOGLE_AUTH_PREFIX, '').toLowerCase()).filter((s) => s && !IDENTITY_SCOPES.has(s));
  if (!tokens.length) return '';
  const parts = [summarizeService(tokens, 'gmail', 'Gmail'), summarizeService(tokens, 'calendar', 'Calendar')].filter(Boolean);
  for (const o of new Set(tokens.filter((t) => t !== 'gmail' && !t.startsWith('gmail.') && t !== 'calendar' && !t.startsWith('calendar.')))) parts.push(o);
  return parts.length === 2 ? `${parts[0]} & ${parts[1]}` : parts.join(', ');
}

function formatConnectedAt(value: number | string | undefined): string {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? CONNECTED_DATE_FMT.format(new Date(ms)) : '';
}

const accountDisplayName = (a: GoogleAccount) => ((a.label ?? '').trim() ? `${(a.label ?? '').trim()} (${a.email})` : a.email);

function pageLead(accounts: GoogleAccount[]) {
  const base = plural(accounts.length, 'connected account');
  const errored = accounts.filter((a) => a.lastError).length;
  if (!errored) return base;
  return (
    <span className="inline-flex flex-wrap items-center gap-2 tabular-nums">
      <span>{base}</span>
      <Badge tone="danger">{`${errored} ${errored === 1 ? 'needs' : 'need'} reconnect`}</Badge>
    </span>
  );
}

function AccountErrorBanner({ accounts, onReconnect }: { accounts: GoogleAccount[]; onReconnect: (email: string) => void }) {
  const single = accounts.length === 1 ? accounts[0] : undefined;
  return (
    <section aria-label="Account connection issues" className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-danger-line bg-danger-bg px-3.5 py-2.5 text-danger">
      <p className="m-0 min-w-0 flex-1 text-sm">
        {single
          ? `${accountDisplayName(single)} needs reconnection — daily briefings may be incomplete or stale.`
          : `${accounts.length} accounts need reconnection (${accounts.map(accountDisplayName).join(', ')}) — daily briefings may be incomplete or stale.`}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {accounts.map((a) => (
          <Button key={a.email} size="sm" variant="danger" onClick={() => onReconnect(a.email)}>
            {single ? 'Reconnect' : `Reconnect ${(a.label ?? '').trim() || a.email}`}
          </Button>
        ))}
      </div>
    </section>
  );
}

function AccountSummary({ account, nickname, detailText, detailTitle }: { account: GoogleAccount; nickname: string; detailText: string; detailTitle: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="truncate text-[14.5px] font-semibold text-ink">{nickname || account.email}</span>
        {account.isDefault && <Badge tone="success">Default</Badge>}
        {account.lastError && <Badge tone="danger">Reconnect needed</Badge>}
      </div>
      {nickname && <span className="truncate text-xs text-ink-2">{account.email}</span>}
      {account.lastError && <p className="m-0 mt-0.5 text-xs text-danger">{account.lastError}</p>}
      <p title={detailTitle} className="m-0 mt-0.5 truncate text-xs text-muted">{detailText}</p>
    </div>
  );
}

function AccountRow({ account, onUpdated, onReconnect, onError }: {
  account: GoogleAccount; onUpdated: () => void; onReconnect: () => void; onError: (m: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [label, setLabel] = useState(account.label ?? '');
  const [busy, setBusy] = useState(false);
  const nickname = (account.label ?? '').trim();
  const connected = formatConnectedAt(account.connectedAt);
  const detailText = formatScopes(account.scopes) || 'Writes require approval';
  const detailTitle = [connected && `Connected ${connected}`, 'Writes require approval'].filter(Boolean).join(', ');

  const runBusy = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); onUpdated(); } catch (err) { onError(errMsg(err)); } finally { setBusy(false); }
  };

  const saveLabel = (e: SubmitEvent) => {
    e.preventDefault();
    void runBusy(async () => { await updateGoogleAccount(account.email, { label }); setEditing(false); });
  };

  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <div className="flex items-start gap-3">
        <AccountSummary account={account} nickname={nickname} detailText={detailText} detailTitle={detailTitle} />
        <div className="flex flex-none items-center gap-2">
          {connected && <span className="hidden text-xs tabular-nums text-muted sm:inline">{`Connected ${connected}`}</span>}
          {account.lastError && (
            <Button size="sm" variant="danger" aria-label={`Reconnect ${account.email}`} onClick={onReconnect}>Reconnect</Button>
          )}
          <ActionMenu label={`Actions for ${account.email}`}>
            <MenuItem onSelect={() => { setLabel(account.label); setEditing((v) => !v); }}>Edit label</MenuItem>
            {!account.isDefault && <MenuItem onSelect={() => void updateGoogleAccount(account.email, { isDefault: true }).then(onUpdated, (e) => onError(errMsg(e)))}>Set as default</MenuItem>}
            <MenuItem onSelect={onReconnect}>Reconnect</MenuItem>
            <MenuItem tone="danger" onSelect={() => setConfirmDisconnect(true)}>Disconnect</MenuItem>
          </ActionMenu>
        </div>
      </div>
      {confirmDisconnect && (
        <ConfirmDialog
          title={`Disconnect ${account.email}?`}
          message="Quack will stop accessing Gmail and Calendar for this account until you reconnect it."
          confirmLabel={busy ? 'Disconnecting…' : 'Disconnect'}
          danger
          busy={busy}
          onCancel={() => { if (!busy) setConfirmDisconnect(false); }}
          onConfirm={() => void runBusy(async () => { await disconnectGoogleAccount(account.email); setConfirmDisconnect(false); })}
        />
      )}
      {editing && (
        <form onSubmit={saveLabel} className="flex flex-wrap items-end gap-2 pt-1">
          <Field label="Nickname" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. personal or work" wrapperClassName="min-w-44 flex-1" />
          <Button type="submit" size="sm" variant="primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          <Button size="sm" onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      )}
    </li>
  );
}

function BriefingDashboardSection({ onError }: { onError: (m: string) => void }) {
  const { data: artifact, error: loadError, reload } = useLoad(getLatestBriefingDashboard, [], undefined);
  const [refreshing, setRefreshing] = useState(false);
  const prevHashRef = useRef<string | undefined>(undefined);
  const attemptsRef = useRef(0);

  usePoll(refreshing, async () => {
    attemptsRef.current += 1;
    try {
      const latest = await getLatestBriefingVersion();
      if (latest?.hash && latest.hash !== prevHashRef.current) {
        setRefreshing(false);
        reload();
        return;
      }
      if (attemptsRef.current >= DASHBOARD_POLL_MAX) {
        setRefreshing(false);
        onError('The briefing did not seal a new dashboard.');
      }
    } catch (err) {
      setRefreshing(false);
      onError(errMsg(err));
    }
  }, DASHBOARD_POLL_MS);

  const triggerRefresh = async () => {
    onError('');
    prevHashRef.current = artifact?.hash;
    attemptsRef.current = 0;
    setRefreshing(true);
    try {
      await refreshBriefingDashboard();
    } catch (err) {
      setRefreshing(false);
      onError(errMsg(err));
    }
  };

  return (
    <Section
      title="Daily dashboard"
      action={
        <div className="flex items-center gap-2">
          <a href={`#/s/${encodeURIComponent(BRIEFING_SESSION_KEY)}`} className="text-xs font-medium text-link no-underline hover:underline">Briefing session</a>
          {artifact && <Button size="sm" disabled={refreshing} onClick={() => void triggerRefresh()}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>}
        </div>
      }
    >
      {loadError && <p role="alert" className="m-0 text-xs text-danger">{loadError}</p>}
      {artifact ? (
        <Suspense fallback={null}><A2uiSurfaceCard artifact={artifact} bare /></Suspense>
      ) : (
        <Card className="flex flex-col items-start gap-2.5">
          <p className="m-0 text-sm text-ink-2">No email &amp; calendar dashboard yet. Generate one now or wait for the 7:00 AM daily briefing.</p>
          <Button size="sm" variant="primary" disabled={refreshing} onClick={() => void triggerRefresh()}>
            {refreshing ? 'Generating…' : 'Generate dashboard'}
          </Button>
        </Card>
      )}
    </Section>
  );
}

function ConnectedAccountsSection({ accounts, onUpdated, onReconnect, onError }: {
  accounts: GoogleAccount[]; onUpdated: () => void; onReconnect: (email: string) => void; onError: (m: string) => void;
}) {
  return (
    <Section title="Connected accounts">
      {accounts.length === 0 ? (
        <EmptyState title="No Google accounts connected yet." detail="Connect one or more Google accounts so Quack can read your email and calendar. Every modification requires your approval." />
      ) : (
        <ListCard>
          {accounts.map((a) => (
            <AccountRow key={a.email} account={a} onUpdated={onUpdated} onReconnect={() => onReconnect(a.email)} onError={onError} />
          ))}
        </ListCard>
      )}
    </Section>
  );
}

export function Google() {
  const { data: status, error: loadError, reload } = useLoad(getGoogleStatus, [], undefined);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState<OAuthNotice>(readCallbackNotice);
  const awaitingOAuthRef = useRef(false);

  useEffect(() => {
    if (typeof location !== 'undefined' && location.hash.includes('?')) {
      history.replaceState(null, '', location.hash.slice(0, location.hash.indexOf('?')));
    }
  }, []);

  const handlePopupResult = useCallback((next: OAuthNotice) => {
    setActionError('');
    setNotice(next);
    reload();
  }, [reload]);
  useGoogleOAuthPopup(awaitingOAuthRef, handlePopupResult, reload);

  const startConnect = (account?: string) => {
    if (installed() && window.open(connectGoogleUrl(account, { popup: true }), '_blank')) {
      awaitingOAuthRef.current = true;
      return;
    }
    location.assign(connectGoogleUrl(account));
  };

  const handleUpdated = () => { setActionError(''); reload(); };
  const displayError = actionError || notice.error || (loadError === 'no such app' ? 'Google is not enabled on this server.' : loadError);
  const erroredAccounts = status?.configured ? status.accounts.filter((a) => a.lastError) : [];

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 pt-3 pb-16 lg:pt-8">
      <PageHeader
        title="Google"
        lead={status ? pageLead(status.accounts) : 'Gmail & Calendar'}
        actions={status?.configured ? <Button variant="primary" onClick={() => startConnect()}>Connect account</Button> : undefined}
      />
      {notice.connected && (
        <p role="status" className="m-0 rounded-xl border border-line bg-success-bg/50 px-3.5 py-2.5 text-sm text-success">Connected {notice.connected}.</p>
      )}
      {displayError && <p role="alert" className="m-0 text-sm text-danger">{displayError}</p>}
      {status && !status.configured && (
        <Card className="flex flex-col gap-2.5">
          <h2 className="m-0 text-[15px] font-semibold text-ink">Google OAuth setup required</h2>
          <p className="m-0 text-[13px] text-ink-2">
            Set <code className="font-mono text-xs">{status.missingEnv.join(', ')}</code> in the server environment, then register this Authorized Redirect URI in Google Cloud Console:
          </p>
          <code className="block overflow-x-auto rounded-lg bg-soft px-3 py-2 font-mono text-xs text-ink">{status.redirectUri}</code>
          <p className="m-0 text-xs text-muted">
            Enable the Gmail API and Google Calendar API, and set the OAuth consent screen publishing status to In production (unverified) so refresh tokens do not expire after 7 days.
          </p>
        </Card>
      )}
      {erroredAccounts.length > 0 && <AccountErrorBanner accounts={erroredAccounts} onReconnect={startConnect} />}
      {status?.configured && status.accounts.length > 0 && <BriefingDashboardSection onError={setActionError} />}
      {status?.configured && <ConnectedAccountsSection accounts={status.accounts} onUpdated={handleUpdated} onReconnect={startConnect} onError={setActionError} />}
    </div>
  );
}
