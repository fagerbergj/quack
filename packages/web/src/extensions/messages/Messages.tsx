import { useEffect, useState } from 'react';
import { Badge, Button, Card, EmptyState, PageHeader, Section } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { cancelMessagesPairing, disconnectMessages, getMessagesStatus, startMessagesPairing, syncMessages, type MessagesStatus } from './api.ts';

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

function PairingCard({ status, onCancel, onError, busy }: { status: MessagesStatus; onCancel: () => void; onError: (m: string) => void; busy: boolean }) {
  const [copied, setCopied] = useState(false);
  const shareUrl = typeof location === 'undefined' ? '' : location.href;
  const canShare = Boolean(shareUrl && typeof navigator !== 'undefined' && typeof navigator.share === 'function');
  const canCopy = Boolean(shareUrl && typeof navigator !== 'undefined' && navigator.clipboard && 'writeText' in navigator.clipboard);

  const copyLink = async () => {
    if (!canCopy) return;
    await navigator.clipboard.writeText(shareUrl).then(
      () => {
        onError('');
        setCopied(true);
      },
      () => onError('Could not copy the pairing link.'),
    );
  };

  const shareLink = async () => {
    if (!canShare) return;
    try {
      await navigator.share({ title: 'Pair Google Messages in Quack', text: 'Open on another screen to scan with Google Messages.', url: shareUrl });
    } catch {
      // User dismissed the system share sheet.
    }
  };

  return (
    <Card className="flex flex-col items-start gap-3">
      <div className="flex w-full items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Scan QR code with Android</h2>
        <Button size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
      {status.qrPngDataUrl ? (
        <img src={status.qrPngDataUrl} alt="Google Messages pairing QR code" className="h-56 w-56 rounded-xl border border-line bg-white p-2" />
      ) : (
        <p className="m-0 text-sm text-muted">Generating QR code…</p>
      )}
      {(canShare || canCopy) && (
        <div className="flex flex-wrap items-center gap-2">
          {canShare && <Button size="sm" onClick={() => void shareLink()}>Share to another device</Button>}
          {canCopy && <Button size="sm" onClick={() => void copyLink()}>{copied ? 'Link copied' : 'Copy pairing link'}</Button>}
        </div>
      )}
      <ol className="m-0 flex flex-col gap-1 pl-5 text-[13px] text-ink-2">
        <li>Open <strong>Google Messages</strong> on your Android phone.</li>
        <li>Tap your profile icon, then choose <strong>Device pairing</strong>.</li>
        <li>Tap <strong>QR code scanner</strong> and point it at the code above.</li>
      </ol>
      <p className="m-0 text-xs text-muted">
        Using Quack on the phone you want to pair? Open this link on a computer or second screen to scan — the live QR code stays synced automatically.
      </p>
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

function MessagesBody({ status, busy, onCancel, onSync, onDisconnect, onRetry, onError }: {
  status: MessagesStatus; busy: boolean; onCancel: () => void; onSync: () => void; onDisconnect: () => void; onRetry: () => void; onError: (m: string) => void;
}) {
  if (!status.configured) return <SetupCard missingEnv={status.missingEnv} />;
  if (status.state === 'pairing') return <PairingCard status={status} busy={busy} onCancel={onCancel} onError={onError} />;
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
  return (
    <EmptyState
      title="No phone paired yet."
      detail="Pair Google Messages by QR code so Quack can read your SMS and RCS threads and spot unanswered texts."
    />
  );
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
  const canPair = Boolean(status?.configured && status.state !== 'connected' && status.state !== 'pairing' && status.state !== 'error');

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 pt-3 pb-16 lg:pt-8">
      <PageHeader
        title="Messages"
        lead={lead}
        actions={canPair ? <Button variant="primary" disabled={busy} onClick={() => void run(startMessagesPairing)}>Pair Android phone</Button> : undefined}
      />
      {displayError && <p role="alert" className="m-0 text-sm text-danger">{displayError}</p>}
      {status && (
        <MessagesBody
          status={status}
          busy={busy}
          onCancel={() => void run(cancelMessagesPairing)}
          onSync={() => void run(syncMessages)}
          onDisconnect={() => void run(() => disconnectMessages(false))}
          onRetry={reload}
          onError={setActionError}
        />
      )}
    </div>
  );
}
