import { useCallback, useState } from 'react';
import { errMsg, relativeTime } from '../../format.ts';
import { StatusMark } from '../../StatusIcon.tsx';
import { Alert, Badge, Button, EmptyState, ListCard } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { listHomelabUpdates, type HomelabUpdate } from './api.ts';
import { humanizeOp, isReadableUser } from './formatters.tsx';

function UpdateRow({ update }: { update: HomelabUpdate }) {
  const inProgress = update.status.toLowerCase() === 'inprogress' || update.status.toLowerCase() === 'in_progress';
  const showUser = isReadableUser(update.username);
  const subtitle = showUser ? update.username : (update.targetType || undefined);

  return (
    <li className="flex min-h-14 items-center justify-between gap-3 px-4 py-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <StatusMark
          mark={inProgress ? 'need' : update.success ? 'ok' : 'bad'}
          label={update.status || (update.success ? 'Complete' : 'Failed')}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[14.5px] font-semibold text-ink">{humanizeOp(update.operation)}</span>
          {subtitle && <span className="truncate text-xs text-muted">{subtitle}</span>}
        </div>
      </div>
      <div className="flex flex-none items-center gap-2.5 text-xs tabular-nums">
        {!update.success && !inProgress && <Badge tone="danger">Failed</Badge>}
        {inProgress && <Badge tone="info">Running</Badge>}
        <span className="whitespace-nowrap text-muted">{relativeTime(update.startTs)}</span>
      </div>
    </li>
  );
}

export function ActivityTab({ refreshSeq }: { refreshSeq: number }) {
  const { data: firstPage, error: loadError } = useLoad(() => listHomelabUpdates(0), [refreshSeq], undefined);
  const [paged, setPaged] = useState<{ seq: number; items: HomelabUpdate[]; nextPage: number | null }>({
    seq: -1,
    items: [],
    nextPage: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');

  const extra = paged.seq === refreshSeq ? paged : null;
  const updates = [...(firstPage?.updates ?? []), ...(extra?.items ?? [])];
  const nextPage = extra ? extra.nextPage : (firstPage?.nextPage ?? null);
  const error = moreError || loadError;

  const loadMore = useCallback(async () => {
    if (nextPage === null || loadingMore) return;
    setLoadingMore(true);
    setMoreError('');
    try {
      const res = await listHomelabUpdates(nextPage);
      setPaged((prev) => ({
        seq: refreshSeq,
        items: [...(prev.seq === refreshSeq ? prev.items : []), ...res.updates],
        nextPage: res.nextPage,
      }));
    } catch (err) {
      setMoreError(errMsg(err));
    } finally {
      setLoadingMore(false);
    }
  }, [nextPage, loadingMore, refreshSeq]);

  return (
    <div className="flex flex-col gap-3">
      {error && <Alert tone="danger" onDismiss={() => setMoreError('')}>{error}</Alert>}
      {!firstPage && !error ? (
        <p className="m-0 px-1 text-sm text-muted">Loading Komodo activity…</p>
      ) : updates.length === 0 ? (
        <EmptyState title="No recent activity" detail="Komodo has not recorded any recent updates or deployments." />
      ) : (
        <>
          <ListCard aria-label="Komodo activity">
            {updates.map((update) => (
              <UpdateRow key={update.id} update={update} />
            ))}
          </ListCard>
          {nextPage !== null && (
            <div className="flex justify-center">
              <Button size="sm" variant="secondary" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
