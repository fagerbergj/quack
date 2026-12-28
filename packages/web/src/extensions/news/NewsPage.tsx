import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lazyPick } from '../../extension.ts';
import { errMsg, plural, usePoll } from '../../format.ts';
import { Alert, IconButton, PageHeader, StatusStrip, TabBar, UndoBanner } from '../../ui/index.ts';
import {
  batchUpdateNewsItems, createNewsMute, createNewsSource, deleteNewsMute, deleteNewsSource,
  getInterestProfile, getNewsRun, getNewsSummary, listFilteredNewsItems, listNewsItems,
  listNewsMutes, listNewsReports, listNewsRuns, listNewsSources, pauseNewsSource, pollNewsSource,
  replaceInterestProfile, restoreNewsItem, resumeNewsSource, startNewsRun, updateNewsItem, updateNewsSource,
  type InterestProfile, type ItemFeedback, type Mute, type NewsItem, type NewsSummary, type Report, type Run, type Source, type SourceKind,
} from './api.ts';
import { FeedTab } from './FeedTab.tsx';
import { formatShortDate, formatShortTime, RefreshIcon } from './icons.tsx';

const InterestsTab = lazyPick(() => import('./InterestsTab.tsx'), 'InterestsTab');
const RunsTab = lazyPick(() => import('./RunsTab.tsx'), 'RunsTab');
const SourcesTab = lazyPick(() => import('./SourcesTab.tsx'), 'SourcesTab');

type TabKey = 'feed' | 'sources' | 'interests' | 'runs';
type ToastState = { message: string; undo?: () => void };
type ItemPatch = { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback };

const EMPTY_PROFILE: InterestProfile = { id: '', interests: [], exclusions: [], categories: [], updatedAt: '' };

function buildLead(summary: NewsSummary | undefined, unreadCount: number): { text: string; tip?: string } {
  const tipParts = [
    summary?.lastReportGeneratedAt && `Last report ${formatShortTime(summary.lastReportGeneratedAt)}`,
    summary?.nextScheduledRunAt && `Next run ${formatShortDate(summary.nextScheduledRunAt)} at ${formatShortTime(summary.nextScheduledRunAt)}`,
  ].filter(Boolean);
  return { text: unreadCount > 0 ? `${unreadCount} unread` : 'All caught up', tip: tipParts.join(', ') || undefined };
}

function runDoneMessage(run: Run): string {
  if (run.status === 'failed') return 'Run failed — check source errors in Runs.';
  return run.keptCount > 0 ? `Report updated — ${plural(run.keptCount, 'item')} kept.` : 'Run completed — no new items.';
}

function itemToast(patch: ItemPatch, undoDismiss: () => void): ToastState | null {
  if (patch.state === 'dismissed') return { message: 'Dismissed.', undo: undoDismiss };
  if (patch.saved !== undefined) return { message: patch.saved ? 'Saved — find it under Saved.' : 'Removed from Saved.' };
  if (patch.feedback && patch.feedback !== 'none') {
    return { message: patch.feedback === 'thumbs_up' ? 'Thanks — we’ll show more like this.' : 'Got it — we’ll show less like this.' };
  }
  return null;
}

