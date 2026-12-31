import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { RECENT_CAP } from './SessionList.tsx';
import { Fail, fetchMock, routes, sess, stubViewport, useHarness } from './test-harness.ts';

useHarness(() => ({ 'GET /sessions': { sessions: [] }, 'GET /agents': { agents: [] }, 'GET /artifacts': { artifacts: [] } }));
beforeEach(() => localStorage.clear());

const patchCalls = (url?: string) =>
  fetchMock.mock.calls
    .filter(([u, init]) => (url === undefined || String(u) === url) && init?.method === 'PATCH')
    .map(([u, init]) => [String(u), typeof init?.body === 'string' ? JSON.parse(init.body) : {}] as const);

// Newest first, as the server orders them.
const many = (n: number) => Array.from({ length: n }, (_, i) => sess(`gh:s${i}`, { title: i === 100 ? 'Needle' : `Session ${i}`, lastActivity: new Date(Date.UTC(2026, 10, 1) - i * 60_000).toISOString() }));

async function openRecent() {
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'Chats' });
  await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'View' }), 'recent');
  return screen.findByRole('region', { name: 'Recent' });
}

test('Recent renders the newest 50 and a button expands it in place', async () => {
  routes['GET /sessions'] = { sessions: many(120) };
  const recent = await openRecent();
  expect(within(recent).getAllByRole('link')).toHaveLength(RECENT_CAP);
  const more = within(recent).getByRole('button', { name: 'Show 70 more' });
  expect(more).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(more);
  expect(within(recent).getAllByRole('link')).toHaveLength(120);
  const fewer = within(recent).getByRole('button', { name: 'Show fewer' });
  expect(fewer).toHaveAttribute('aria-expanded', 'true');
  await userEvent.click(fewer);
  expect(within(recent).getAllByRole('link')).toHaveLength(RECENT_CAP);
});

test('a list within the cap has no expand button', async () => {
  routes['GET /sessions'] = { sessions: many(RECENT_CAP) };
  const recent = await openRecent();
  expect(within(recent).queryByRole('button', { name: /Show .* more|Show fewer/ })).toBeNull();
});

test('search finds a session past the cap', async () => {
  const rows = many(120);
  routes['GET /sessions'] = (url: string) => ({ sessions: new URL(url, 'http://x').searchParams.get('q')?.includes('Needle') ? [rows[100]] : rows });
  const recent = await openRecent();
  expect(within(recent).queryByRole('link', { name: /Needle/ })).toBeNull();
  // The search debounces on a timer; a fake clock steps past it instead of waiting on the real one.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search sessions' }), { target: { value: 'Needle' } });
    act(() => void vi.advanceTimersByTime(250));
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByRole('link', { name: /Needle/ }, { timeout: 5000 })).toBeInTheDocument();
  expect(within(await screen.findByRole('region', { name: 'Recent' })).getAllByRole('link')).toHaveLength(1);
});

test('an interrupted row says why in its tooltip and to screen readers', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:cut', { title: 'Cut off', lastActivity: '2026-11-02T01:00:00.000Z' })] };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const chats = await screen.findByRole('region', { name: 'Chats' });
  const why = 'The last run stopped before it finished; it resumes on the next message';
  expect(within(chats).getByTitle(why)).toHaveTextContent('Interrupted');
  expect(within(chats).getByRole('link')).toHaveAccessibleName(expect.stringContaining(why));
});

