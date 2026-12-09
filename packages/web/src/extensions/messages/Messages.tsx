import { useEffect, useState } from 'react';
import { Badge, Button, Card, PageHeader, Section, Textarea } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { cancelMessagesPairing, disconnectMessages, getMessagesStatus, startMessagesPairing, syncMessages, type MessagesStatus } from './api.ts';

const CONFIG_URL = 'https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config';

function SetupCard({ missingEnv }: { missingEnv: string[] }) {
  return (
    <Card className="flex flex-col gap-2.5">
      <h2 className="m-0 text-[15px] font-semibold text-ink">Google Messages sidecar required</h2>
      <p className="m-0 text-[13px] text-ink-2">
        Set <code className="font-mono text-xs">{missingEnv.join(', ')}</code> in the server environment pointing to the <code className="font-mono text-xs">quack-gmessages</code> container.
      </p>
    </Card>
  );
}

function GooglePairingForm({ onStart, busy }: { onStart: (cookies: string) => void; busy: boolean }) {
  const [cookies, setCookies] = useState('');

  return (
    <Card className="flex flex-col gap-3.5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Pair with Google Account</h2>
        <p className="m-0 text-[13px] text-ink-2">
          Google Messages pairs by matching an emoji on your Android phone instead of scanning a QR code.
        </p>
      </div>
      <ol className="m-0 flex flex-col gap-1.5 pl-5 text-[13px] text-ink-2">
        <li>
          On a desktop browser, open{' '}
          <a href={CONFIG_URL} target="_blank" rel="noreferrer" className="font-medium text-accent underline">
            messages.google.com/web/config
          </a>{' '}
          and sign in with the Google account used in Google Messages on your phone.
        </li>
        <li>
          Open DevTools (<kbd className="rounded border border-line bg-soft px-1 py-0.5 font-mono text-[11px]">F12</kbd> → <strong>Network</strong>), reload the page, right-click the <code className="font-mono text-xs">config</code> request, and choose <strong>Copy → Copy as cURL</strong>.
        </li>
        <li>
          Paste it below and click <strong>Start emoji pairing</strong> — then tap the matching emoji in Google Messages on your phone.
        </li>
      </ol>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (cookies.trim()) onStart(cookies.trim());
        }}
        className="flex flex-col gap-3"
      >
        <Textarea
          label="Google Messages cURL or Cookie header"
          hint="Accepts Copy as cURL, a raw Cookie header, or a JSON cookie object. Sent only to your private quack-gmessages sidecar."
          grow={false}
          rows={4}
          value={cookies}
          onChange={(e) => setCookies(e.target.value)}
          placeholder="curl 'https://messages.google.com/web/config' -b 'SID=...; HSID=...; OSID=...; SAPISID=...'"
          className="font-mono text-xs"
          disabled={busy}
        />
        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={busy || !cookies.trim()}>
            {busy ? 'Requesting emoji…' : 'Start emoji pairing'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function EmojiPairingCard({ status, onCancel, busy }: { status: MessagesStatus; onCancel: () => void; busy: boolean }) {
  return (
    <Card className="flex flex-col items-start gap-3">
      <div className="flex w-full items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Tap this emoji on your phone</h2>
        <Button size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
      <div
        role="img"
        aria-label={`Pairing emoji ${status.pairingEmoji}`}
        className="flex h-28 w-28 items-center justify-center rounded-2xl border border-line bg-soft text-6xl leading-none select-none"
      >
        {status.pairingEmoji}
      </div>
      <ol className="m-0 flex flex-col gap-1 pl-5 text-[13px] text-ink-2">
        <li>Open <strong>Google Messages</strong> on your Android phone.</li>
        <li>Tap the matching emoji in the device-pairing prompt.</li>
      </ol>
      <p className="m-0 text-xs text-muted">
        Waiting for confirmation from your phone — this page updates automatically once paired.
      </p>
    </Card>
  );
}

function PairingCard({ status, onCancel, busy }: { status: MessagesStatus; onCancel: () => void; busy: boolean }) {
  if (status.pairingEmoji) return <EmojiPairingCard status={status} onCancel={onCancel} busy={busy} />;
  return (
    <Card className="flex flex-col items-start gap-3">
      <div className="flex w-full items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Waiting for pairing prompt…</h2>
        <Button size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
      {status.qrPngDataUrl ? (
        <img src={status.qrPngDataUrl} alt="Google Messages pairing QR code" className="h-56 w-56 rounded-xl border border-line bg-white p-2" />
      ) : (
        <p className="m-0 text-sm text-muted">Starting Google Messages pairing…</p>
      )}
    </Card>
  );
}

function ConnectedCard({ status, onSync, onDisconnect, busy }: { status: MessagesStatus; onSync: () => void; onDisconnect: () => void; busy: boolean }) {
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-semibold text-ink">Android paired</span>
          <Badge tone={status.phoneResponding === false ? 'danger' : 'success'}>
            {status.phoneResponding === false ? 'Phone offline' : 'Connected'}
          </Badge>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={onSync} disabled={busy}>{busy ? 'Syncing…' : 'Sync now'}</Button>
          <Button size="sm" variant="danger" onClick={onDisconnect} disabled={busy}>Disconnect</Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-4 text-xs text-muted">
        <span>{status.conversationCount ?? 0} conversations</span>
        <span>{status.messageCount ?? 0} messages indexed</span>
        {status.lastSyncAt && <span>Last synced {new Date(status.lastSyncAt).toLocaleString()}</span>}
      </div>
    </Card>
  );
}

