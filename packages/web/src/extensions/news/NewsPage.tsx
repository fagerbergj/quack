import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { lazyPick } from '../../extension.ts';
import { Badge, Button, PageHeader, TabBar, UndoBanner } from '../../ui/index.ts';
import {
  batchUpdateNewsItems,
  createNewsMute,
  createNewsSource,
  deleteNewsMute,
  deleteNewsSource,
  getInterestProfile,
  getNewsRun,
  getNewsSummary,
  listFilteredNewsItems,
  listNewsItems,
  listNewsMutes,
  listNewsReports,
  listNewsRuns,
  listNewsSources,
  pauseNewsSource,
  pollNewsSource,
  replaceInterestProfile,
  restoreNewsItem,
  resumeNewsSource,
  startNewsRun,
  updateNewsItem,
  updateNewsSource,
  type InterestProfile,
  type ItemFeedback,
  type Mute,
  type NewsItem,
  type NewsSummary,
  type Report,
  type Run,
  type Source,
  type SourceKind,
} from './api.ts';
import { FeedTab } from './FeedTab.tsx';
import { formatShortDate, formatShortTime, RefreshIcon } from './icons.tsx';

const InterestsTab = lazyPick(() => import('./InterestsTab.tsx'), 'InterestsTab');
const RunsTab = lazyPick(() => import('./RunsTab.tsx'), 'RunsTab');
const SourcesTab = lazyPick(() => import('./SourcesTab.tsx'), 'SourcesTab');

type TabKey = 'feed' | 'sources' | 'interests' | 'runs';
type ToastState = { message: string; undo?: () => void };