test('Tree mode groups priority buckets and collapsible branches with localStorage persistence and zero snooze/middot UI', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('home:main', { agent: 'quack', pinned: true, lastActivity: '2026-12-31T19:50:00.000Z' }),
      sess('ui:need', { title: 'Approve deploy', pendingAsks: 1, lastActivity: '2026-12-31T19:45:00.000Z' }),
      sess('ui:run', { title: 'Running audit', state: 'running', lastActivity: '2026-12-31T19:40:00.000Z' }),
      sess('ui:web1', { title: 'Tree sidebar', group: 'Web UI', lastRun: { outcome: 'succeeded', endedAt: '2026-12-31T19:30:00.000Z', failedSteps: [] }, expectedDeliverables: [{ kind: 'mockup.html', deliveredAt: '2026-12-31T18:00:00.000Z' }, { kind: 'github.pr' }], lastActivity: '2026-12-31T19:30:00.000Z' }),
      sess('github:fagerbergj/quack#2841', { title: 'feat: tree view', lastActivity: '2026-12-31T19:20:00.000Z' }),
      sess('briefing:morning', { title: 'Daily Briefing', lastActivity: '2026-12-31T19:10:00.000Z' }),
      sess('ui:chat', { title: 'Quick thought', lastActivity: '2026-12-31T19:00:00.000Z' }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  const view = render(<App />);

  expect(await screen.findByRole('region', { name: 'Pinned' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Needs you' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Running' })).toBeInTheDocument();
  const webUi = screen.getByRole('region', { name: 'Web UI' });
  expect(within(webUi).getByText('1 of 2 delivered')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'quack' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Standing' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Chats' })).toBeInTheDocument();

  // Hard product constraints: zero snooze UI, zero middots, zero Custom/Repo text labels.
  const listText = screen.getByRole('region', { name: 'Sessions' }).textContent ?? '';
  expect(listText).not.toMatch(/snooz/i);
  expect(listText).not.toContain('·');
  expect(listText).not.toMatch(/\bCustom\b|\bRepo\b/);

  // Collapse Web UI branch and confirm persistence across remount.
  const toggle = within(webUi).getByRole('button', { name: /^Web UI\b/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(within(webUi).queryByRole('link', { name: /Tree sidebar/ })).toBeNull();

  view.unmount();
  render(<App />);
  const webUiAfter = await screen.findByRole('region', { name: 'Web UI' });
  expect(within(webUiAfter).getByRole('button', { name: /^Web UI\b/ })).toHaveAttribute('aria-expanded', 'false');
  expect(within(webUiAfter).queryByRole('link', { name: /Tree sidebar/ })).toBeNull();
});

test('switching View between Tree and Recent is client-only and triggers zero extra /sessions fetches', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:a', { title: 'Alpha', group: 'Web UI' })] };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'Web UI' });

  const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('sessions?')).length;
  const before = listCalls();

  await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'View' }), 'recent');
  expect(await screen.findByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(listCalls()).toBe(before);

  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Group' }), 'Web UI');
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([u]) => new URL(String(u), 'http://x').searchParams.get('q')?.includes('group:Web\\ UI')),
  ).toBe(true));
});

test('row overflow actions and branch Archive finished support Undo toast and Cmd/Ctrl+Z', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:a', { title: 'Alpha', group: 'Web UI', lastActivity: '2026-12-31T19:00:00.000Z' }),
      sess('ui:b', { title: 'Beta', group: 'Web UI', lastActivity: '2026-12-31T18:00:00.000Z' }),
    ],
  };
  routes['PATCH /sessions/ui%3Aa'] = { key: 'ui:a' };
  routes['PATCH /sessions/ui%3Ab'] = { key: 'ui:b' };

  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'Web UI' });

  // Pin Alpha via row overflow menu, then undo with Ctrl+Z.
  await userEvent.click(screen.getByRole('button', { name: 'Actions for Alpha' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
  expect(await screen.findByText('Pinned Alpha')).toBeInTheDocument();
  expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ pinned: true }]);

  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ pinned: true }, { pinned: false }]);
  });

  // Bulk archive branch via Group actions menu, then click Undo button.
  await userEvent.click(screen.getByRole('button', { name: 'Group actions for Web UI' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Archive finished (2)' }));
  const status = await screen.findByRole('status');
  expect(status).toHaveTextContent('Archived 2 in Web UI');

  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    const unarchives = patchCalls();
    expect(unarchives).toContainEqual(['sessions/ui%3Aa', { state: 'stopped' }]);
    expect(unarchives).toContainEqual(['sessions/ui%3Ab', { state: 'stopped' }]);
  });
});

