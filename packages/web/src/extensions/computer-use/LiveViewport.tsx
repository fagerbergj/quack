import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { errMsg, plural, relativeTime, useNow, usePoll } from '../../format.ts';
import { Badge, Button, Card, TabBar, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  formatActionSummary,
  getComputerSessionLogs,
  sessionDimensions,
  sessionErrorCount,
  sessionFrameUrl,
  stopComputerSession,
  type ComputerLogs,
  type ComputerSessionSummary,
} from './api.ts';

export const FRAME_POLL_MS = 700;
export const OVERVIEW_POLL_MS = 5_000;
const LOGS_POLL_MS = 2_000;

export type InspectorTab = 'actions' | 'logs';
export type ViewportNotice = { tone: 'success' | 'info' | 'danger'; text: string };

type LoadedFrame = { sessionId: string; src: string };

function useDoubleBufferedFrame(sessionId: string, grid: boolean, live: boolean, refreshNonce: number) {
  const [loaded, setLoaded] = useState<LoadedFrame | null>(null);
  const [frameError, setFrameError] = useState(false);
  const tickRef = useRef(0);
  const genRef = useRef(0);
  const inFlightRef = useRef(false);

  const loadFrame = useCallback((force: boolean) => {
    if (document.hidden || (!force && inFlightRef.current)) return;
    const gen = force ? ++genRef.current : genRef.current;
    tickRef.current += 1;
    const url = sessionFrameUrl(sessionId, { grid, tick: tickRef.current });
    inFlightRef.current = true;
    const img = new Image();
    img.onload = () => {
      if (gen !== genRef.current) return;
      inFlightRef.current = false;
      setLoaded({ sessionId, src: url });
      setFrameError(false);
    };
    img.onerror = () => {
      if (gen !== genRef.current) return;
      inFlightRef.current = false;
      setFrameError(true);
    };
    img.src = url;
  }, [sessionId, grid]);

  // Preload immediately whenever session, grid, or manual refresh changes.
  useEffect(() => {
    loadFrame(true);
    return () => {
      genRef.current += 1;
      inFlightRef.current = false;
    };
  }, [loadFrame, refreshNonce]);

  usePoll(live, () => loadFrame(false), FRAME_POLL_MS);

  useEffect(() => {
    if (!live) return;
    const onVisibility = () => {
      if (!document.hidden) loadFrame(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [live, loadFrame]);

  return {
    displayedSrc: loaded?.sessionId === sessionId ? loaded.src : null,
    frameError,
  };
}

function androidBadgeLabel(s: Pick<ComputerSessionSummary, 'device' | 'apiLevel'>): string {
  if (s.apiLevel) return `Android API ${s.apiLevel}`;
  if (s.device) return `Android (${s.device})`;
  return 'Android';
}

/** Pill switcher for active Computer Use sessions. */
export function SessionPicker({ sessions, activeId, onSelect }: {
  sessions: readonly ComputerSessionSummary[];
  activeId: string | undefined;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Active sessions">
      {sessions.map((s) => {
        const errs = sessionErrorCount(s);
        const { width, height } = sessionDimensions(s);
        const isSelected = activeId === s.id;
        return (
          <button
            key={s.id}
            type="button"
            aria-pressed={isSelected}
            onClick={() => onSelect(s.id)}
            className={`focus-ring inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-[12px] border px-3 py-1.5 text-[13px] transition ${isSelected ? 'border-accent bg-soft font-semibold text-ink' : 'border-line bg-surface font-medium text-ink-2 hover:bg-soft hover:text-ink'}`}
          >
            <span className="font-mono">{s.id}</span>
            {s.driver === 'android' && <Badge tone="accent">{androidBadgeLabel(s)}</Badge>}
            {width > 0 && height > 0 && <Badge tone="neutral">{`${width}×${height}`}</Badge>}
            {errs > 0 && <Badge tone="danger">{plural(errs, 'error')}</Badge>}
          </button>
        );
      })}
    </div>
  );
}

/** Flicker-free double-buffered live viewport for an active browser session. */
export function LiveViewport({
  session,
  grid,
  live,
  refreshNonce = 0,
  stopping,
  compact = false,
  onToggleGrid,
  onToggleLive,
  onStop,
}: {
  session: ComputerSessionSummary;
  grid: boolean;
  live: boolean;
  refreshNonce?: number;
  stopping: boolean;
  compact?: boolean;
  onToggleGrid: () => void;
  onToggleLive: () => void;
  onStop: () => void;
}) {
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);
  const { width, height } = sessionDimensions(session);
  const { displayedSrc, frameError } = useDoubleBufferedFrame(session.id, grid, live, refreshNonce);

  const handleMouseMove = (e: MouseEvent<HTMLImageElement>) => {
    if (width <= 0 || height <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(width, Math.round(((e.clientX - rect.left) / rect.width) * width)));
    const y = Math.max(0, Math.min(height, Math.round(((e.clientY - rect.top) / rect.height) * height)));
    setCoords({ x, y });
  };

  const maxImgHeight = compact ? 'max-h-[62vh]' : 'max-h-[76vh]';
  const aspectStyle = width > 0 && height > 0 ? { aspectRatio: `${width} / ${height}` } : { aspectRatio: '16 / 9' };

  return (
    <Card padding="none" className="flex-none overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[13.5px] font-semibold text-ink">{session.id}</span>
            {session.driver === 'android' && <Badge tone="accent">{androidBadgeLabel(session)}</Badge>}
            {width > 0 && height > 0 && <Badge tone="neutral">{`${width}×${height}`}</Badge>}
            {frameError && displayedSrc && <Badge tone="warning">Reconnecting</Badge>}
            {coords && (
              <span className="font-mono text-xs tabular-nums text-muted" aria-label="Cursor coordinates">
                {`(${coords.x}, ${coords.y})`}
              </span>
            )}
          </div>
          <span className="truncate font-mono text-xs text-muted" title={session.url}>{session.url}</span>
        </div>

        <div className="flex flex-none flex-wrap items-center gap-1.5">
          <ToggleChip active={grid} onToggle={onToggleGrid}>Grid</ToggleChip>
          <Button size="sm" variant="secondary" onClick={onToggleLive}>
            {live ? 'Pause Live' : 'Resume Live'}
          </Button>
          <Button size="sm" variant="danger" disabled={stopping} onClick={onStop}>
            {stopping ? 'Stopping…' : 'Stop Session'}
          </Button>
        </div>
      </div>

      <div className="flex justify-center bg-canvas p-3">
        {displayedSrc ? (
          <img
            src={displayedSrc}
            alt={`Live viewport for ${session.id}`}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setCoords(null)}
            className={`${maxImgHeight} h-auto w-auto max-w-full cursor-crosshair rounded-[12px] border border-line object-contain`}
          />
        ) : (
          <div
            role="status"
            style={aspectStyle}
            className={`${maxImgHeight} flex w-full max-w-[640px] flex-col items-center justify-center gap-1 rounded-[12px] border border-dashed border-line bg-soft/50 px-4 text-center`}
          >
            <span className="text-xs font-medium text-ink-2">
              {frameError ? 'Waiting for browser frame…' : 'Connecting to live viewport…'}
            </span>
            <span className="font-mono text-[11px] text-muted">{session.id}</span>
          </div>
        )}
      </div>
    </Card>
  );
}

function ActionsList({ actions, now }: { actions: ComputerLogs['actions']; now: number }) {
  if (actions.length === 0) {
    return <p className="m-0 text-xs text-muted">No actions recorded in this session yet.</p>;
  }
  return (
    <ol className="m-0 flex list-none flex-col divide-y divide-line p-0 text-xs">
      {[...actions].reverse().map((entry, idx) => (
        <li key={`${entry.at ?? ''}-${idx}`} className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
          <div className="min-w-0 flex-1">
            <span className="font-mono text-ink">{formatActionSummary(entry)}</span>
            {entry.error && <p className="m-0 mt-0.5 text-danger">{entry.error}</p>}
          </div>
          <div className="flex flex-none items-center gap-2 tabular-nums text-muted">
            {entry.durationMs !== undefined && <span>{`${entry.durationMs}ms`}</span>}
            {entry.at && <span>{relativeTime(entry.at, now)}</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function LogsList({ logs }: { logs: ComputerLogs | undefined }) {
  const consoleEntries = logs?.console ?? [];
  const pageErrors = logs?.pageErrors ?? [];
  const networkErrors = logs?.networkErrors ?? [];

  if (pageErrors.length === 0 && networkErrors.length === 0 && consoleEntries.length === 0) {
    return <p className="m-0 text-xs text-muted">No console or network messages recorded.</p>;
  }

  return (
    <div className="flex flex-col gap-3 text-xs">
      {pageErrors.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="m-0 text-[11px] font-semibold tracking-wider text-danger uppercase">Page errors</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono">
            {pageErrors.map((e, i) => (
              <li key={i} className="rounded-[8px] bg-danger-bg px-2.5 py-1.5 text-danger">{e.message}</li>
            ))}
          </ul>
        </div>
      )}
      {networkErrors.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="m-0 text-[11px] font-semibold tracking-wider text-danger uppercase">Network errors</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono">
            {networkErrors.map((e, i) => (
              <li key={i} className="rounded-[8px] bg-danger-bg px-2.5 py-1.5 text-danger">
                {`${e.method ?? 'GET'} ${e.url} (${e.status ? `HTTP ${e.status}` : (e.failureText || 'failed')})`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {consoleEntries.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted uppercase">Console</h3>
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0 font-mono">
            {consoleEntries.slice(-50).map((c, i) => (
              <li key={i} className="flex items-start gap-2 py-1.5">
                <Badge tone={c.type === 'error' ? 'danger' : c.type === 'warning' ? 'warning' : 'neutral'}>
                  {c.type}
                </Badge>
                <span className="min-w-0 flex-1 break-words text-ink-2">{c.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Tabbed Actions + Console & Network inspector for an active browser session. */
export function SessionInspector({ logs, tab, onTab, now, compact = false }: {
  logs: ComputerLogs | undefined;
  tab: InspectorTab;
  onTab: (next: InspectorTab) => void;
  now: number;
  compact?: boolean;
}) {
  const actions = logs?.actions ?? [];
  const consoleEntries = logs?.console ?? [];
  const errorTotal = consoleEntries.filter((c) => c.type === 'error').length
    + (logs?.pageErrors?.length ?? 0)
    + (logs?.networkErrors?.length ?? 0);

  const logsTabLabel = (
    <span className="inline-flex items-center gap-1.5">
      <span>Console &amp; Network</span>
      {errorTotal > 0 && <Badge tone="danger">{errorTotal}</Badge>}
    </span>
  );

  return (
    <Card padding="none" className="flex-none overflow-hidden">
      <div className="px-4 pt-2">
        <TabBar
          label="Session diagnostics"
          value={tab}
          onChange={onTab}
          options={[
            ['actions', `Actions (${actions.length})`],
            ['logs', logsTabLabel],
          ]}
        />
      </div>

      <div className={`${compact ? 'max-h-56' : 'max-h-72'} overflow-y-auto p-4`}>
        {tab === 'actions' ? <ActionsList actions={actions} now={now} /> : <LogsList logs={logs} />}
      </div>
    </Card>
  );
}

/** Shared active-sessions viewer composing SessionPicker, LiveViewport, and SessionInspector. */
export function ActiveSessionsView({
  sessions,
  defaultGrid,
  refreshNonce,
  compact = false,
  onRefresh,
  onNotice,
}: {
  sessions: readonly ComputerSessionSummary[];
  defaultGrid: boolean;
  refreshNonce: number;
  compact?: boolean;
  onRefresh: () => void;
  onNotice: (notice: ViewportNotice | null) => void;
}) {
  const now = useNow(30_000);
  const [selectedId, setSelectedId] = useState('');
  const [live, setLive] = useState(true);
  const [grid, setGrid] = useState(defaultGrid);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [tab, setTab] = useState<InspectorTab>('actions');
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const activeSession = sessions.find((s) => s.id === selectedId) ?? sessions[0];
  const combinedRefresh = refreshNonce + localRefresh;

  const { data: logs, reload: reloadLogs } = useLoad(
    () => (activeSession ? getComputerSessionLogs(activeSession.id) : Promise.resolve(undefined)),
    [activeSession?.id, combinedRefresh],
    undefined,
  );

  usePoll(live && Boolean(activeSession), () => {
    if (!document.hidden) reloadLogs();
  }, LOGS_POLL_MS);

  const handleStop = async (id: string) => {
    setStoppingId(id);
    onNotice(null);
    try {
      await stopComputerSession(id);
      onNotice({ tone: 'success', text: `Stopped session "${id}".` });
      onRefresh();
    } catch (err) {
      onNotice({ tone: 'danger', text: errMsg(err) });
    } finally {
      setStoppingId(null);
    }
  };

  if (!activeSession) return null;

  return (
    <>
      <SessionPicker sessions={sessions} activeId={activeSession.id} onSelect={setSelectedId} />
      <LiveViewport
        session={activeSession}
        grid={grid}
        live={live}
        refreshNonce={combinedRefresh}
        stopping={stoppingId === activeSession.id}
        compact={compact}
        onToggleGrid={() => setGrid((g) => !g)}
        onToggleLive={() => setLive((v) => {
          if (!v) setLocalRefresh((n) => n + 1);
          return !v;
        })}
        onStop={() => void handleStop(activeSession.id)}
      />
      <SessionInspector logs={logs} tab={tab} onTab={setTab} now={now} compact={compact} />
    </>
  );
}