export function NewsPage() {
  const [tab, setTab] = useState<TabKey>('feed');
  const [summary, setSummary] = useState<NewsSummary>();
  const [sources, setSources] = useState<Source[]>([]);
  const [profile, setProfile] = useState<InterestProfile>(EMPTY_PROFILE);
  const [runs, setRuns] = useState<Run[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [items, setItems] = useState<NewsItem[]>([]);
  const [filteredItems, setFilteredItems] = useState<NewsItem[]>([]);
  const [mutes, setMutes] = useState<Mute[]>([]);
  const [activeRun, setActiveRun] = useState<Run | null>(null);
  const [pollingSourceId, setPollingSourceId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState<ToastState | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const safe = useCallback((fn: () => Promise<void>) => {
    void fn().catch((err) => { if (mounted.current) setError(errMsg(err)); });
  }, []);

  const loadReportItems = useCallback(async (reportId: string | null) => {
    const [curated, filtered] = await Promise.all([
      listNewsItems(reportId ? { reportId } : {}),
      listFilteredNewsItems(reportId ?? undefined),
    ]);
    if (!mounted.current) return;
    setItems(curated.items);
    setFilteredItems(filtered.items);
  }, []);

  const applyBootstrap = useCallback(async (
    [sum, srcPage, prof, runPage, repPage, mutePage]: [NewsSummary, { items: Source[] }, InterestProfile, { items: Run[] }, { items: Report[] }, { items: Mute[] }],
    preferReportId?: string | null,
  ) => {
    if (!mounted.current) return;
    setSummary(sum);
    setSources(srcPage.items);
    setProfile(prof);
    setRuns(runPage.items);
    setReports(repPage.items);
    setMutes(mutePage.items);
    const nextRepId = preferReportId ?? repPage.items[0]?.id ?? null;
    setSelectedReportId(nextRepId);
    await loadReportItems(nextRepId);
    if (mounted.current) setError('');
  }, [loadReportItems]);

  const fetchBootstrap = () => Promise.all([
    getNewsSummary(), listNewsSources(), getInterestProfile(), listNewsRuns(), listNewsReports(), listNewsMutes(),
  ] as const);

  const refreshAll = useCallback(async (preferReportId?: string | null) => {
    try { await applyBootstrap(await fetchBootstrap() as Parameters<typeof applyBootstrap>[0], preferReportId); }
    catch (err) { if (mounted.current) setError(errMsg(err)); }
  }, [applyBootstrap]);

  useEffect(() => {
    let active = true;
    void fetchBootstrap().then(
      (data) => active && void applyBootstrap(data as Parameters<typeof applyBootstrap>[0]),
      (err) => { if (active) setError(errMsg(err)); },
    );
    return () => { active = false; };
  }, [applyBootstrap]);

  const activeRunId = activeRun?.id ?? null;
  usePoll(Boolean(activeRunId), async () => {
    if (!activeRunId) return;
    try {
      const run = await getNewsRun(activeRunId);
      if (!mounted.current) return;
      if (run.status === 'queued' || run.status === 'running') return setActiveRun(run);
      setActiveRun(null);
      void refreshAll(run.reportId);
      setToast({ message: runDoneMessage(run) });
    } catch (err) {
      if (mounted.current) {
        setActiveRun(null);
        setError(errMsg(err));
      }
    }
  }, 1000);

  const unreadCount = useMemo(() => items.filter((i) => i.state === 'unread').length, [items]);
  const feedbackItems = useMemo(() => items.filter((i) => i.feedback !== 'none'), [items]);

  const handleSelectReport = (id: string) => {
    setSelectedReportId(id);
    safe(() => loadReportItems(id));
  };

  const handleRunNow = () => {
    if (activeRun) return;
    setError('');
    safe(async () => {
      setActiveRun(await startNewsRun({ forceAllSources: true }));
      setTab('feed');
    });
  };

  const handleUpdateItem = (item: NewsItem, patch: ItemPatch) => safe(async () => {
    const updated = await updateNewsItem(item.id, patch);
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    const t = itemToast(patch, () => handleUpdateItem(updated, { state: item.state }));
    if (t) setToast(t);
  });

  const handleMarkAllRead = (unreadList: NewsItem[]) => {
    if (!unreadList.length) return;
    const ids = unreadList.map((i) => i.id);
    const applyBatch = (updated: NewsItem[]) => {
      const byId = new Map(updated.map((u) => [u.id, u]));
      setItems((prev) => prev.map((it) => byId.get(it.id) ?? it));
    };
    safe(async () => {
      applyBatch((await batchUpdateNewsItems({ itemIds: ids, state: 'read' })).updated);
      setToast({
        message: 'Marked all as read.',
        undo: () => {
          safe(async () => {
            applyBatch((await batchUpdateNewsItems({ itemIds: ids, state: 'unread' })).updated);
          });
        },
      });
    });
  };

  const handleRestoreFiltered = (item: NewsItem) => safe(async () => {
    const restored = await restoreNewsItem(item.id);
    setFilteredItems((prev) => prev.filter((f) => f.id !== item.id));
    setItems((prev) => [restored, ...prev]);
    setToast({ message: `Restored “${item.title}” to your feed.` });
  });

  const handleDeleteMute = (mute: Mute) => safe(async () => {
    await deleteNewsMute(mute.id);
    setMutes((prev) => prev.filter((m) => m.id !== mute.id));
    setToast({ message: 'Mute rule removed.' });
  });

  const handleMuteSource = (item: NewsItem) => safe(async () => {
    const created = await createNewsMute({ scope: 'source', sourceId: item.sourceId, reason: 'Muted from feed' });
    setMutes((prev) => [created, ...prev]);
    setToast({ message: `Muted ${item.sourceName || 'source'}.`, undo: () => handleDeleteMute(created) });
  });

  const handlePollSource = (s: Source) => {
    setPollingSourceId(s.id);
    void pollNewsSource(s.id)
      .then(async (res) => {
        await refreshAll(selectedReportId);
        setToast({
          message: res.error
            ? `Poll failed for “${s.name}”: ${res.error.message}`
            : res.newCandidateCount > 0
              ? `Polled “${s.name}” — staged ${plural(res.newCandidateCount, 'new item')}.`
              : `Checked “${s.name}” — no new items.`,
        });
      })
      .catch((err) => setError(errMsg(err)))
      .finally(() => setPollingSourceId(null));
  };

  const handleTogglePause = (s: Source) => safe(async () => {
    const updated = await (s.status === 'paused' ? resumeNewsSource(s.id) : pauseNewsSource(s.id));
    setSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
    setToast({ message: `${updated.status === 'paused' ? 'Paused' : 'Resumed'} “${updated.name}”.` });
  });

  async function handleSaveSource(payload: { id?: string; kind: SourceKind; name: string; config: Record<string, unknown> }) {
    if (payload.id) {
      const updated = await updateNewsSource(payload.id, { name: payload.name, config: payload.config });
      setSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setToast({ message: `Updated “${updated.name}”.` });
    } else {
      const created = await createNewsSource({ kind: payload.kind, name: payload.name, config: payload.config });
      setSources((prev) => [created, ...prev]);
      setToast({ message: `Added “${created.name}”.` });
    }
  }

  const handleDeleteSource = (s: Source) => safe(async () => {
    await deleteNewsSource(s.id);
    setSources((prev) => prev.filter((x) => x.id !== s.id));
    setToast({ message: `Removed “${s.name}”.` });
  });

  const handleSaveProfile = (next: Pick<InterestProfile, 'interests' | 'exclusions' | 'categories'>, toastMsg: string) => safe(async () => {
    setProfile(await replaceInterestProfile(next));
    setToast({ message: toastMsg });
  });

  useEffect(() => {
    if (!toast || toast.undo) return;
    const id = setTimeout(() => setToast(null), 4_000);
    return () => clearTimeout(id);
  }, [toast]);

  const lead = buildLead(summary, unreadCount);
  return (
    <div className="mx-auto flex w-full max-w-[900px] flex-col gap-3 px-4 pt-3 pb-20 sm:px-6 lg:pt-8">
      <PageHeader
        title="News"
        desktopOnlyTitle
        lead={<span title={lead.tip}>{lead.text}</span>}
        actions={(
          <IconButton size="sm" label={activeRun ? 'Running…' : 'Run now'} title="Run now" disabled={Boolean(activeRun)} onClick={handleRunNow}>
            <RefreshIcon size={16} className={activeRun ? 'animate-spin' : ''} />
          </IconButton>
        )}
      />

      {error && <Alert tone="danger">{error}</Alert>}

      <TabBar<TabKey>
        label="News Report sections"
        value={tab}
        onChange={setTab}
        options={[
          ['feed', <span key="f" className="inline-flex items-center gap-1.5">Feed {unreadCount > 0 && <span className="text-xs font-medium tabular-nums text-muted">{unreadCount}</span>}</span>],
          ['sources', <span key="s" className="inline-flex items-center gap-1.5">Sources <span className="text-xs font-medium tabular-nums text-muted">{sources.length}</span></span>],
          ['interests', 'Interests'],
          ['runs', 'Runs'],
        ]}
      />

      {tab === 'feed' && (
        <FeedTab
          reports={reports}
          selectedReportId={selectedReportId}
          onSelectReport={handleSelectReport}
          items={items}
          categories={profile.categories}
          activeRun={activeRun}
          onRunNow={handleRunNow}
          onUpdateItem={handleUpdateItem}
          onMarkAllRead={handleMarkAllRead}
          onMuteSource={handleMuteSource}
        />
      )}

      {tab === 'sources' && (
        <Suspense fallback={null}>
          <SourcesTab
            sources={sources}
            pollingId={pollingSourceId}
            onPoll={handlePollSource}
            onTogglePause={handleTogglePause}
            onSaveSource={handleSaveSource}
            onDeleteSource={handleDeleteSource}
          />
        </Suspense>
      )}

      {tab === 'interests' && (
        <Suspense fallback={null}>
          <InterestsTab
            profile={profile}
            mutes={mutes}
            sources={sources}
            feedbackItems={feedbackItems}
            onSaveProfile={handleSaveProfile}
            onDeleteMute={handleDeleteMute}
            onClearFeedback={(it) => handleUpdateItem(it, { feedback: 'none' })}
          />
        </Suspense>
      )}

      {tab === 'runs' && (
        <Suspense fallback={null}>
          <RunsTab
            summary={summary}
            runs={runs}
            filteredItems={filteredItems}
            running={Boolean(activeRun)}
            onRunNow={handleRunNow}
            onOpenReport={(reportId) => { setTab('feed'); handleSelectReport(reportId); }}
            onRestoreFiltered={handleRestoreFiltered}
          />
        </Suspense>
      )}

      {toast && (toast.undo ? (
        <UndoBanner
          message={toast.message}
          actionLabel="Undo"
          onUndo={() => { toast.undo?.(); setToast(null); }}
          onDismiss={() => setToast(null)}
          autoFocus={false}
        />
      ) : (
        <div className="fixed bottom-[calc(64px+var(--safe-b))] left-1/2 z-40 w-fit max-w-[calc(100vw-2rem)] -translate-x-1/2 lg:bottom-8 lg:left-[calc(50%+9rem)]">
          <StatusStrip tone="info" message={toast.message} actionLabel="Dismiss" onAction={() => setToast(null)} className="bg-surface shadow-lift" />
        </div>
      ))}
    </div>
  );
}
