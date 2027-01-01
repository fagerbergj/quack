import { useState, type SyntheticEvent } from 'react';
import { errMsg, usePoll } from '../../format.ts';
import {
  Alert, Badge, Button, Card, EmptyState, Field, PageHeader, Segmented, StatusStrip, ToggleChip,
} from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getComputerUseOverview,
  startPlaytest,
  type ComputerOverview,
  type ComputerViewportPreset,
} from './api.ts';
import { ActiveSessionsView, OVERVIEW_POLL_MS, type ViewportNotice } from './LiveViewport.tsx';

type ConfiguredOverview = Extract<ComputerOverview, { configured: true }>;

const PAGE_SHELL = 'mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-3 pb-16 sm:px-6 lg:pt-8';

const GAME_PRESETS: ReadonlyArray<{ name: string; url: string; driver?: 'browser' | 'android' }> = [
  { name: 'Quackstorm', url: 'http://games:3000/games/quackstorm' },
  { name: 'Kings Corner', url: 'http://games:3000/games/kings-corner' },
  { name: 'Battleship', url: 'http://games:3000/games/battleship' },
  { name: 'Blackjack', url: 'http://games:3000/games/blackjack' },
];

const ANDROID_PRESET = {
  name: 'NightsOut (Android)',
  url: 'android://com.wit.jasonfagerberg.nightsout',
  driver: 'android' as const,
};

const PRESET_OPTIONS: ReadonlyArray<readonly [ComputerViewportPreset, string]> = [
  ['desktop', 'Desktop'],
  ['mobile', 'Mobile'],
];

const driverDisplayName = (kind: string): string =>
  kind === 'browser' ? 'Playwright Browser' : kind === 'android' ? 'Android (ADB)' : kind;

function DriverBadge({ kind, reachable, active, maxSessions }: {
  kind: string;
  reachable: boolean;
  active: number;
  maxSessions: number;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{driverDisplayName(kind)}</span>
      {!reachable ? (
        <Badge tone="danger">Offline</Badge>
      ) : active > 0 ? (
        <Badge tone="accent">{`${active}/${maxSessions || active} active`}</Badge>
      ) : (
        <Badge tone="neutral">Idle</Badge>
      )}
    </span>
  );
}

function ComputerUseLead({ data }: { data: ConfiguredOverview }) {
  const list = data.drivers?.length
    ? data.drivers
    : [{ kind: data.driver, reachable: data.reachable, maxSessions: data.maxSessions }];
  return (
    <span className="inline-flex flex-wrap items-center gap-3 tabular-nums text-ink-2">
      {list.map((d) => {
        const active = data.sessions.filter((s) => (s.driver ?? data.driver) === d.kind).length;
        return <DriverBadge key={d.kind} kind={d.kind} reachable={d.reachable} active={active} maxSessions={d.maxSessions} />;
      })}
    </span>
  );
}

function StartPlaytestPanel({ hasAndroid, onClose, onError }: {
  hasAndroid: boolean;
  onClose: () => void;
  onError: (msg: string) => void;
}) {
  const presets = hasAndroid ? [...GAME_PRESETS, ANDROID_PRESET] : GAME_PRESETS;
  const [url, setUrl] = useState(presets[0]!.url);
  const [game, setGame] = useState(presets[0]!.name);
  const [preset, setPreset] = useState<ComputerViewportPreset>('desktop');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const pickPreset = (item: { name: string; url: string; driver?: 'browser' | 'android' }) => {
    setGame(item.name);
    setUrl(item.url);
    if (item.driver === 'android') setPreset('mobile');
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
        {presets.map((item) => (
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

function ComputerUseBody({ data, loadError, onRefresh }: {
  data: ConfiguredOverview;
  loadError: string;
  onRefresh: () => void;
}) {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [showPlaytest, setShowPlaytest] = useState(false);
  const [notice, setNotice] = useState<ViewportNotice | null>(null);

  usePoll(true, () => {
    if (!document.hidden) onRefresh();
  }, OVERVIEW_POLL_MS);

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
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onRefresh();
                setRefreshNonce((n) => n + 1);
              }}
            >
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
          hasAndroid={Boolean(data.drivers?.some((d) => d.kind === 'android') || data.driver === 'android')}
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
        <ActiveSessionsView
          sessions={data.sessions}
          defaultGrid={data.defaultGrid}
          refreshNonce={refreshNonce}
          onRefresh={onRefresh}
          onNotice={setNotice}
        />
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