const EMPTY_PROFILE: InterestProfile = { id: '', interests: [], exclusions: [], categories: [], updatedAt: '' };
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function buildLead(summary: NewsSummary | undefined, unreadCount: number): { text: string; tip?: string } {
  const text = unreadCount > 0 ? `${unreadCount} unread` : 'All caught up';
  const tipParts: string[] = [];
  if (summary?.lastReportGeneratedAt) tipParts.push(`Last report ${formatShortTime(summary.lastReportGeneratedAt)}`);
  if (summary?.nextScheduledRunAt) {
    tipParts.push(`Next run ${formatShortDate(summary.nextScheduledRunAt)} at ${formatShortTime(summary.nextScheduledRunAt)}`);
  }
  return { text, tip: tipParts.join(', ') || undefined };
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

  const loadReportItems = useCallback(async (reportId: string | null) => {
    const [curated, filtered] = await Promise.all([
      listNewsItems(reportId ? { reportId } : {}),
      listFilteredNewsItems(reportId ?? undefined),
    ]);
    setItems(curated.items);
    setFilteredItems(filtered.items);
  }, []);

  const refreshAll = useCallback(async (preferReportId?: string | null) => {
    try {
      const [sum, srcPage, prof, runPage, repPage, mutePage] = await Promise.all([
        getNewsSummary(),
        listNewsSources(),
        getInterestProfile(),
        listNewsRuns(),
        listNewsReports(),
        listNewsMutes(),
      ]);
      setSummary(sum);
      setSources(srcPage.items);
      setProfile(prof);
      setRuns(runPage.items);
      setReports(repPage.items);
      setMutes(mutePage.items);
      const nextRepId = preferReportId ?? repPage.items[0]?.id ?? null;
      setSelectedReportId(nextRepId);
      await loadReportItems(nextRepId);
      setError('');
    } catch (err) {
      setError(errMsg(err));
    }
  }, [loadReportItems]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      getNewsSummary(),
      listNewsSources(),
      getInterestProfile(),
      listNewsRuns(),
      listNewsReports(),
      listNewsMutes(),
    ]).then(
      async ([sum, srcPage, prof, runPage, repPage, mutePage]) => {
        if (!active) return;
        setSummary(sum);
        setSources(srcPage.items);
        setProfile(prof);
        setRuns(runPage.items);
        setReports(repPage.items);
        setMutes(mutePage.items);
        const nextRepId = repPage.items[0]?.id ?? null;
        setSelectedReportId(nextRepId);
        const [curated, filtered] = await Promise.all([
          listNewsItems(nextRepId ? { reportId: nextRepId } : {}),
          listFilteredNewsItems(nextRepId ?? undefined),
        ]);
        if (!active) return;
        setItems(curated.items);
        setFilteredItems(filtered.items);
        setError('');
      },
      (err) => { if (active) setError(errMsg(err)); },
    );
    return () => { active = false; };
  }, []);

  const activeRunId = activeRun?.id ?? null;
  useEffect(() => {
    if (!activeRunId) return;
    let alive = true;
    const id = setInterval(() => {
      void getNewsRun(activeRunId).then(
        (run) => {
          if (!alive) return;
          if (run.status === 'queued' || run.status === 'running') {
            setActiveRun(run);
            return;
          }
          setActiveRun(null);
          void refreshAll(run.reportId);
          setToast({
            message: run.status === 'failed'
              ? 'Run failed — check source errors in Runs.'
              : run.keptCount > 0
                ? `Report updated — ${run.keptCount} item${run.keptCount === 1 ? '' : 's'} kept.`
                : 'Run completed — no new items.',
          });
        },
        () => { if (alive) setActiveRun(null); },
      );
    }, 1000);
    return () => { alive = false; clearInterval(id); };
  }, [activeRunId, refreshAll]);

  const unreadCount = useMemo(
    () => items.filter((i) => i.state === 'unread').length,
    [items],
  );
  const feedbackItems = useMemo(
    () => items.filter((i) => i.feedback !== 'none'),
    [items],
  );

  async function handleSelectReport(id: string) {
    setSelectedReportId(id);
    try {
      await loadReportItems(id);
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleRunNow() {
    if (activeRun) return;
    setError('');
    try {
      const run = await startNewsRun({ forceAllSources: true });
      setActiveRun(run);
      setTab('feed');
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleUpdateItem(item: NewsItem, patch: { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback }) {
    try {
      const updated = await updateNewsItem(item.id, patch);
      setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      if (patch.state === 'dismissed') {
        setToast({
          message: 'Dismissed.',
          undo: () => { void handleUpdateItem(updated, { state: item.state }); },
        });
      } else if (patch.saved !== undefined) {
        setToast({ message: patch.saved ? 'Saved — find it under Saved.' : 'Removed from Saved.' });
      } else if (patch.feedback && patch.feedback !== 'none') {
        setToast({ message: patch.feedback === 'thumbs_up' ? 'Thanks — we’ll show more like this.' : 'Got it — we’ll show less like this.' });
      }
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleMarkAllRead(unreadList: NewsItem[]) {
    if (!unreadList.length) return;
    const ids = unreadList.map((i) => i.id);
    try {
      const res = await batchUpdateNewsItems({ itemIds: ids, state: 'read' });
      const byId = new Map(res.updated.map((u) => [u.id, u]));
      setItems((prev) => prev.map((it) => byId.get(it.id) ?? it));
      setToast({
        message: 'Marked all as read.',
        undo: () => {
          void batchUpdateNewsItems({ itemIds: ids, state: 'unread' }).then((r) => {
            const back = new Map(r.updated.map((u) => [u.id, u]));
            setItems((prev) => prev.map((it) => back.get(it.id) ?? it));
          });
        },
      });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleRestoreFiltered(item: NewsItem) {
    try {
      const restored = await restoreNewsItem(item.id);
      setFilteredItems((prev) => prev.filter((f) => f.id !== item.id));
      setItems((prev) => [restored, ...prev]);
      setToast({ message: `Restored “${item.title}” to your feed.` });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleMuteSource(item: NewsItem) {
    try {
      const created = await createNewsMute({ scope: 'source', sourceId: item.sourceId, reason: 'Muted from feed' });
      setMutes((prev) => [created, ...prev]);
      setToast({
        message: `Muted ${item.sourceName || 'source'}.`,
        undo: () => { void handleDeleteMute(created); },
      });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handlePollSource(s: Source) {
    setPollingSourceId(s.id);
    try {
      const res = await pollNewsSource(s.id);
      await refreshAll(selectedReportId);
      setToast({
        message: res.error
          ? `Poll failed for “${s.name}”: ${res.error.message}`
          : res.newCandidateCount > 0
            ? `Polled “${s.name}” — staged ${res.newCandidateCount} new item${res.newCandidateCount === 1 ? '' : 's'}.`
            : `Checked “${s.name}” — no new items.`,
      });
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setPollingSourceId(null);
    }
  }

  async function handleTogglePause(s: Source) {
    try {
      const updated = s.status === 'paused' ? await resumeNewsSource(s.id) : await pauseNewsSource(s.id);
      setSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setToast({ message: updated.status === 'paused' ? `Paused “${updated.name}”.` : `Resumed “${updated.name}”.` });
    } catch (err) {
      setError(errMsg(err));
    }
  }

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

  async function handleDeleteSource(s: Source) {
    try {
      await deleteNewsSource(s.id);
      setSources((prev) => prev.filter((x) => x.id !== s.id));
      setToast({ message: `Removed “${s.name}”.` });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleSaveProfile(next: Pick<InterestProfile, 'interests' | 'exclusions' | 'categories'>, toastMsg: string) {
    try {
      const saved = await replaceInterestProfile(next);
      setProfile(saved);
      setToast({ message: toastMsg });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  async function handleDeleteMute(mute: Mute) {
    try {
      await deleteNewsMute(mute.id);
      setMutes((prev) => prev.filter((m) => m.id !== mute.id));
      setToast({ message: 'Mute rule removed.' });
    } catch (err) {
      setError(errMsg(err));
    }
  }

  const lead = buildLead(summary, unreadCount);
  return (
    <div className="mx-auto flex w-full max-w-[900px] flex-col gap-3 px-4 pt-3 pb-20 sm:px-6 lg:pt-8">
      <PageHeader
        title="News Report"
        desktopOnlyTitle
        lead={<span title={lead.tip}>{lead.text}</span>}
        actions={(
          <Button size="sm" variant="primary" disabled={Boolean(activeRun)} onClick={() => void handleRunNow()}>
            <RefreshIcon size={15} className={activeRun ? 'animate-spin' : ''} />
            {activeRun ? 'Running…' : 'Run now'}
          </Button>
        )}
      />

      {error && (
        <div role="alert" className="rounded-xl border border-danger-line bg-danger-bg px-3.5 py-2.5 text-xs text-danger">
          {error}
        </div>
      )}

      <TabBar<TabKey>
        label="News Report sections"
        value={tab}
        onChange={setTab}
        options={[
          ['feed', <span key="f" className="inline-flex items-center gap-1.5">Feed {unreadCount > 0 && <Badge tone="neutral" className="tabular-nums">{unreadCount}</Badge>}</span>],
          ['sources', <span key="s" className="inline-flex items-center gap-1.5">Sources <Badge tone="neutral" className="tabular-nums">{sources.length}</Badge></span>],
          ['interests', 'Interests'],
          ['runs', 'Runs'],
        ]}
      />

      {tab === 'feed' && (
        <FeedTab
          reports={reports}
          selectedReportId={selectedReportId}
          onSelectReport={(id) => void handleSelectReport(id)}
          items={items}
          filteredItems={filteredItems}
          categories={profile.categories}
          activeRun={activeRun}
          onRunNow={() => void handleRunNow()}
          onUpdateItem={(item, patch) => void handleUpdateItem(item, patch)}
          onMarkAllRead={(list) => void handleMarkAllRead(list)}
          onRestoreFiltered={(item) => void handleRestoreFiltered(item)}
          onMuteSource={(item) => void handleMuteSource(item)}
        />
      )}

      {tab === 'sources' && (
        <Suspense fallback={null}>
          <SourcesTab
            sources={sources}
            pollingId={pollingSourceId}
            onPoll={(s) => void handlePollSource(s)}
            onTogglePause={(s) => void handleTogglePause(s)}
            onSaveSource={handleSaveSource}
            onDeleteSource={(s) => void handleDeleteSource(s)}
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
            onSaveProfile={(next, msg) => void handleSaveProfile(next, msg)}
            onDeleteMute={(m) => void handleDeleteMute(m)}
            onClearFeedback={(it) => void handleUpdateItem(it, { feedback: 'none' })}
          />
        </Suspense>
      )}

      {tab === 'runs' && (
        <Suspense fallback={null}>
          <RunsTab
            summary={summary}
            runs={runs}
            running={Boolean(activeRun)}
            onRunNow={() => void handleRunNow()}
            onOpenReport={(reportId) => {
              setTab('feed');
              void handleSelectReport(reportId);
            }}
          />
        </Suspense>
      )}

      {toast && (
        <UndoBanner
          message={toast.message}
          actionLabel={toast.undo ? 'Undo' : 'OK'}
          onUndo={() => { toast.undo?.(); setToast(null); }}
          onDismiss={() => setToast(null)}
          autoFocus={false}
        />
      )}
    </div>
  );
}
