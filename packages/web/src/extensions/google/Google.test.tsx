import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { byVersion, Fail, fetchMock, routes, useHarness } from '../../test-harness.ts';
import { Google } from './Google.tsx';

const surfaceJson = (title: string) =>
  JSON.stringify({
    title,
    surfaceId: 'dashboard',
    messages: [
      { version: '1.0', createSurface: { surfaceId: 'dashboard', catalogId: basicCatalog.id } },
      { version: '1.0', updateComponents: { surfaceId: 'dashboard', components: [{ id: 'root', component: 'Text', text: title }] } },
    ],
  });

const ACCOUNTS = [
  { email: 'me@gmail.com', label: 'personal', scopes: ['gmail', 'calendar'], connectedAt: 1_700_000_000_000, lastError: null, isDefault: true },
  { email: 'work@corp.com', label: '', scopes: ['gmail', 'calendar'], connectedAt: 1_700_000_001_000, lastError: 'Google session expired', isDefault: false },
];

const sentBody = (method: string, path: string) => {
  const hit = fetchMock.mock.calls.find(([u, init]) => String(u) === path && (init?.method ?? 'GET') === method);
  expect(hit, `expected ${method} ${path}`).toBeDefined();
  return typeof hit?.[1]?.body === 'string' ? JSON.parse(hit[1].body) : undefined;
};

afterEach(() => {
  vi.unstubAllGlobals();
  location.hash = '';
  vi.restoreAllMocks();
});

