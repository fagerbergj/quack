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

const many = (n: number) => Array.from({ length: n }, (_, i) => sess(`gh:s${i}`, { title: i === 100 ? 'Needle' : `Session ${i}`, lastActivity: new Date(Date.UTC(2026, 10, 1) - i * 60_000).toISOString() }));

async function openRecent() {
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'Other' });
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

test('an interrupted row says why in its tooltip and to screen readers, and a sole scope auto-expands', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:cut', { title: 'Cut off', lastActivity: '2026-11-02T01:00:00.000Z' })] };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const other = await screen.findByRole('region', { name: 'Other' });
  expect(within(other).getByRole('button', { name: /^Other\b/ })).toHaveAttribute('aria-expanded', 'true');
  const why = 'The last run stopped before it finished; it resumes on the next message';
  expect(within(other).getByTitle(why)).toHaveTextContent('Interrupted');
  expect(within(other).getByRole('link')).toHaveAccessibleName(expect.stringContaining(why));
  // User can still collapse a sole auto-expanded section.
  await userEvent.click(within(other).getByRole('button', { name: /^Other\b/ }));
  expect(within(other).getByRole('button', { name: /^Other\b/ })).toHaveAttribute('aria-expanded', 'false');
});

test('a sole Layer 2 sub-layer auto-expands, collapses on click, and stays collapsed after Collapse all scopes', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:pr1', {
        title: 'Solo PR work',
        labels: [{ path: 'quack/prs', source: 'rule' }],
        lastActivity: '2026-12-31T19:00:00.000Z',
      }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const quack = await screen.findByRole('region', { name: 'quack' });
  expect(within(quack).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'true');
  const prSub = within(quack).getByRole('region', { name: 'Pull requests in quack' });
  const prBtn = within(prSub).getByRole('button', { name: /^Pull requests\b/ });
  expect(prBtn).toHaveAttribute('aria-expanded', 'true');
  expect(within(prSub).getByRole('link', { name: /Solo PR work/ })).toBeInTheDocument();

  await userEvent.click(prBtn);
  expect(prBtn).toHaveAttribute('aria-expanded', 'false');
  expect(within(prSub).queryByRole('link', { name: /Solo PR work/ })).toBeNull();

  await userEvent.click(prBtn);
  expect(prBtn).toHaveAttribute('aria-expanded', 'true');

  await userEvent.click(screen.getByRole('button', { name: 'Sort: Activity' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Collapse all scopes' }));
  expect(within(quack).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'false');
  // Re-opening quack keeps Pull requests collapsed because Collapse all recorded it.
  await userEvent.click(within(quack).getByRole('button', { name: /^quack\b/ }));
  expect(within(quack).getByRole('button', { name: /^Pull requests\b/ })).toHaveAttribute('aria-expanded', 'false');
});

test('Tree mode collapses scopes by default, persists expansion, duplicates multi-label sessions, sorts cleanly, and has zero snooze/middot UI', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('home:main', { agent: 'quack', pinned: true, lastActivity: '2026-12-31T19:50:00.000Z' }),
      sess('ui:need', {
        title: 'Release notes approval',
        pendingAsks: 1,
        labels: [{ path: 'lintdec/prs', source: 'rule' }],
        expectedDeliverables: [{ kind: 'github.pr', ref: 'fagerbergj/lintdec#1042', status: 'open' }],
        lastActivity: '2026-12-31T19:45:00.000Z',
      }),
      sess('ui:cross', {
        title: 'Cross-repo voice & ASR rollout',
        state: 'running',
        labels: [
          { path: 'quack/prs', source: 'rule', rule: 'github PR tools' },
          { path: 'home-server/prs', source: 'rule', rule: 'github PR tools' },
        ],
        expectedDeliverables: [
          { kind: 'github.pr', ref: 'fagerbergj/quack#2880', status: 'merged' },
          { kind: 'github.pr', ref: 'fagerbergj/home-server#412', status: 'open' },
        ],
        lastActivity: '2026-12-31T19:40:00.000Z',
      }),
      sess('test-audit:fagerbergj/quack', {
        title: 'Weekly test suite audit',
        labels: [{ path: 'quack/routines', source: 'rule' }],
        lastActivity: '2026-12-31T19:30:00.000Z',
      }),
      sess('ui:bench', { title: 'Benchmark notes', lastActivity: '2026-12-31T19:00:00.000Z' }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  const view = render(<App />);

  expect(await screen.findByRole('region', { name: 'Pinned' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Needs you' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Running' })).toBeInTheDocument();
  expect(screen.getByText('1 session to organize')).toBeInTheDocument();

  // Layer 1 scopes start collapsed by default; lintdec shows an amber needs dot when collapsed.
  const quack = screen.getByRole('region', { name: 'quack' });
  const lintdec = screen.getByRole('region', { name: 'lintdec' });
  expect(within(quack).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'false');
  expect(within(lintdec).getByLabelText('Contains a session that needs you')).toBeInTheDocument();

  // Hard product constraints: zero snooze UI, zero middots.
  const listText = screen.getByRole('region', { name: 'Sessions' }).textContent ?? '';
  expect(listText).not.toMatch(/snooz/i);
  expect(listText).not.toContain('·');

  // Expand quack and its Pull requests sub-layer, confirm routine is pinned at top and cross-repo shows + home-server.
  await userEvent.click(within(quack).getByRole('button', { name: /^quack\b/ }));
  expect(within(quack).getByRole('link', { name: /Weekly test suite audit/ })).toBeInTheDocument();
  const prSub = within(quack).getByRole('region', { name: 'Pull requests in quack' });
  const prToggle = within(prSub).getByRole('button', { name: /^Pull requests\b/ });
  expect(prToggle).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(prToggle);
  expect(within(prSub).getByRole('link', { name: /Cross-repo voice & ASR rollout/ })).toBeInTheDocument();
  expect(within(prSub).getByText('+ home-server')).toBeInTheDocument();

  // Expansion persists in quack.inbox.expanded.v1 across remount.
  expect(JSON.parse(localStorage.getItem('quack.inbox.expanded.v1')!)).toEqual(expect.arrayContaining(['quack', 'quack/prs']));
  view.unmount();
  render(<App />);
  const quackAfter = await screen.findByRole('region', { name: 'quack' });
  expect(within(quackAfter).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'true');
  expect(within(quackAfter).getByRole('link', { name: /Cross-repo voice & ASR rollout/ })).toBeInTheDocument();

  // Expand all / Collapse all and Sort menu update URL without extra /sessions fetches.
  const listCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('sessions?')).length;
  await userEvent.click(screen.getByRole('button', { name: 'Sort: Activity' }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
  expect(location.hash).toBe('#/sessions?sort=title');
  expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith('sessions?')).length).toBe(listCallsBefore);
  // Title sort orders scopes alphabetically (home-server, lintdec, quack, Other).
  const scopeNamesByTitle = ['home-server', 'lintdec', 'quack', 'Other'];
  const scopeEls = scopeNamesByTitle.map((n) => screen.getByRole('region', { name: n }));
  for (let i = 1; i < scopeEls.length; i++) {
    expect(scopeEls[i - 1]!.compareDocumentPosition(scopeEls[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }

  await userEvent.click(screen.getByRole('button', { name: 'Sort: Title' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Collapse all scopes' }));
  expect(within(screen.getByRole('region', { name: 'quack' })).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'false');
});

test('recursive github/<repo>/* folders auto-expand solo chains, expand/collapse all depths, and show sibling repo cues', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:solo-gh', {
        title: 'Solo GitHub PR',
        labels: [{ path: 'github/quack/prs', source: 'rule' }],
        lastActivity: '2026-12-31T19:00:00.000Z',
      }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  const soloView = render(<App />);

  // Solo chain depth 0 -> depth 1 -> depth 2 auto-expands all three levels.
  const ghSolo = await screen.findByRole('region', { name: 'github' });
  expect(within(ghSolo).getByRole('button', { name: /^github\b/ })).toHaveAttribute('aria-expanded', 'true');
  const quackSolo = within(ghSolo).getByRole('region', { name: 'quack in github' });
  expect(within(quackSolo).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'true');
  const prsSolo = within(quackSolo).getByRole('region', { name: 'Pull requests in quack' });
  expect(within(prsSolo).getByRole('button', { name: /^Pull requests\b/ })).toHaveAttribute('aria-expanded', 'true');
  expect(within(prsSolo).getByRole('link', { name: /Solo GitHub PR/ })).toBeInTheDocument();

  // Collapse all scopes collapses every depth.
  await userEvent.click(screen.getByRole('button', { name: 'Sort: Activity' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Collapse all scopes' }));
  expect(within(ghSolo).getByRole('button', { name: /^github\b/ })).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(within(ghSolo).getByRole('button', { name: /^github\b/ }));
  expect(within(ghSolo).getByRole('button', { name: /^quack\b/ })).toHaveAttribute('aria-expanded', 'false');
  soloView.unmount();

  // Multi-repo github namespace with pinned routine, sibling cue, and Expand all scopes across all 3 depths.
  localStorage.clear();
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:cross', {
        title: 'Cross-repo rollout',
        state: 'running',
        labels: [
          { path: 'github/quack/prs', source: 'rule' },
          { path: 'github/home-server/prs', source: 'rule' },
        ],
        lastActivity: '2026-12-31T19:45:00.000Z',
      }),
      sess('test-audit:fagerbergj/quack', {
        title: 'Weekly test suite audit',
        labels: [{ path: 'github/quack/routines', source: 'rule' }],
        lastActivity: '2026-12-31T19:30:00.000Z',
      }),
      sess('github:fagerbergj/lintdec#5', {
        title: 'Review lintdec PR',
        pendingAsks: 1,
        labels: [{ path: 'github/lintdec/reviews', source: 'rule' }],
        lastActivity: '2026-12-31T19:20:00.000Z',
      }),
      sess('news:daily', {
        title: 'Morning news digest',
        labels: [{ path: 'news/routines', source: 'rule' }],
        lastActivity: '2026-12-31T19:10:00.000Z',
      }),
    ],
  };
  render(<App />);
  const gh = await screen.findByRole('region', { name: 'github' });
  expect(within(gh).getByRole('button', { name: /^github\b/ })).toHaveAttribute('aria-expanded', 'false');
  expect(within(gh).getByLabelText('Contains a session that needs you')).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Sort: Activity' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Expand all scopes' }));

  const quack = within(gh).getByRole('region', { name: 'quack in github' });
  expect(within(quack).getByRole('link', { name: /Weekly test suite audit/ })).toBeInTheDocument();
  const quackPrs = within(quack).getByRole('region', { name: 'Pull requests in quack' });
  expect(within(quackPrs).getByRole('link', { name: /Cross-repo rollout/ })).toBeInTheDocument();
  expect(within(quackPrs).getByText('+ home-server')).toBeInTheDocument();
  const lintdec = within(gh).getByRole('region', { name: 'lintdec in github' });
  expect(within(lintdec).getByRole('link', { name: /Review lintdec PR/ })).toBeInTheDocument();
});

