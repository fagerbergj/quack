import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudioProps } from '../../extension.ts';
import { jsonRes } from '../../test-harness.ts';
import {
  formatActionSummary,
  sessionErrorCount,
  type ComputerLogs,
  type ComputerOverview,
  type PlaytestReport,
} from './api.ts';
import { ComputerUsePage } from './ComputerUsePage.tsx';
import { FRAME_POLL_MS, LiveViewport } from './LiveViewport.tsx';
import { PlaytestReportCard } from './PlaytestReportCard.tsx';
import { matchPlaytestSessions, PlaytestStudio } from './PlaytestStudio.tsx';
import { computerUseExtension } from './index.ts';

class FakeImage {
  static instances: FakeImage[] = [];
  static autoLoad = true;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private _src = '';

  constructor() {
    FakeImage.instances.push(this);
  }

  get src() {
    return this._src;
  }

  set src(val: string) {
    this._src = val;
    if (FakeImage.autoLoad) {
      queueMicrotask(() => this.onload?.());
    }
  }
}

const origImage = globalThis.Image;

function installFakeImage(autoLoad = true) {
  FakeImage.instances = [];
  FakeImage.autoLoad = autoLoad;
  globalThis.Image = FakeImage as unknown as typeof Image;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  history.replaceState(null, '', '#/');
  globalThis.Image = origImage;
  FakeImage.instances = [];
  FakeImage.autoLoad = true;
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

const SAMPLE_OVERVIEW: ComputerOverview = {
  configured: true,
  driver: 'browser',
  reachable: true,
  health: { ok: true, driver: 'playwright', activeSessions: 2, maxSessions: 4 },
  sessions: [
    {
      id: 'player-1',
      url: 'http://games:3000/games/blackjack',
      title: 'Blackjack',
      width: 1280,
      height: 720,
      preset: 'desktop',
      errorCounts: { console: 1, page: 0, network: 0 },
    },
    {
      id: 'player-2',
      url: 'http://games:3000/games/blackjack',
      title: 'Blackjack',
      width: 390,
      height: 844,
      preset: 'mobile',
      errorCount: 2,
    },
  ],
  maxSessions: 4,
  allowedHosts: ['games', 'games:3000'],
  allowPublicUrls: false,
  defaultGrid: false,
};

const SAMPLE_LOGS: ComputerLogs = {
  session: SAMPLE_OVERVIEW.sessions[0]!,
  console: [{ type: 'error', text: 'WebSocket reconnect failed' }],
  pageErrors: [],
  networkErrors: [{ url: 'http://games:3000/api/room', method: 'POST', status: 500 }],
  actions: [{ at: new Date().toISOString(), action: { type: 'click', x: 640, y: 360 }, durationMs: 18 }],
};

const SAMPLE_REPORT: PlaytestReport = {
  game: 'Kings Corner',
  url: 'http://games:3000/games/kings-corner',
  verdict: 'issues_found',
  viewportsTested: ['desktop (1280x720)', 'mobile (390x844)'],
  summary: 'Desktop card play works smoothly, but mobile hand overlaps the draw pile.',
  checks: [
    { name: 'Desktop boot & dealing', passed: true, notes: 'All 4 piles dealt cleanly.' },
    { name: 'Mobile layout fit', passed: false, notes: 'Bottom cards clip draw button.' },
  ],
  bugs: [
    {
      severity: 'major',
      category: 'visual_defect',
      title: 'Mobile hand overlaps draw button',
      repro: 'Open at 390x844 and deal a 7-card hand.',
      expected: 'Draw button stays clear of player hand.',
      actual: 'Rightmost card covers half the draw button.',
    },
  ],
  consoleErrorCount: 0,
  networkErrorCount: 1,
};

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

function mockComputerUseApi(overview: ComputerOverview = SAMPLE_OVERVIEW) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(urlOf(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    if (url.pathname.endsWith('/apps/computer-use/overview') && method === 'GET') return jsonRes(overview);
    if (url.pathname.endsWith('/logs') && method === 'GET') return jsonRes(SAMPLE_LOGS);
    if (url.pathname.includes('/apps/computer-use/sessions/') && method === 'DELETE') {
      return jsonRes({ ok: true, closed: 'player-1' });
    }
    if (url.pathname.endsWith('/apps/computer-use/playtest') && method === 'POST') {
      return jsonRes({ sessionKey: 'playtest:quackstorm', url: 'http://games:3000/games/quackstorm', game: 'Quackstorm', created: true });
    }
    return jsonRes({ error: 'not found' }, 404);
  });
}