describe('Google extension page', () => {
  useHarness(() => ({
    'GET /apps/google/status': { configured: true, missingEnv: [], redirectUri: 'https://quack.test/apps/google/auth/callback', accounts: ACCOUNTS },
    'GET /artifacts': { artifacts: [] },
    'GET /sessions/briefing%3Adaily/artifacts': { artifacts: [] },
    'POST /sessions/briefing%3Adaily/invocations?agent=quack': { status: 'accepted' },
    'PATCH /apps/google/accounts/work%40corp.com': { account: { ...ACCOUNTS[1], label: 'Work', isDefault: true } },
    'DELETE /apps/google/accounts/me%40gmail.com': { removed: 'me@gmail.com' },
  }));

  test('renders setup instructions when OAuth env vars are missing', async () => {
    routes['GET /apps/google/status'] = {
      configured: false,
      missingEnv: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
      redirectUri: 'https://quack.test/apps/google/auth/callback',
      accounts: [],
    };
    render(<Google />);
    expect(await screen.findByText('Google OAuth setup required')).toBeInTheDocument();
    expect(screen.getByText('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET')).toBeInTheDocument();
    expect(screen.getByText('https://quack.test/apps/google/auth/callback')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect account' })).not.toBeInTheDocument();
  });

  test('lists multiple accounts, edits labels, sets default, and disconnects', async () => {
    const user = userEvent.setup();
    location.hash = '#/google?connected=me%40gmail.com';
    render(<Google />);
    expect(await screen.findByText('me@gmail.com')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Connected me@gmail.com.');
    expect(screen.getByText('Reconnect needed')).toBeInTheDocument();
    expect(screen.getByText('Google session expired')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions for work@corp.com' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit label' }));
    await user.type(screen.getByLabelText('Nickname'), 'Work');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentBody('PATCH', 'apps/google/accounts/work%40corp.com')).toEqual({ label: 'Work' }));

    fetchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for work@corp.com' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }));
    await waitFor(() => expect(sentBody('PATCH', 'apps/google/accounts/work%40corp.com')).toEqual({ isDefault: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Actions for me@gmail.com' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Disconnect me@gmail.com?');
    expect(fetchMock.mock.calls.some(([u, i]) => String(u) === 'apps/google/accounts/me%40gmail.com' && i?.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u) === 'apps/google/accounts/me%40gmail.com' && i?.method === 'DELETE')).toBe(true));
  });

  test('opens OAuth in a popup when running as a standalone PWA and refreshes on completion message', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    render(<Google />);
    await screen.findByText('me@gmail.com');

    await user.click(screen.getByRole('button', { name: 'Connect account' }));
    expect(openSpy).toHaveBeenCalledWith('apps/google/auth/start?popup=1', '_blank');

    fetchMock.mockClear();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { origin: location.origin, data: { type: 'quack-google-oauth', connected: 'extra@gmail.com' } }));
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Connected extra@gmail.com.');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/google/status')).toBe(true));

    // Falls back to top-level navigation when the popup is blocked.
    openSpy.mockReturnValueOnce(null);
    const assignSpy = vi.fn();
    vi.stubGlobal('location', Object.assign(Object.create(Object.getPrototypeOf(location)), location, { assign: assignSpy }));
    await user.click(screen.getByRole('button', { name: 'Connect account' }));
    expect(assignSpy).toHaveBeenCalledWith('apps/google/auth/start');
  });

  test('renders the highest sealed dashboard version even when versions arrive ascending, and unblocks Refresh on timeout', async () => {
    const rows = [
      { session: 'briefing:daily', kind: 'a2ui.surface', version: 1, hash: 'h1', sealedAt: '2026-12-09T07:00:00Z', content: surfaceJson('Old v1 briefing') },
      { session: 'briefing:daily', kind: 'a2ui.surface', version: 2, hash: 'h2', sealedAt: '2026-12-10T07:00:00Z', content: surfaceJson('Fresh v2 briefing') },
    ];
    routes['GET /artifacts'] = { artifacts: rows.map(({ session, kind, version, hash, sealedAt }) => ({ session, kind, version, hash, sealedAt })) };
    routes['GET /sessions/briefing%3Adaily/artifacts'] = byVersion(rows);

    render(<Google />);
    expect(await screen.findByRole('heading', { name: 'Fresh v2 briefing' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Old v1 briefing' })).not.toBeInTheDocument();

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const refreshBtn = screen.getByRole('button', { name: 'Refresh' });
      fireEvent.click(refreshBtn);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled());
      // Polling stops after the bounded attempt limit and surfaces a retryable error.
      for (let i = 0; i < 40; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      }
      expect(await screen.findByRole('alert')).toHaveTextContent('The briefing did not seal a new dashboard.');
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('triggers briefing dashboard generation from the Google page when none exists yet', async () => {
    const user = userEvent.setup();
    render(<Google />);
    expect(await screen.findByText(/No email & calendar dashboard yet/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate dashboard' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('sessions/briefing%3Adaily/invocations?agent=quack') && i?.method === 'POST')).toBe(true),
    );
  });

  test('shows a calm message when the Google extension is not mounted', async () => {
    routes['GET /apps/google/status'] = new Fail(404, { detail: 'no such app' });
    render(<Google />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Google is not enabled on this server.');
  });

  test('surfaces errored account count in PageHeader, renders an above-the-fold alert before the dashboard, and offers direct Reconnect buttons', async () => {
    const user = userEvent.setup();
    const assignSpy = vi.fn();
    vi.stubGlobal('location', Object.assign(Object.create(Object.getPrototypeOf(location)), location, { assign: assignSpy }));

    render(<Google />);
    await screen.findByText('me@gmail.com');

    expect(screen.getByText('2 connected accounts')).toBeInTheDocument();
    expect(screen.getByText('1 needs reconnect')).toBeInTheDocument();

    const banner = screen.getByRole('region', { name: 'Account connection issues' });
    const dashboard = screen.getByRole('region', { name: 'Daily dashboard' });
    expect(banner.compareDocumentPosition(dashboard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner).toHaveTextContent(/work@corp\.com needs reconnection/);
    expect(banner).toHaveTextContent(/briefings may be incomplete or stale/i);

    await user.click(within(banner).getByRole('button', { name: 'Reconnect' }));
    expect(assignSpy).toHaveBeenCalledWith('apps/google/auth/start?account=work%40corp.com');

    assignSpy.mockClear();
    const erroredRow = screen.getByText('work@corp.com').closest('li')!;
    await user.click(within(erroredRow).getByRole('button', { name: 'Reconnect work@corp.com' }));
    expect(assignSpy).toHaveBeenCalledWith('apps/google/auth/start?account=work%40corp.com');

    const healthyRow = screen.getByText('me@gmail.com').closest('li')!;
    expect(within(healthyRow).queryByRole('button', { name: /Reconnect/ })).toBeNull();
  });

  test('renders nickname-first display, human-readable Google OAuth scopes, and connectedAt date with graceful fallbacks', async () => {
    const connectedMs = Date.UTC(2026, 3, 15, 12);
    routes['GET /apps/google/status'] = {
      configured: true,
      missingEnv: [],
      redirectUri: 'https://quack.test/apps/google/auth/callback',
      accounts: [
        {
          email: 'me@gmail.com',
          label: 'Personal',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/gmail.modify',
            'https://www.googleapis.com/auth/gmail.settings.basic',
            'https://www.googleapis.com/auth/calendar.events',
            'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
            'https://www.googleapis.com/auth/calendar.freebusy',
          ],
          connectedAt: connectedMs,
          lastError: null,
          isDefault: true,
        },
        {
          email: 'reader@corp.com',
          label: '',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
          connectedAt: connectedMs,
          lastError: null,
          isDefault: false,
        },
        {
          email: 'minimal@corp.com',
          label: 'Minimal',
          scopes: [],
          connectedAt: 0,
          lastError: null,
          isDefault: false,
        },
      ],
    };

    render(<Google />);
    expect(await screen.findByText('3 connected accounts')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Account connection issues' })).toBeNull();

    const personalRow = screen.getByText('me@gmail.com').closest('li')!;
    expect(within(personalRow).getByText('Personal').className).toContain('font-semibold');
    expect(within(personalRow).getByText('me@gmail.com').className).toContain('text-xs');
    expect(within(personalRow).getByText('Gmail & Calendar')).toBeInTheDocument();
    expect(within(personalRow).getByText('Connected Apr 15, 2026')).toBeInTheDocument();

    const readerRow = screen.getByText('reader@corp.com').closest('li')!;
    expect(within(readerRow).getByText('reader@corp.com').className).toContain('font-semibold');
    expect(within(readerRow).getByText('Gmail (read-only)')).toBeInTheDocument();
    expect(within(readerRow).getByText('Connected Apr 15, 2026')).toBeInTheDocument();

    const minimalRow = screen.getByText('minimal@corp.com').closest('li')!;
    expect(within(minimalRow).getByText('Writes require approval')).toBeInTheDocument();
    expect(within(minimalRow).queryByText(/1970/)).toBeNull();
  });

  test('lists multiple errored accounts in header and above-the-fold banner with individual Reconnect buttons', async () => {
    const user = userEvent.setup();
    const assignSpy = vi.fn();
    vi.stubGlobal('location', Object.assign(Object.create(Object.getPrototypeOf(location)), location, { assign: assignSpy }));
    routes['GET /apps/google/status'] = {
      configured: true,
      missingEnv: [],
      redirectUri: 'https://quack.test/apps/google/auth/callback',
      accounts: [
        { ...ACCOUNTS[0]!, lastError: 'Token revoked' },
        { ...ACCOUNTS[1]!, lastError: 'Google session expired' },
      ],
    };

    render(<Google />);
    await screen.findByText('me@gmail.com');
    expect(screen.getByText('2 connected accounts')).toBeInTheDocument();
    expect(screen.getByText('2 need reconnect')).toBeInTheDocument();

    const banner = screen.getByRole('region', { name: 'Account connection issues' });
    expect(banner).toHaveTextContent(/2 accounts need reconnection/);
    expect(banner).toHaveTextContent(/personal \(me@gmail\.com\), work@corp\.com/);
    await user.click(within(banner).getByRole('button', { name: 'Reconnect personal' }));
    expect(assignSpy).toHaveBeenCalledWith('apps/google/auth/start?account=me%40gmail.com');
  });
});