test('selecting a duplicated multi-label session highlights all visible instances with aria-current="true"', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:cross', {
        title: 'Cross-repo rollout',
        state: 'running',
        labels: [{ path: 'quack/prs', source: 'rule' }, { path: 'home-server/prs', source: 'rule' }],
      }),
    ],
  };
  localStorage.setItem('quack.inbox.expanded.v1', JSON.stringify(['quack', 'quack/prs', 'home-server', 'home-server/prs']));
  location.hash = '#/s/ui%3Across';
  render(<App />);
  const links = await screen.findAllByRole('link', { name: /Cross-repo rollout/ });
  expect(links).toHaveLength(3);
  for (const link of links) expect(link).toHaveAttribute('aria-current', 'true');
});

test('switching View and filtering by label queries the catalog label: index and excludes legacy group fallbacks from Label options', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('ui:a', { title: 'Alpha', labels: [{ path: 'quack/prs', source: 'rule' }] }),
      sess('ui:legacy', { title: 'Legacy group row', group: 'Web UI' }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  await screen.findByRole('region', { name: 'quack' });

  const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('sessions?')).length;
  const before = listCalls();

  await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'View' }), 'recent');
  expect(await screen.findByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(listCalls()).toBe(before);

  const labelSelect = screen.getByRole('combobox', { name: 'Label' });
  const labelOptions = within(labelSelect).getAllByRole('option').map((o) => o.textContent);
  expect(labelOptions).toEqual(['All labels', 'quack', 'quack/prs']);
  expect(labelOptions).not.toContain('web-ui');

  await userEvent.selectOptions(labelSelect, 'quack/prs');
  expect(location.hash).toContain('label=quack%2Fprs');
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([u]) => new URL(String(u), 'http://x').searchParams.get('q')?.includes('label:quack\\/prs')),
  ).toBe(true));
});

