import { useCallback, useState } from 'react';
import { errMsg, relativeTime } from '../../format.ts';
import { Alert, Badge, Button, EmptyState, ListCard } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { listHomelabUpdates, type HomelabUpdate } from './api.ts';

function UpdateRow({ update }: { update: HomelabUpdate }) {
  const tone = update.success ? 'success' : 'danger';
  const statusLabel = update.status || (update.success ? 'Complete' : 'Failed');

  return (
    <li className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <span className="truncate text-sm font-semibold text-ink">{update.operation}</span>
        <Badge tone={tone}>{statusLabel}</Badge>
        {update.targetType && <Badge tone="neutral">{update.targetType}</Badge>}
      </div>
      <div className="flex flex-none items-center gap-3 text-xs tabular-nums text-muted">
        {update.username && <span className="truncate text-ink-2">{update.username}</span>}
        <span className="whitespace-nowrap">{relativeTime(update.startTs)}</span>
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
