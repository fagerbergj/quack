import { useCallback, useState, type MouseEvent, type SyntheticEvent } from 'react';
import { errMsg, plural, relativeTime, useNow, usePoll } from '../../format.ts';
import {
  Alert, Badge, Button, Card, EmptyState, Field, PageHeader, Segmented, StatusStrip, TabBar, ToggleChip,
} from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getComputerSessionLogs,
  getComputerUseOverview,
  sessionErrorCount,
  sessionFrameUrl,
  startPlaytest,
  stopComputerSession,
  type ComputerActionLogEntry,
  type ComputerLogs,
  type ComputerOverview,
  type ComputerSessionSummary,
  type ComputerViewportPreset,
} from './api.ts';

type ConfiguredOverview = Extract<ComputerOverview, { configured: true }>;
type InspectorTab = 'actions' | 'logs';
type Notice = { tone: 'success' | 'info' | 'danger'; text: string };

const PAGE_SHELL = 'mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-3 pb-16 sm:px-6 lg:pt-8';
const FRAME_POLL_MS = 1_200;
const OVERVIEW_POLL_MS = 5_000;

const GAME_PRESETS: ReadonlyArray<{ name: string; url: string }> = [
  { name: 'Quackstorm', url: 'http://games:3000/games/quackstorm' },
  { name: 'Kings Corner', url: 'http://games:3000/games/kings-corner' },
  { name: 'Battleship', url: 'http://games:3000/games/battleship' },
  { name: 'Blackjack', url: 'http://games:3000/games/blackjack' },
];

const PRESET_OPTIONS: ReadonlyArray<readonly [ComputerViewportPreset, string]> = [
  ['desktop', 'Desktop'],
  ['mobile', 'Mobile'],
];

const strField = (rec: Record<string, unknown>, key: string): string =>
  typeof rec[key] === 'string' ? rec[key] : '';
const numField = (rec: Record<string, unknown>, key: string): number | undefined =>
  typeof rec[key] === 'number' ? rec[key] : undefined;

function formatActionSummary(entry: ComputerActionLogEntry): string {
  const a = entry.action;
  const type = strField(a, 'type') || 'action';
  if (type === 'drag') {
    return `drag (${numField(a, 'fromX') ?? 0}, ${numField(a, 'fromY') ?? 0}) → (${numField(a, 'toX') ?? 0}, ${numField(a, 'toY') ?? 0})`;
  }
  if (type === 'type') return `type "${strField(a, 'text').slice(0, 40)}"`;
  if (type === 'press' || type === 'key_hold') return `${type} ${strField(a, 'key')}`;
  if (type === 'navigate') return `navigate ${strField(a, 'url')}`;
  if (type === 'wait') return `wait ${numField(a, 'ms') ?? 0}ms`;
  const x = numField(a, 'x');
  const y = numField(a, 'y');
  if (x !== undefined && y !== undefined) return `${type} (${x}, ${y})`;
  return type;
}

function ComputerUseLead({ data }: { data: ConfiguredOverview }) {
  const driverLabel = data.driver === 'browser' ? 'Playwright Browser' : data.driver;
  const active = data.sessions.length;
  return (
    <span className="inline-flex flex-wrap items-center gap-2 tabular-nums text-ink-2">
      <span>{driverLabel}</span>
      {!data.reachable ? (
        <Badge tone="danger">Offline</Badge>
      ) : active > 0 ? (
        <Badge tone="accent">{`${active}/${data.maxSessions || active} active`}</Badge>
      ) : (
        <Badge tone="neutral">Idle</Badge>
      )}
    </span>
  );
}