test('row overflow actions and scope Archive finished support Undo toast and Cmd/Ctrl+Z', async () => {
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
  const scope = await screen.findByRole('region', { name: 'web-ui' });
  // Sole scope auto-expands so Alpha is immediately visible.
  expect(within(scope).getByRole('button', { name: /^web-ui\b/ })).toHaveAttribute('aria-expanded', 'true');

  await userEvent.click(screen.getByRole('button', { name: 'Actions for Alpha' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
  expect(await screen.findByText('Pinned Alpha')).toBeInTheDocument();
  expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ pinned: true }]);

  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ pinned: true }, { pinned: false }]);
  });

  await userEvent.click(screen.getByRole('button', { name: 'Group actions for web-ui' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Archive finished (2)' }));
  const status = await screen.findByRole('status');
  expect(status).toHaveTextContent('Archived 2 in web-ui');

  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    const unarchives = patchCalls();
    expect(unarchives).toContainEqual(['sessions/ui%3Aa', { state: 'stopped' }]);
    expect(unarchives).toContainEqual(['sessions/ui%3Ab', { state: 'stopped' }]);
  });
});

test('triage banner opens the in-place Inbox Triage modal with deterministic rules, AI toggle, and unions stale + fresh untagged rows with Undo', async () => {
  const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const freshIso = new Date(Date.now() - 10 * 60_000).toISOString();
  routes['GET /sessions'] = {
    sessions: [
      sess('home:main', { title: 'Home', pinned: true, lastActivity: oldIso }),
      sess('ui:stale0', { title: 'Stale 0', lastActivity: oldIso }),
      sess('ui:fresh1', { title: 'Fresh untagged', lastActivity: freshIso }),
    ],
  };
  routes['GET /apps/automations/triage'] = { aiTriage: false };
  routes['PUT /apps/automations/triage'] = { aiTriage: true };
  routes['PATCH /sessions/ui%3Astale0'] = { key: 'ui:stale0', state: 'archived' };
  routes['PATCH /sessions/ui%3Afresh1'] = { key: 'ui:fresh1', state: 'archived' };

  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);

  expect(await screen.findByText('2 sessions to organize')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(location.hash).toBe('#/sessions');

  const dlg = screen.getByRole('dialog', { name: 'Organize and triage' });
  expect(within(dlg).getByText('Deterministic rules')).toBeInTheDocument();
  expect(within(dlg).getByText('Always on')).toBeInTheDocument();

  const aiSwitch = within(dlg).getByRole('switch', { name: 'AI triage suggestions' });
  await waitFor(() => expect(aiSwitch).toBeEnabled());
  expect(aiSwitch).toHaveAttribute('aria-checked', 'false');
  await userEvent.click(aiSwitch);
  await waitFor(() => expect(aiSwitch).toHaveAttribute('aria-checked', 'true'));
  expect(fetchMock).toHaveBeenCalledWith('apps/automations/triage', expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ aiTriage: true }),
  }));

  // Both stale and fresh untagged rows appear in Organize now, matching the banner count.
  expect(within(dlg).queryByText('Home')).toBeNull();
  expect(within(dlg).getByLabelText(/Stale 0/)).toBeInTheDocument();
  expect(within(dlg).getByLabelText(/Fresh untagged/)).toBeInTheDocument();
  await userEvent.click(within(dlg).getByLabelText(/Stale 0/));
  await userEvent.click(within(dlg).getByRole('button', { name: 'Archive 1' }));

  const status = await screen.findByRole('status');
  expect(status).toHaveTextContent('Archived 1 thread');
  expect(patchCalls('sessions/ui%3Astale0')).toHaveLength(0);
  expect(patchCalls('sessions/ui%3Afresh1').map(([, b]) => b)).toEqual([{ state: 'archived' }]);

  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Afresh1').map(([, b]) => b)).toEqual([{ state: 'archived' }, { state: 'stopped' }]);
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
  const other = await screen.findByRole('region', { name: 'Other' });
  await userEvent.click(within(other).getByRole('button', { name: /^Other\b/ }));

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

