import { useId, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg, plural, relativeTime } from '../../format.ts';
import { Alert, Badge, Button, IconButton, IconTile, StatusStrip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getSentryIssue,
  triageSentryIssue,
  updateSentryIssue,
  type SentryBreadcrumb,
  type SentryEventDetail,
  type SentryIssue,
  type SentryIssueDetail,
  type SentryIssueStatus,
  type SentryStackFrame,
} from './api.ts';
import { ExternalIcon, levelTone, safeExternalUrl, ShieldAlertIcon, statusTone } from './formatters.tsx';

function StackFramesSection({ frames }: { frames: readonly SentryStackFrame[] }) {
  if (!frames.length) return null;
  const display = [...frames].reverse();
  return (
    <section aria-label="Stack trace" className="border-t border-line pt-3.5">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted uppercase">Stack trace</h3>
        <span className="text-[11px] text-muted">Most recent call first</span>
      </div>
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {display.map((frame, idx) => {
          const loc = frame.lineNo !== undefined
            ? `${frame.filename}:${frame.lineNo}${frame.colNo !== undefined ? `:${frame.colNo}` : ''}`
            : frame.filename;
          return (
            <li
              key={`${frame.filename}:${frame.lineNo ?? idx}:${idx}`}
              className={`rounded-xl border px-3 py-2 ${frame.inApp ? 'border-danger/30 bg-danger-bg/50' : 'border-line bg-soft/60'}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-xs font-semibold text-ink">{frame.function}</span>
                {frame.inApp && <Badge tone="danger" shape="tag">in-app</Badge>}
              </div>
              <div className="mt-0.5 truncate font-mono text-[11.5px] text-muted">{loc}</div>
              {frame.contextLine && (
                <pre className="mt-1.5 mb-0 overflow-x-auto rounded-lg bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink">
                  {frame.contextLine}
                </pre>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function TagsSection({ event, repo }: { event?: SentryEventDetail; repo?: string }) {
  const pills: Array<{ key: string; value: string }> = [];
  const seen = new Set<string>();
  const add = (key: string, value?: string) => {
    if (!value || seen.has(key)) return;
    seen.add(key);
    pills.push({ key, value });
  };
  add('environment', event?.environment);
  add('release', event?.release);
  add('repo', repo);
  add('url', event?.url);
  for (const tag of event?.tags ?? []) add(tag.key, tag.value);
  if (!pills.length) return null;

  return (
    <section aria-label="Event tags" className="border-t border-line pt-3.5">
      <h3 className="m-0 mb-2 text-[11px] font-semibold tracking-wider text-muted uppercase">Context &amp; tags</h3>
      <div className="flex flex-wrap gap-1.5">
        {pills.map((p) => (
          <span key={p.key} className="inline-flex max-w-full items-center gap-1 rounded-lg bg-soft px-2 py-0.5 text-xs">
            <span className="font-medium text-muted">{p.key}</span>
            <span className="truncate font-mono text-[11.5px] text-ink">{p.value}</span>
          </span>
        ))}
      </div>
    </section>
  );
}

function BreadcrumbsSection({ breadcrumbs }: { breadcrumbs: readonly SentryBreadcrumb[] }) {
  if (!breadcrumbs.length) return null;
  return (
    <section aria-label="Breadcrumbs" className="border-t border-line pt-3.5">
      <h3 className="m-0 mb-2 text-[11px] font-semibold tracking-wider text-muted uppercase">Breadcrumbs</h3>
      <ul className="m-0 list-none divide-y divide-line rounded-xl border border-line bg-soft/40 p-0">
        {breadcrumbs.map((b, idx) => (
          <li key={`${b.timestamp ?? idx}-${idx}`} className="flex items-start justify-between gap-2 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {b.category && <span className="font-mono font-semibold text-ink">{b.category}</span>}
                {b.level && <Badge tone={levelTone(b.level)} shape="tag">{b.level}</Badge>}
              </div>
              {b.message && <div className="mt-0.5 break-words text-ink-2">{b.message}</div>}
            </div>
            {b.timestamp && (
              <span className="flex-none font-mono text-[11px] tabular-nums text-muted">
                {relativeTime(b.timestamp)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueDetailBody({ detail, busy, onTriage, onStatus }: {
  detail: SentryIssueDetail;
  busy: string | null;
  onTriage: () => void;
  onStatus: (status: SentryIssueStatus) => void;
}) {
  const { issue, latestEvent, repo } = detail;
  const externalUrl = safeExternalUrl(issue.permalink);
  const isUnresolved = issue.status === 'unresolved';

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={levelTone(issue.level)} shape="tag">{issue.level}</Badge>
          <Badge tone={statusTone(issue.status)}>{issue.status}</Badge>
          <Badge tone="neutral">{issue.project.name}</Badge>
          <span className="text-xs tabular-nums text-muted">{plural(issue.count, 'event')}</span>
          {issue.lastSeen && <span className="text-xs text-muted">Last seen {relativeTime(issue.lastSeen)}</span>}
        </div>
        {externalUrl && (
          <a
            href={externalUrl}
            target="_blank"
            rel="noreferrer"
            className="focus-ring inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-link no-underline hover:underline"
          >
            <span>Open issue</span>
            <ExternalIcon />
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={busy !== null} onClick={onTriage}>
          {busy === 'triage' ? 'Starting triage…' : 'Triage with Quack'}
        </Button>
        {isUnresolved ? (
          <>
            <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => onStatus('resolved')}>
              {busy === 'resolved' ? 'Resolving…' : 'Resolve'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onStatus('ignored')}>
              {busy === 'ignored' ? 'Ignoring…' : 'Ignore'}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => onStatus('unresolved')}>
            {busy === 'unresolved' ? 'Reopening…' : 'Reopen'}
          </Button>
        )}
      </div>

      {(latestEvent?.exceptionType || latestEvent?.exceptionValue) && (
        <div className="rounded-xl border border-danger/25 bg-danger-bg/50 px-3.5 py-2.5">
          {latestEvent.exceptionType && (
            <div className="font-mono text-xs font-semibold text-danger">{latestEvent.exceptionType}</div>
          )}
          {latestEvent.exceptionValue && (
            <div className="mt-0.5 text-sm break-words text-ink">{latestEvent.exceptionValue}</div>
          )}
        </div>
      )}

      <StackFramesSection frames={latestEvent?.frames ?? []} />
      <TagsSection event={latestEvent} repo={repo ?? issue.repo} />
      <BreadcrumbsSection breadcrumbs={latestEvent?.breadcrumbs ?? []} />
    </div>
  );
}

export function IssueDetailDialog({ issue, onClose, onUpdated }: {
  issue: SentryIssue;
  onClose: () => void;
  onUpdated: (updated: SentryIssue) => void;
}) {
  const headingId = useId();
  const { data: detail, error, reload } = useLoad(() => getSentryIssue(issue.id), [issue.id], undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  const shownIssue = detail?.issue ?? issue;

  const handleStatus = async (status: SentryIssueStatus) => {
    setBusy(status);
    setActionError('');
    setNotice('');
    try {
      const updated = await updateSentryIssue(shownIssue.id, status);
      setNotice(`Marked ${updated.shortId} as ${updated.status}.`);
      reload();
      onUpdated(updated);
    } catch (err) {
      setActionError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const handleTriage = async () => {
    setBusy('triage');
    setActionError('');
    try {
      const res = await triageSentryIssue(shownIssue.id);
      onClose();
      location.hash = `#/s/${encodeURIComponent(res.sessionKey)}`;
    } catch (err) {
      setActionError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(700px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border"
    >
      <div className="flex items-center gap-3 border-b border-line px-5 py-3.5">
        <IconTile tone={levelTone(shownIssue.level)}><ShieldAlertIcon /></IconTile>
        <div className="min-w-0 flex-1">
          <div className="font-mono text-xs text-muted">{shownIssue.shortId}</div>
          <h2 id={headingId} className="m-0 truncate text-[16px] font-semibold text-ink">{shownIssue.title}</h2>
          {shownIssue.culprit && <div className="truncate font-mono text-xs text-muted">{shownIssue.culprit}</div>}
        </div>
        <IconButton label="Close issue details" size="sm" onClick={onClose}>×</IconButton>
      </div>

      {(actionError || notice) && (
        <div className="flex flex-col gap-2 px-5 pt-3">
          {actionError && <Alert tone="danger" onDismiss={() => setActionError('')}>{actionError}</Alert>}
          {notice && <StatusStrip tone="success" message={notice} />}
        </div>
      )}

      {!detail && (
        <div className="flex flex-1 flex-col gap-3 px-5 py-5">
          {error
            ? (
              <Alert tone="danger" action={<Button size="sm" variant="secondary" onClick={reload}>Retry</Button>}>
                {error}
              </Alert>
            )
            : <p className="m-0 text-sm text-muted">Loading issue details…</p>}
        </div>
      )}
      {detail && (
        <IssueDetailBody
          detail={detail}
          busy={busy}
          onTriage={() => void handleTriage()}
          onStatus={(status) => void handleStatus(status)}
        />
      )}
    </Dialog>
  );
}