function makeStudioProps(over: Partial<StudioProps> = {}): StudioProps {
  return {
    sessionKey: 'playtest:blackjack',
    artifacts: [],
    approvals: [],
    running: true,
    decided: () => {},
    questions: [],
    activity: 'Playtesting Blackjack',
    stand: () => undefined,
    ...over,
  };
}

describe('ComputerUsePage', () => {
  it('renders unconfigured empty state linking to Settings -> Extensions', async () => {
    mockComputerUseApi({ configured: false, driver: 'browser', message: 'Set COMPUTER_USE_URL to connect.' });
    render(<ComputerUsePage />);
    expect(await screen.findByText('Computer Use not configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure in Settings/ })).toHaveAttribute('href', '#/settings/extensions');
  });

  it('renders active sessions, double-buffered viewport, errorCount badges, inspector tabs, and Start Playtest form', async () => {
    installFakeImage(true);
    const spy = mockComputerUseApi();
    render(<ComputerUsePage />);

    expect(await screen.findByAltText('Live viewport for player-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /player-1.*1 error/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /player-2.*2 errors/ })).toBeInTheDocument();
    expect(await screen.findByText('click (640, 360)')).toBeInTheDocument();

    // Switch to Console & Network tab
    fireEvent.click(screen.getByRole('tab', { name: /Console & Network/ }));
    expect(await screen.findByText('WebSocket reconnect failed')).toBeInTheDocument();
    expect(screen.getByText(/POST http:\/\/games:3000\/api\/room/)).toBeInTheDocument();

    // Toggle Grid overlay preloads a grid=true frame and swaps img src on load
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    await waitFor(() => {
      expect(screen.getByAltText('Live viewport for player-1').getAttribute('src')).toContain('grid=true');
    });

    // Launch a playtest via inline form
    fireEvent.click(screen.getByRole('button', { name: 'Start Playtest' }));
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() => expect(location.hash).toBe('#/s/playtest%3Aquackstorm'));
    expect(spy.mock.calls.some(([u, init]) => urlOf(u).includes('apps/computer-use/playtest') && init?.method === 'POST')).toBe(true);
  });

  it('renders idle state when connected with 0 active sessions', async () => {
    mockComputerUseApi({ ...SAMPLE_OVERVIEW, sessions: [] });
    render(<ComputerUsePage />);
    expect(await screen.findByText('No active browser sessions')).toBeInTheDocument();
  });

  it('shows side-by-side Browser + Android driver badges, Android session pill, and NightsOut preset', async () => {
    installFakeImage(true);
    mockComputerUseApi({
      ...SAMPLE_OVERVIEW,
      drivers: [
        { kind: 'browser', reachable: true, maxSessions: 4 },
        { kind: 'android', reachable: true, maxSessions: 1 },
      ],
      sessions: [
        { ...SAMPLE_OVERVIEW.sessions[0]!, driver: 'browser' },
        {
          id: 'nightsout-1',
          driver: 'android',
          device: 'target',
          apiLevel: 36,
          url: 'android://com.wit.jasonfagerberg.nightsout',
          title: 'NightsOut',
          width: 1080,
          height: 2400,
          preset: 'mobile',
          hasTouch: true,
        },
      ],
    });
    render(<ComputerUsePage />);
    expect(await screen.findByText('Playwright Browser')).toBeInTheDocument();
    expect(screen.getByText('Android (ADB)')).toBeInTheDocument();
    expect(screen.getByText('nightsout-1')).toBeInTheDocument();
    expect(screen.getAllByText('Android API 36').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: 'Start Playtest' }));
    expect(screen.getByRole('button', { name: 'NightsOut (Android)' })).toBeInTheDocument();
  });
});

describe('LiveViewport double buffering', () => {
  it('shows placeholder before first load, swaps only on onload, guards in-flight polls, and pauses when hidden or paused', () => {
    vi.useFakeTimers();
    installFakeImage(false);

    const { rerender } = render(
      <LiveViewport
        session={SAMPLE_OVERVIEW.sessions[0]!}
        grid={false}
        live
        stopping={false}
        onToggleGrid={() => {}}
        onToggleLive={() => {}}
        onStop={() => {}}
      />,
    );

    // Before first frame loads, placeholder renders and 1 Image preload is in flight.
    expect(screen.getByText('Connecting to live viewport…')).toBeInTheDocument();
    expect(screen.queryByAltText('Live viewport for player-1')).toBeNull();
    expect(FakeImage.instances).toHaveLength(1);

    // While frame 1 is still in flight, poll ticks must not pile up new requests.
    act(() => { vi.advanceTimersByTime(FRAME_POLL_MS * 3); });
    expect(FakeImage.instances).toHaveLength(1);

    // Once frame 1 finishes onload, img renders with frame 1 src.
    const frame1 = FakeImage.instances[0]!;
    act(() => { frame1.onload?.(); });
    const img = screen.getByAltText('Live viewport for player-1');
    expect(img).toHaveAttribute('src', frame1.src);

    // Next poll tick preloads frame 2 offscreen while frame 1 stays displayed.
    act(() => { vi.advanceTimersByTime(FRAME_POLL_MS); });
    expect(FakeImage.instances).toHaveLength(2);
    expect(screen.getByAltText('Live viewport for player-1')).toHaveAttribute('src', frame1.src);

    // If frame 2 errors, frame 1 stays displayed (no flicker) and Reconnecting badge shows.
    act(() => { FakeImage.instances[1]!.onerror?.(); });
    expect(screen.getByAltText('Live viewport for player-1')).toHaveAttribute('src', frame1.src);
    expect(screen.getByText('Reconnecting')).toBeInTheDocument();

    // Frame 3 loads cleanly and swaps src, clearing Reconnecting.
    act(() => { vi.advanceTimersByTime(FRAME_POLL_MS); });
    expect(FakeImage.instances).toHaveLength(3);
    const frame3 = FakeImage.instances[2]!;
    act(() => { frame3.onload?.(); });
    expect(screen.getByAltText('Live viewport for player-1')).toHaveAttribute('src', frame3.src);
    expect(screen.queryByText('Reconnecting')).toBeNull();

    // When document is hidden, poll ticks do not issue requests.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    act(() => { vi.advanceTimersByTime(FRAME_POLL_MS * 2); });
    expect(FakeImage.instances).toHaveLength(3);

    // When live is false (paused), poll ticks do not issue requests even when visible.
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    rerender(
      <LiveViewport
        session={SAMPLE_OVERVIEW.sessions[0]!}
        grid={false}
        live={false}
        stopping={false}
        onToggleGrid={() => {}}
        onToggleLive={() => {}}
        onStop={() => {}}
      />,
    );
    act(() => { vi.advanceTimersByTime(FRAME_POLL_MS * 3); });
    expect(FakeImage.instances).toHaveLength(3);
  });
});

describe('PlaytestStudio', () => {
  it('auto-matches game slug sessions, switches between bj-p1 and bj-p2, and falls back when no slug matches', async () => {
    installFakeImage(true);
    const sessions = [
      { id: 'qs-1', url: 'http://games:3000/games/quackstorm', width: 1280, height: 720, errorCount: 0 },
      { id: 'bj-p1', url: 'http://games:3000/games/blackjack', width: 1280, height: 720, errorCount: 0 },
      { id: 'bj-p2', url: 'http://games:3000/games/blackjack', width: 390, height: 844, errorCount: 1 },
    ];
    mockComputerUseApi({ ...SAMPLE_OVERVIEW, sessions });

    expect(matchPlaytestSessions('playtest:blackjack', sessions).map((s) => s.id)).toEqual(['bj-p1', 'bj-p2']);
    expect(matchPlaytestSessions('playtest:blackjack-ab12c', sessions).map((s) => s.id)).toEqual(['bj-p1', 'bj-p2']);
    expect(matchPlaytestSessions('playtest:unknown', sessions).map((s) => s.id)).toEqual(['qs-1', 'bj-p1', 'bj-p2']);

    render(<PlaytestStudio {...makeStudioProps({ sessionKey: 'playtest:blackjack' })} />);

    expect(await screen.findByAltText('Live viewport for bj-p1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /qs-1/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /bj-p2/ }));
    expect(await screen.findByAltText('Live viewport for bj-p2')).toBeInTheDocument();
  });

  it('shows the sealed playtest.report card once browser sessions close, or an idle link when no report exists', async () => {
    mockComputerUseApi({ ...SAMPLE_OVERVIEW, sessions: [] });

    const { rerender } = render(
      <PlaytestStudio
        {...makeStudioProps({
          running: false,
          artifacts: [
            { kind: 'playtest.report', version: 1, hash: 'h1', content: JSON.stringify(SAMPLE_REPORT), sealedAt: 1_700_000_000_000 },
          ],
        })}
      />,
    );

    expect(await screen.findByText('Kings Corner')).toBeInTheDocument();
    expect(screen.getByText('Issues found')).toBeInTheDocument();

    rerender(<PlaytestStudio {...makeStudioProps({ running: false, artifacts: [] })} />);
    expect(await screen.findByText('No active browser sessions')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Computer Use' })).toHaveAttribute('href', '#/computer-use');
  });
});

describe('PlaytestReportCard, helpers & extension metadata', () => {
  it('renders verdict, checks, expandable bugs, and supports resilient errorCount & flat action formatting', () => {
    render(
      <PlaytestReportCard
        a={{ kind: 'playtest.report', version: 1, hash: 'h1', content: JSON.stringify(SAMPLE_REPORT), sealedAt: 1_700_000_000_000 }}
        report={SAMPLE_REPORT}
      />,
    );

    expect(screen.getByText('Issues found')).toBeInTheDocument();
    expect(screen.getByText('Kings Corner')).toBeInTheDocument();
    expect(screen.getByText('1/2 passed')).toBeInTheDocument();
    expect(screen.getByText('Mobile hand overlaps draw button')).toBeInTheDocument();
    expect(screen.getByText('1 network error')).toBeInTheDocument();

    expect(sessionErrorCount({ id: 'a', url: '', width: 100, height: 100, errorCount: 4 })).toBe(4);
    expect(sessionErrorCount({ id: 'b', url: '', width: 100, height: 100, errorCounts: { console: 1, page: 2, network: 3 } })).toBe(6);
    expect(formatActionSummary({ at: '2026-01-01T00:00:00Z', type: 'click', x: 100, y: 200 })).toBe('click (100, 200)');
    expect(formatActionSummary({ at: '2026-01-01T00:00:00Z', action: { type: 'drag', fromX: 1, fromY: 2, toX: 3, toY: 4 } })).toBe('drag (1, 2) → (3, 4)');

    expect(computerUseExtension.steps?.computer_open?.({ id: 'player-1', url: 'http://games:3000' })).toBe('Opening "player-1" at http://games:3000');
    expect(computerUseExtension.steps?.computer_close?.({ all: true })).toBe('Closing all browser sessions');
    expect(computerUseExtension.session?.match({ key: 'playtest:quackstorm', agent: 'quack' })).toBe(true);
    expect(computerUseExtension.studio?.match('playtest:quackstorm')).toBe(true);
    expect(computerUseExtension.studio?.label).toBe('Live View');
    expect(computerUseExtension.studio?.kinds).toEqual(['playtest.report']);
    expect(computerUseExtension.studio?.owns({ id: 'a1', tool: 'computer_action', args: {}, requestedAt: 1 })).toBe(false);
  });
});