test('session filters sync to URL, survive remount, and partial Archive finished offers Undo only for archived keys', async () => {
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
  await screen.findByRole('region', { name: 'web-ui' });

  await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'View' }), 'recent');
  expect(screen.getByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(location.hash).toBe('#/sessions?layout=recent');

  view.unmount();
  localStorage.clear();
  render(<App />);
  expect(await screen.findByRole('region', { name: 'Recent' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Filter, 1 set' })).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Remove View: Recent' }));
  expect(location.hash).toBe('#/sessions');
  await screen.findByRole('region', { name: 'web-ui' });
  await userEvent.click(screen.getByRole('button', { name: 'Group actions for web-ui' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Archive finished (2)' }));

  expect(await screen.findByText('Archived 1 in web-ui')).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('conflict');

  const status = screen.getByRole('status');
  await userEvent.click(within(status).getByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(patchCalls('sessions/ui%3Aa').map(([, b]) => b)).toEqual([{ state: 'archived' }, { state: 'stopped' }]);
  });
});

test('Sessions rows omit redundant "quack", "Chat", and capacity-queue "Waiting…" subtext', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('home:main', { agent: 'quack', pinned: true, lastRun: { outcome: 'succeeded', endedAt: '2026-12-31T19:50:00.000Z', failedSteps: [] } }),
      sess('impl:fagerbergj/games#61', { agent: 'quack', title: 'Quackstorm redesign', state: 'running' }),
      sess('ui:kc62', { agent: 'quack', title: 'Kings Corner polish', state: 'stopped', lastRun: { outcome: 'succeeded', endedAt: '2026-12-31T19:40:00.000Z', failedSteps: [] } }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const pinned = await screen.findByRole('region', { name: 'Pinned' });
  expect(within(pinned).getByRole('link', { name: /Home/ })).not.toHaveTextContent(/\bChat\b/);
  const running = screen.getByRole('region', { name: 'Running' });
  expect(within(running).getByRole('link', { name: /Quackstorm redesign/ })).not.toHaveTextContent(/\bquack\b/);
  const other = screen.getByRole('region', { name: 'Other' });
  await userEvent.click(within(other).getByRole('button', { name: /^Other\b/ }));
  expect(within(other).getByRole('link', { name: /Kings Corner polish/ })).not.toHaveTextContent(/\bquack\b/);
});

test('GitHub issue sessions render a linkable GitHub issue pill matching PR badges without duplicating plain Issue #n text', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('impl:fagerbergj/games#62', {
        title: 'Kings Corner polish',
        state: 'running',
        expectedDeliverables: [{ kind: 'github.issue', ref: 'fagerbergj/games#62', status: 'open' }],
      }),
      sess('impl:fagerbergj/games#60', {
        title: 'Closed issue',
        state: 'stopped',
        expectedDeliverables: [{ kind: 'github.issue', ref: 'fagerbergj/games#60', url: 'https://github.com/fagerbergj/games/issues/60', status: 'closed' }],
      }),
      sess('ui:ticket-only', {
        title: 'Ticket-only issue',
        state: 'stopped',
        ticket: { ref: 'github.issue:fagerbergj/quack#2900' },
      }),
      sess('ui:non-issue-url', {
        title: 'Mismatched URL issue',
        state: 'stopped',
        ticket: { ref: 'fagerbergj/quack#2901', url: 'https://github.com/fagerbergj/quack/pull/2901' },
      }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const running = await screen.findByRole('region', { name: 'Running' });
  const openBadge = within(running).getByRole('link', { name: 'Issue #62 on GitHub' });
  expect(openBadge).toHaveAttribute('href', 'https://github.com/fagerbergj/games/issues/62');
  expect(openBadge).toHaveTextContent(/^#62$/);
  expect(within(running).queryByText('Issue #62')).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Sort: Activity' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Expand all scopes' }));

  const closedBadge = screen.getByRole('link', { name: 'Issue #60, closed, on GitHub' });
  expect(closedBadge).toHaveAttribute('href', 'https://github.com/fagerbergj/games/issues/60');
  expect(closedBadge).toHaveTextContent(/^#60$/);

  const canonicalTicket = screen.getByRole('link', { name: 'Issue #2900 on GitHub' });
  expect(canonicalTicket).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/issues/2900');

  const safeFallback = screen.getByRole('link', { name: 'Issue #2901 on GitHub' });
  expect(safeFallback).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/issues/2901');
});

test('Sessions rows drop the tile pause SVG and omit spend and deliverable-count clutter from the bottom-right corner', async () => {
  routes['GET /sessions'] = {
    sessions: [
      sess('impl:fagerbergj/games#72', {
        title: 'Kings Corner polish',
        state: 'running',
        waiting: { since: 1, ahead: 1, provider: 'local' },
        cost: { currencyCode: 'USD', amountMicros: '30000' },
        expectedDeliverables: [
          { kind: 'github.issue', ref: 'fagerbergj/games#72', status: 'open' },
          { kind: 'github.pr', status: 'open' },
        ],
      }),
    ],
  };
  stubViewport(false);
  location.hash = '#/sessions';
  render(<App />);
  const running = await screen.findByRole('region', { name: 'Running' });
  const waitBadge = within(running).getByTitle('Waiting for local capacity (1 ahead)');
  expect(waitBadge.querySelector('svg')).toBeNull();
  expect(within(running).getByRole('link', { name: 'Issue #72 on GitHub' })).toBeInTheDocument();
  expect(within(running).queryByText('$0.03')).toBeNull();
  expect(within(running).queryByText('0/2 delivered')).toBeNull();
});
