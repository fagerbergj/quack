import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonRes } from '../../test-harness.ts';
import type { ComputerLogs, ComputerOverview, PlaytestReport } from './api.ts';
import { ComputerUsePage } from './ComputerUsePage.tsx';
import { PlaytestReportCard } from './PlaytestReportCard.tsx';
import { computerUseExtension } from './index.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  history.replaceState(null, '', '#/');
  vi.restoreAllMocks();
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
      errorCounts: { console: 0, page: 0, network: 0 },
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

describe('ComputerUsePage', () => {
  it('renders unconfigured empty state linking to Settings -> Extensions', async () => {
    mockComputerUseApi({ configured: false, driver: 'browser', message: 'Set COMPUTER_USE_URL to connect.' });
    render(<ComputerUsePage />);
    expect(await screen.findByText('Computer Use not configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure in Settings/ })).toHaveAttribute('href', '#/settings/extensions');
  });

  it('renders active sessions, live viewport frame, inspector tabs, and Start Playtest form', async () => {
    const spy = mockComputerUseApi();
    render(<ComputerUsePage />);

    expect(await screen.findByAltText('Live viewport for player-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /player-2/ })).toBeInTheDocument();
    expect(await screen.findByText('click (640, 360)')).toBeInTheDocument();

    // Switch to Console & Network tab
    fireEvent.click(screen.getByRole('tab', { name: /Console & Network/ }));
    expect(await screen.findByText('WebSocket reconnect failed')).toBeInTheDocument();
    expect(screen.getByText(/POST http:\/\/games:3000\/api\/room/)).toBeInTheDocument();

    // Toggle Grid overlay updates img src
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(screen.getByAltText('Live viewport for player-1').getAttribute('src')).toContain('grid=true');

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
});

describe('PlaytestReportCard & extension metadata', () => {
  it('renders verdict, checks, expandable bugs, and error counts cleanly', () => {
    const report: PlaytestReport = {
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

    render(
      <PlaytestReportCard
        a={{ kind: 'playtest.report', version: 1, hash: 'h1', content: JSON.stringify(report), sealedAt: 1_700_000_000_000 }}
        report={report}
      />,
    );

    expect(screen.getByText('Issues found')).toBeInTheDocument();
    expect(screen.getByText('Kings Corner')).toBeInTheDocument();
    expect(screen.getByText('1/2 passed')).toBeInTheDocument();
    expect(screen.getByText('Mobile hand overlaps draw button')).toBeInTheDocument();
    expect(screen.getByText('1 network error')).toBeInTheDocument();

    expect(computerUseExtension.steps?.computer_open?.({ id: 'player-1', url: 'http://games:3000' })).toBe('Opening "player-1" at http://games:3000');
    expect(computerUseExtension.steps?.computer_close?.({ all: true })).toBe('Closing all browser sessions');
    expect(computerUseExtension.session?.match({ key: 'playtest:quackstorm', agent: 'quack' })).toBe(true);
  });
});