test('organize banner opens an in-place review modal without leaving #/sessions and archives only selected threads with Undo', async () => {
  const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
  routes['GET /sessions'] = {
    sessions: [
      sess('home:main', { title: 'Home', pinned: true, lastActivity: oldIso }),
      ...Array.from({ length: 6 }, (_, i) => sess(`ui:stale${i}`, { title: `Stale ${i}`, lastActivity: oldIso })),
    ],
  };
  for (let i = 0; i < 6; i++) routes[`PATCH /sessions/ui%3Astale${i}`] = { key: `ui:stale${i}`, state: 'archived' };

  stubViewport(false);
  location.hash = '#/sessions';
  const view = render(<App />);

  expect(await screen.findByText('6 threads to organize')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss organize suggestion' }));
  expect(screen.queryByText('6 threads to organize')).toBeNull();

  // Remount to verify Review opens the in-place Organize dialog without leaving #/sessions.
  view.unmount();
  render(<App />);
  expect(await screen.findByText('6 threads to organize')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(location.hash).toBe('#/sessions');

  const dlg = screen.getByRole('dialog', { name: 'Organize threads' });
  expect(within(dlg).queryByText('Home')).toBeNull();
  // Uncheck Stale 0 so only 5 are archived.
  await userEvent.click(within(dlg).getByLabelText(/Stale 0/));
  await userEvent.click(within(dlg).getByRole('button', { name: 'Archive 5' }));

  const status = await screen.findByRole('status');
  expect(status).toHaveTextContent('Archived 5 threads');
  expect(patchCalls('sessions/ui%3Astale0')).toHaveLength(0);
  expect(patchCalls('sessions/ui%3Astale1').map(([, b]) => b)).toEqual([{ state: 'archived' }]);
  expect(location.hash).toBe('#/sessions');

  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Astale1').map(([, b]) => b)).toEqual([{ state: 'archived' }, { state: 'stopped' }]);
  });
});

test('row Move to group dialog picks existing groups and supports Undo', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:a', { title: 'Alpha', group: 'Web UI' }),
      sess('ui:b', { title: 'Beta' }),
    ],
  };
  routes['PATCH /sessions/ui%3Ab'] = { key: 'ui:b' };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'Chats' });

  await userEvent.click(screen.getByRole('button', { name: 'Actions for Beta' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Move to group…' }));
  const dlg = screen.getByRole('dialog', { name: 'Move to group' });
  await userEvent.click(within(dlg).getByRole('button', { name: 'Web UI' }));
  await userEvent.click(within(dlg).getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Moved Beta to Web UI')).toBeInTheDocument();

  const status = screen.getByRole('status');
  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Ab').map(([, b]) => b)).toEqual([{ group: 'Web UI' }, { group: null }]);
  });
});

test('session filters sync to the URL, persist across unmount/remount, and partial Archive finished offers Undo only for archived keys', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:a', { title: 'Alpha', group: 'Web UI' }),
      sess('ui:b', { title: 'Beta', group: 'Web UI' }),
    ],
  };
  routes['PATCH /sessions/ui%3Aa'] = { key: 'ui:a', state: 'archived' };
  routes['PATCH /sessions/ui%3Ab'] = new Fail(409, { detail: 'conflict' });
  stubViewport(false);
  location.hash = '#/sessions';
  const view = render(<App />);
  await screen.findByRole('region', { name: 'Web UI' });

  // Set View = Recent in Filters: URL updates immediately and survives unmount/remount.
  await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'View' }), 'recent');
  expect(screen.getByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(location.hash).toBe('#/sessions?layout=recent');

  view.unmount();
  localStorage.clear();
  render(<App />);
  expect(await screen.findByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Filter, 1 set' })).toBeInTheDocument();

  // Removing the filter clears the URL back to #/sessions, and Archive finished with a partial failure offers Undo only for ui:a.
  await userEvent.click(screen.getByRole('button', { name: 'Remove View: Recent' }));
  expect(location.hash).toBe('#/sessions');
  await screen.findByRole('region', { name: 'Web UI' });
  await userEvent.click(screen.getByRole('button', { name: 'Group actions for Web UI' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Archive finished (2)' }));

  expect(await screen.findByText('Archived 1 in Web UI')).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('conflict');

  const status = screen.getByRole('status');
  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ state: 'archived' }, { state: 'stopped' }]);
  });
});
