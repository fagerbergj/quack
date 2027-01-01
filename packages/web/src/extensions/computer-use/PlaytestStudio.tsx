import { useMemo, useState } from 'react';
import type { SealedArtifact } from '../../api.ts';
import type { StudioProps } from '../../extension.ts';
import { usePoll } from '../../format.ts';
import { Alert, Badge, Button, EmptyState, StatusStrip } from '../../ui/index.ts';
import { ContentState, useContent } from '../../useContent.tsx';
import { useLoad } from '../../useLoad.ts';
import {
  getComputerUseOverview,
  parsePlaytestReport,
  type ComputerOverview,
  type ComputerSessionSummary,
} from './api.ts';
import { ActiveSessionsView, OVERVIEW_POLL_MS, type ViewportNotice } from './LiveViewport.tsx';
import { PlaytestReportCard } from './PlaytestReportCard.tsx';

const RUNNING_OVERVIEW_POLL_MS = 3_000;
const PLAYTEST_REPORT_KIND = 'playtest.report';

function extractPlaytestSlug(sessionKey: string): string {
  const raw = sessionKey.startsWith('playtest:') ? sessionKey.slice('playtest:'.length) : '';
  return raw.trim().toLowerCase();
}

function urlMatchesSlug(url: string, slug: string): boolean {
  return Boolean(slug) && url.toLowerCase().includes(`/${slug}`);
}

/** Selects active browser sessions matching the playtest game slug, falling back to all active sessions. */
export function matchPlaytestSessions(
  sessionKey: string,
  sessions: readonly ComputerSessionSummary[],
): ComputerSessionSummary[] {
  if (sessions.length === 0) return [];
  const slug = extractPlaytestSlug(sessionKey);
  if (!slug) return [...sessions];
  const direct = sessions.filter((s) => urlMatchesSlug(s.url, slug));
  if (direct.length > 0) return direct;
  const base = slug.replace(/-[a-z0-9]{4,6}$/, '');
  if (base && base !== slug) {
    const byBase = sessions.filter((s) => urlMatchesSlug(s.url, base));
    if (byBase.length > 0) return byBase;
  }
  return [...sessions];
}

function SealedPlaytestReport({ sessionKey, artifact }: { sessionKey: string; artifact: SealedArtifact }) {
  const loaded = useContent(sessionKey, artifact);
  if (loaded.content === undefined) {
    return <ContentState what="playtest report" {...loaded} />;
  }
  const report = parsePlaytestReport(loaded.content);
  if (!report) {
    return (
      <EmptyState
        title="Playtest report unavailable"
        detail="The sealed playtest report could not be parsed."
        action={(
          <a
            href="#/computer-use"
            className="focus-ring inline-flex min-h-9 items-center rounded-[10px] border border-line bg-soft px-3 text-[13px] font-semibold text-ink no-underline hover:bg-surface"
          >
            Open Computer Use
          </a>
        )}
      />
    );
  }
  return <PlaytestReportCard a={artifact} report={report} />;
}

const LINK_BTN = 'focus-ring inline-flex min-h-9 items-center rounded-[10px] border border-line bg-soft px-3 text-[13px] font-semibold text-ink no-underline hover:bg-surface';

function StudioStatusBadge({ activeCount, running, hasReport }: { activeCount: number; running: boolean; hasReport: boolean }) {
  if (activeCount > 0) return <Badge tone="accent">{`${activeCount} active`}</Badge>;
  if (running) return <Badge tone="info">Running</Badge>;
  return <Badge tone="neutral">{hasReport ? 'Report ready' : 'Idle'}</Badge>;
}

function StudioBody({
  sessionKey,
  overview,
  matchedSessions,
  latestReport,
  running,
  activity,
  refreshNonce,
  onRefresh,
  onNotice,
}: {
  sessionKey: string;
  overview: ComputerOverview | undefined;
  matchedSessions: readonly ComputerSessionSummary[];
  latestReport: SealedArtifact | undefined;
  running: boolean;
  activity: string;
  refreshNonce: number;
  onRefresh: () => void;
  onNotice: (notice: ViewportNotice | null) => void;
}) {
  if (matchedSessions.length > 0) {
    const defaultGrid = overview?.configured ? overview.defaultGrid : false;
    return (
      <ActiveSessionsView
        sessions={matchedSessions}
        defaultGrid={defaultGrid}
        refreshNonce={refreshNonce}
        compact
        onRefresh={onRefresh}
        onNotice={onNotice}
      />
    );
  }
  if (latestReport) {
    return <SealedPlaytestReport sessionKey={sessionKey} artifact={latestReport} />;
  }
  if (overview && !overview.configured) {
    return (
      <EmptyState
        title="Computer Use not configured"
        detail={overview.message}
        action={<a href="#/settings/extensions" className={LINK_BTN}>Configure in Settings → Extensions → Computer Use</a>}
      />
    );
  }
  const title = running ? 'Waiting for live session…' : 'No active sessions';
  const detail = running
    ? (activity || 'Live frames will appear here as soon as Quack opens a browser or Android session.')
    : 'No sessions are currently open. Launch a playtest or watch live sessions from Computer Use.';
  return (
    <EmptyState
      title={title}
      detail={detail}
      action={<a href="#/computer-use" className={LINK_BTN}>Open Computer Use</a>}
    />
  );
}

/** In-session Live View studio pane rendered beside the transcript for `playtest:*` sessions. */
export function PlaytestStudio({ sessionKey, artifacts, running, activity }: StudioProps) {
  const { data: overview, error: loadError, reload } = useLoad(getComputerUseOverview, [], undefined);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [notice, setNotice] = useState<ViewportNotice | null>(null);

  usePoll(true, () => {
    if (!document.hidden) reload();
  }, running ? RUNNING_OVERVIEW_POLL_MS : OVERVIEW_POLL_MS);

  const matchedSessions = useMemo(
    () => (overview?.configured ? matchPlaytestSessions(sessionKey, overview.sessions) : []),
    [overview, sessionKey],
  );

  const latestReport = useMemo(
    () => artifacts.filter((a) => a.kind === PLAYTEST_REPORT_KIND).sort((a, b) => a.version - b.version).at(-1),
    [artifacts],
  );

  const offlineError = overview?.configured && !overview.reachable
    ? (overview.error ?? 'Computer Use sidecar is currently unreachable.')
    : '';

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-[15px] font-semibold text-ink">Live View</h2>
          <StudioStatusBadge activeCount={matchedSessions.length} running={running} hasReport={Boolean(latestReport)} />
        </div>

        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => { reload(); setRefreshNonce((n) => n + 1); }}>
            Refresh
          </Button>
          <a
            href="#/computer-use"
            className="focus-ring inline-flex min-h-8 items-center rounded-[10px] border border-line bg-soft px-2.5 text-xs font-medium text-ink-2 no-underline hover:bg-surface hover:text-ink"
          >
            Computer Use
          </a>
        </div>
      </div>

      {loadError && <Alert tone="danger">{loadError}</Alert>}
      {offlineError && <Alert tone="warning">{offlineError}</Alert>}
      {notice && (
        <StatusStrip tone={notice.tone} message={notice.text} actionLabel="Dismiss" onAction={() => setNotice(null)} />
      )}

      <StudioBody
        sessionKey={sessionKey}
        overview={overview}
        matchedSessions={matchedSessions}
        latestReport={latestReport}
        running={running}
        activity={activity}
        refreshNonce={refreshNonce}
        onRefresh={reload}
        onNotice={setNotice}
      />
    </div>
  );
}