function StartPlaytestPanel({ onClose, onError }: {
  onClose: () => void;
  onError: (msg: string) => void;
}) {
  const [url, setUrl] = useState(GAME_PRESETS[0]!.url);
  const [game, setGame] = useState(GAME_PRESETS[0]!.name);
  const [preset, setPreset] = useState<ComputerViewportPreset>('desktop');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const pickPreset = (item: { name: string; url: string }) => {
    setGame(item.name);
    setUrl(item.url);
  };

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!url.trim()) return;
    setSubmitting(true);
    try {
      const res = await startPlaytest({
        url: url.trim(),
        ...(game.trim() && { game: game.trim() }),
        ...(notes.trim() && { notes: notes.trim() }),
        preset,
      });
      location.hash = `#/s/${encodeURIComponent(res.sessionKey)}`;
    } catch (err) {
      onError(errMsg(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card as="section" aria-label="Start Playtest" className="flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Start Playtest</h2>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick game presets">
        {GAME_PRESETS.map((item) => (
          <ToggleChip key={item.name} active={url === item.url} onToggle={() => pickPreset(item)}>
            {item.name}
          </ToggleChip>
        ))}
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <Field
              label="Target URL"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="http://games:3000/games/quackstorm"
              required
            />
          </div>
          <Field
            label="Game name (optional)"
            value={game}
            onChange={(e) => setGame(e.target.value)}
            placeholder="Quackstorm"
          />
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field
              label="Focus notes (optional)"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Check card drag physics and 2-player lobby sync"
            />
          </div>
          <div className="flex flex-none items-center gap-2">
            <Segmented label="Starting viewport" value={preset} options={PRESET_OPTIONS} onChange={setPreset} />
            <Button type="submit" variant="primary" disabled={submitting || !url.trim()}>
              {submitting ? 'Starting…' : 'Launch'}
            </Button>
          </div>
        </div>
      </form>
    </Card>
  );
}

function SessionInspector({ logs, tab, onTab, now }: {
  logs: ComputerLogs | undefined;
  tab: InspectorTab;
  onTab: (next: InspectorTab) => void;
  now: number;
}) {
  const actions = logs?.actions ?? [];
  const consoleEntries = logs?.console ?? [];
  const pageErrors = logs?.pageErrors ?? [];
  const networkErrors = logs?.networkErrors ?? [];
  const errorTotal = consoleEntries.filter((c) => c.type === 'error').length + pageErrors.length + networkErrors.length;

  const logsTabLabel = (
    <span className="inline-flex items-center gap-1.5">
      <span>Console &amp; Network</span>
      {errorTotal > 0 && <Badge tone="danger">{errorTotal}</Badge>}
    </span>
  );

  return (
    <Card padding="none" className="overflow-hidden">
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

      <div className="max-h-72 overflow-y-auto p-4">
        {tab === 'actions' ? (
          actions.length === 0 ? (
            <p className="m-0 text-xs text-muted">No actions recorded in this session yet.</p>
          ) : (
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
          )
        ) : (
          <div className="flex flex-col gap-3 text-xs">
            {pageErrors.length === 0 && networkErrors.length === 0 && consoleEntries.length === 0 ? (
              <p className="m-0 text-muted">No console or network messages recorded.</p>
            ) : (
              <>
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
              </>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

function LiveViewportViewer({ session, grid, live, tick, stopping, onToggleGrid, onToggleLive, onStop }: {
  session: ComputerSessionSummary;
  grid: boolean;
  live: boolean;
  tick: number;
  stopping: boolean;
  onToggleGrid: () => void;
  onToggleLive: () => void;
  onStop: () => void;
}) {
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);

  const handleMouseMove = (e: MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(session.width, Math.round(((e.clientX - rect.left) / rect.width) * session.width)));
    const y = Math.max(0, Math.min(session.height, Math.round(((e.clientY - rect.top) / rect.height) * session.height)));
    setCoords({ x, y });
  };

  return (
    <Card padding="none" className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[13.5px] font-semibold text-ink">{session.id}</span>
            <Badge tone="neutral">{`${session.width}×${session.height}`}</Badge>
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
        <img
          src={sessionFrameUrl(session.id, { grid, tick })}
          alt={`Live viewport for ${session.id}`}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setCoords(null)}
          className="max-h-[68vh] max-w-full cursor-crosshair rounded-[12px] border border-line object-contain"
        />
      </div>
    </Card>
  );
}

function ComputerUseBody({ data, loadError, onRefresh }: {
  data: ConfiguredOverview;
  loadError: string;
  onRefresh: () => void;
}) {
  const now = useNow(30_000);
  const [selectedId, setSelectedId] = useState<string>('');
  const [live, setLive] = useState(true);
  const [grid, setGrid] = useState(data.defaultGrid);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<InspectorTab>('actions');
  const [showPlaytest, setShowPlaytest] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const activeSession = data.sessions.find((s) => s.id === selectedId) ?? data.sessions[0];

  const bumpFrame = useCallback(() => setTick((t) => t + 1), []);
  usePoll(true, onRefresh, OVERVIEW_POLL_MS);
  usePoll(live && Boolean(activeSession), bumpFrame, FRAME_POLL_MS);

  const { data: logs } = useLoad(
    () => (activeSession ? getComputerSessionLogs(activeSession.id) : Promise.resolve(undefined)),
    [activeSession?.id, tick],
    undefined,
  );

  const handleStop = async (id: string) => {
    setStoppingId(id);
    setNotice(null);
    try {
      await stopComputerSession(id);
      setNotice({ tone: 'success', text: `Stopped session "${id}".` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'danger', text: errMsg(err) });
    } finally {
      setStoppingId(null);
    }
  };

  return (
    <main className={PAGE_SHELL}>
      <PageHeader
        title="Computer Use"
        desktopOnlyTitle
        lead={<ComputerUseLead data={data} />}
        actions={(
          <>
            <Button size="sm" variant="primary" onClick={() => setShowPlaytest((v) => !v)}>
              Start Playtest
            </Button>
            <Button size="sm" variant="secondary" onClick={() => { onRefresh(); bumpFrame(); }}>
              Refresh
            </Button>
          </>
        )}
      />

      {loadError && <Alert tone="danger">{loadError}</Alert>}
      {!data.reachable && (
        <Alert tone="warning">{data.error ?? 'Computer Use sidecar is currently unreachable.'}</Alert>
      )}
      {notice && (
        <StatusStrip tone={notice.tone} message={notice.text} actionLabel="Dismiss" onAction={() => setNotice(null)} />
      )}

      {showPlaytest && (
        <StartPlaytestPanel
          onClose={() => setShowPlaytest(false)}
          onError={(text) => setNotice({ tone: 'danger', text })}
        />
      )}

      {data.sessions.length === 0 ? (
        <EmptyState
          title="No active browser sessions"
          detail="Start a game playtest or let Quack open a Computer Use session to watch it live here."
          action={
            !showPlaytest && (
              <Button size="sm" variant="primary" onClick={() => setShowPlaytest(true)}>
                Start Playtest
              </Button>
            )
          }
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Active sessions">
            {data.sessions.map((s) => {
              const errs = sessionErrorCount(s);
              const isSelected = activeSession?.id === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedId(s.id)}
                  className={`focus-ring inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-[12px] border px-3 py-1.5 text-[13px] transition ${isSelected ? 'border-accent bg-soft font-semibold text-ink' : 'border-line bg-surface font-medium text-ink-2 hover:bg-soft hover:text-ink'}`}
                >
                  <span className="font-mono">{s.id}</span>
                  <Badge tone="neutral">{`${s.width}×${s.height}`}</Badge>
                  {errs > 0 && <Badge tone="danger">{plural(errs, 'error')}</Badge>}
                </button>
              );
            })}
          </div>

          {activeSession && (
            <>
              <LiveViewportViewer
                session={activeSession}
                grid={grid}
                live={live}
                tick={tick}
                stopping={stoppingId === activeSession.id}
                onToggleGrid={() => { setGrid((g) => !g); bumpFrame(); }}
                onToggleLive={() => setLive((v) => !v)}
                onStop={() => void handleStop(activeSession.id)}
              />
              <SessionInspector logs={logs} tab={tab} onTab={setTab} now={now} />
            </>
          )}
        </>
      )}
    </main>
  );
}

/** Computer Use live viewer and game playtest launcher page (`#/computer-use`). */
export function ComputerUsePage() {
  const { data, error, reload } = useLoad(getComputerUseOverview, [], undefined);

  if (!data && !error) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Computer Use" desktopOnlyTitle />
        <p className="m-0 px-1 text-sm text-muted">Loading Computer Use status…</p>
      </main>
    );
  }

  if (error && !data) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Computer Use" desktopOnlyTitle />
        <Alert tone="danger" action={<Button size="sm" variant="secondary" onClick={reload}>Retry</Button>}>
          {error}
        </Alert>
      </main>
    );
  }

  if (!data) return null;

  if (!data.configured) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Computer Use" desktopOnlyTitle />
        <EmptyState
          title="Computer Use not configured"
          detail={data.message}
          action={(
            <a
              href="#/settings/extensions"
              className="focus-ring inline-flex min-h-9 items-center rounded-[10px] border border-line bg-soft px-3 text-[13px] font-semibold text-ink no-underline hover:bg-surface"
            >
              Configure in Settings → Extensions → Computer Use
            </a>
          )}
        />
      </main>
    );
  }

  return <ComputerUseBody data={data} loadError={error} onRefresh={reload} />;
}