function MessagesBody({ status, busy, onStart, onCancel, onSync, onDisconnect, onRetry }: {
  status: MessagesStatus; busy: boolean; onStart: (cookies: string) => void; onCancel: () => void; onSync: () => void; onDisconnect: () => void; onRetry: () => void;
}) {
  if (!status.configured) return <SetupCard missingEnv={status.missingEnv} />;
  if (status.state === 'pairing') return <PairingCard status={status} busy={busy} onCancel={onCancel} />;
  if (status.state === 'connected') {
    return (
      <Section title="Google Messages">
        <ConnectedCard status={status} busy={busy} onSync={onSync} onDisconnect={onDisconnect} />
      </Section>
    );
  }
  if (status.state === 'connecting') return <Card><p className="m-0 text-sm text-ink-2">Connecting to Google Messages…</p></Card>;
  if (status.state === 'error') {
    return (
      <Card className="flex items-center justify-between gap-3">
        <p className="m-0 text-sm text-ink-2">Could not reach the Google Messages sidecar.</p>
        <Button size="sm" onClick={onRetry} disabled={busy}>Retry</Button>
      </Card>
    );
  }
  return <GooglePairingForm onStart={onStart} busy={busy} />;
}

export function Messages() {
  const { data: status, error: loadError, reload } = useLoad(getMessagesStatus, [], undefined);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);

  const polling = status?.state === 'pairing' || status?.state === 'connecting';
  useEffect(() => {
    if (!polling) return;
    const id = setInterval(reload, 3000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [polling, reload]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError('');
    try {
      await fn();
      reload();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const displayError = actionError || status?.error || (loadError === 'no such app' ? 'Messages is not enabled on this server.' : loadError);
  const lead = status?.state === 'connected'
    ? `${status.conversationCount ?? 0} conversations · ${status.messageCount ?? 0} messages`
    : 'Android SMS & RCS (read-only)';

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 pt-3 pb-16 lg:pt-8">
      <PageHeader title="Messages" lead={lead} />
      {displayError && <p role="alert" className="m-0 text-sm text-danger">{displayError}</p>}
      {status && (
        <MessagesBody
          status={status}
          busy={busy}
          onStart={(cookies) => void run(() => startMessagesPairing(cookies))}
          onCancel={() => void run(cancelMessagesPairing)}
          onSync={() => void run(syncMessages)}
          onDisconnect={() => void run(() => disconnectMessages(false))}
          onRetry={reload}
        />
      )}
    </div>
  );
}
