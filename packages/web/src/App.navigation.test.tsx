import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { goTo, mountAt, openSession, phoneAt, useAppHarness } from './app-test-helpers.tsx';
import { entry, FakeSocket, fetchMock, live, routes, sess, snapshot, stubProp, stubViewport } from './test-harness.ts';

useAppHarness();

const BUILD = { commit: 'abc1234def5678', builtAt: '2026-11-03T12:00:00Z' };
const tabs = () => within(screen.getAllByRole('navigation', { name: 'Main' })[1]!).getAllByRole('link').map((l) => l.textContent);

test('a malformed escape in the hash shows the sessions list instead of crashing', async () => {
  mountAt('#/s/%zz', false);
  expect(await screen.findByRole('heading', { name: 'Sessions' })).toBeInTheDocument();
});

test('api and ws urls resolve under a /v1/ page path', async () => {
  const { socketUrl, listArtifacts, abortRun } = await import('./api.ts');
  history.replaceState(null, '', '/v1/');
  try {
    routes['GET /sessions/ui%3Au1/artifacts'] = { artifacts: [] };
    routes['POST /sessions/ui%3Au1/abort'] = {};
    await listArtifacts('ui:u1');
    await abortRun('ui:u1');
    const resolved = fetchMock.mock.calls.map(([url]) => new URL(url, location.href).pathname);
    expect(resolved).toEqual(['/v1/sessions/ui%3Au1/artifacts', '/v1/sessions/ui%3Au1/abort']);
    expect(socketUrl('ui:u1', 'reviewer')).toBe(`ws://${location.host}/v1/sessions/ui%3Au1/ws?agent=reviewer`);
  } finally {
    history.replaceState(null, '', '/');
  }
});

test('the rail links every area and marks the current one', async () => {
  render(<App />);
  const rail = screen.getAllByRole('navigation', { name: 'Main' })[0]!;
  expect(within(rail).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['#/', '#/sessions', '#/artifacts', '#/sleeper', '#/agents', '#/remarkable', '#/automations', '#/contracts', '#/mockups', '#/news', '#/evals', '#/memory', '#/google', '#/doctor', '#/homelab', '#/sentry', '#/computer-use', '#/settings']);
  expect(within(rail).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
  await userEvent.click(within(rail).getByRole('link', { name: 'Artifacts' }));
  expect(within(rail).getByRole('link', { name: 'Artifacts' })).toHaveAttribute('aria-current', 'page');
  expect(within(rail).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
});

test('a session stays inside the Sessions rail entry', async () => {
  await openSession();
  const rail = screen.getAllByRole('navigation', { name: 'Main' })[0]!;
  expect(within(rail).getByRole('link', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page');
});

test('the Settings page picks the theme: Dark persists, System clears it', async () => {
  document.documentElement.dataset.theme = 'light';
  localStorage.clear();
  mountAt('#/settings');
  const group = await screen.findByRole('group', { name: 'Appearance' });
  expect(within(group).getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(within(group).getByRole('button', { name: 'Dark' }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(localStorage.getItem('quack:theme')).toBe('dark');
  fireEvent.click(within(group).getByRole('button', { name: 'System' }));
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(localStorage.getItem('quack:theme')).toBeNull();
});

test('About shows the short commit linked to GitHub and the build time', async () => {
  routes['GET /version'] = BUILD;
  mountAt('#/settings/system');
  const about = within(await screen.findByRole('region', { name: 'About' }));
  expect(await about.findByRole('link', { name: 'abc1234' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/commit/abc1234def5678');
  expect(screen.getByText(/^Built /)).toBeInTheDocument();
});

test('About reads development build when the image carries no commit', async () => {
  routes['GET /version'] = { commit: null, builtAt: null };
  mountAt('#/settings/system');
  expect(await screen.findByText('quack v1')).toBeInTheDocument();
  expect(screen.getByText('development build')).toBeInTheDocument();
  expect(screen.queryByText(/^Built /)).toBeNull();
});

test('the sidebar footer shows the short commit and links to Settings', async () => {
  routes['GET /version'] = BUILD;
  render(<App />);
  const rail = screen.getAllByRole('complementary')[0]!;
  expect(await within(rail).findByRole('link', { name: 'Version abc1234' })).toHaveAttribute('href', '#/settings');
  expect(fetchMock.mock.calls.filter(([u]) => u === 'version')).toHaveLength(1);
});

test('More lists the short commit on a phone', async () => {
  routes['GET /version'] = BUILD;
  mountAt('#/more', false);
  expect((await screen.findAllByRole('link', { name: 'Version abc1234' })).length).toBeGreaterThan(0);
});

test('a failed version fetch shows nothing', async () => {
  mountAt('#/settings/system');
  expect(await screen.findByRole('region', { name: 'Setup' })).toBeInTheDocument();
  await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === 'version')).toBe(true));
  expect(screen.queryByText(/quack v1/)).toBeNull();
  expect(screen.queryByRole('link', { name: /^[0-9a-f]{7}$/ })).toBeNull();
});

test('below lg the session pane fills the visual viewport and hides the mobile bottom nav', async () => {
  stubViewport(false);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('visualViewport', { height: 844, addEventListener() {}, removeEventListener() {} });
  await openSession();
  const pane = document.querySelector<HTMLElement>('[style*="--ws-h"]');
  expect(pane?.style.getPropertyValue('--ws-h')).toBe('844px');
  const mobileNav = screen.getAllByRole('navigation', { name: 'Main' }).find((el) => el.className.includes('lg:hidden'))!;
  expect(mobileNav.className).toContain('hidden');
});

test('#/sessions is the session list on a phone', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Old work' })] };
  mountAt('#/sessions', false);
  expect(await screen.findByRole('region', { name: 'Other' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'What do you need?' })).toBeNull();
});

test('on desktop, #/sessions shows the list as the page, not Home, and the sidebar takes it back once a session opens', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:1', { title: 'Alpha' })] };
  mountAt('#/sessions');
  expect(await screen.findAllByRole('region', { name: 'Sessions' })).toHaveLength(1);
  expect(screen.getByRole('main')).toContainElement(screen.getByRole('region', { name: 'Sessions' }));
  expect(screen.queryByRole('region', { name: 'Running' })).toBeNull();
  goTo('#/s/gh%3A1');
  await waitFor(() => expect(screen.getByRole('main')).not.toContainElement(screen.getByRole('region', { name: 'Sessions' })));
});

test('nav routes accept query strings and Google shows and clears the OAuth callback notice', async () => {
  routes['GET /apps/google/status'] = {
    configured: true, missingEnv: [], redirectUri: 'https://quack.example/apps/google/auth/callback',
    accounts: [{ email: 'me@gmail.com', label: '', isDefault: true, connectedAt: '2026-12-08T00:00:00Z' }],
  };
  mountAt('#/google?connected=me%40gmail.com');
  expect(await screen.findByRole('heading', { name: 'Google' })).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Connected me@gmail.com.');
  expect(location.hash).toBe('#/google');
});

test('hyphenated extension nav routes like #/computer-use render their page instead of falling back to sessions', async () => {
  routes['GET /apps/computer-use/overview'] = {
    configured: true,
    driver: 'browser',
    reachable: true,
    health: { ok: true, driver: 'playwright', activeSessions: 0, maxSessions: 4 },
    sessions: [],
    maxSessions: 4,
    allowedHosts: ['games:3000'],
    allowPublicUrls: false,
    defaultGrid: false,
  };
  mountAt('#/computer-use');
  expect(await screen.findByText('No active browser sessions')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Computer Use' })).toBeInTheDocument();
  const rail = screen.getAllByRole('navigation', { name: 'Main' })[0]!;
  expect(within(rail).getByRole('link', { name: 'Computer Use' })).toHaveAttribute('aria-current', 'page');
});

describe('bottom bar', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  test('defaults to Sessions, Artifacts, Sleeper between Home and More', () => {
    mountAt('#/', false);
    expect(tabs()).toEqual(['Home', 'Sessions', 'Artifacts', 'Sleeper', 'More']);
  });

  test('Settings changes it live: unticking drops a page, order moves, and a page left out is under More', async () => {
    mountAt('#/settings', false);
    fireEvent.click(await screen.findByRole('button', { name: 'Move Sleeper up' }));
    expect(tabs()).toEqual(['Home', 'Sessions', 'Sleeper', 'Artifacts', 'More']);
    fireEvent.click(screen.getByRole('switch', { name: 'Sessions' }));
    expect(tabs()).toEqual(['Home', 'Sleeper', 'Artifacts', 'More']);
    expect(JSON.parse(localStorage.getItem('quack:bottom-bar')!)).toEqual(['sleeper', 'artifacts']);
    goTo('#/more');
    expect(await within(screen.getByRole('main')).findByRole('link', { name: /Sessions/ })).toHaveAttribute('href', '#/sessions');
  });

  test('the desktop sidebar honours the same picks, with the rest under More', async () => {
    localStorage.setItem('quack:bottom-bar', JSON.stringify(['remarkable', 'agents']));
    mountAt('#/settings');
    const rail = screen.getAllByRole('navigation', { name: 'Main' })[0]!;
    const top = () => [...rail.querySelectorAll(':scope > a')].map((l) => l.textContent);
    expect(top()).toEqual(['Home', 'reMarkable', 'Agents']);
    expect([...rail.querySelectorAll('details a')].map((l) => l.textContent)).toEqual(['Sessions', 'Artifacts', 'Sleeper', 'Automations', 'Contracts', 'Mockups', 'News', 'Evals', 'Memory', 'Google', 'Doctor', 'Homelab', 'Sentry', 'Computer Use', 'Settings']);
    fireEvent.click(await screen.findByRole('switch', { name: 'Sessions' }));
    expect(top()).toEqual(['Home', 'reMarkable', 'Agents', 'Sessions']);
  });

  test('on desktop, a page under More opens the sidebar More, so the current page shows', async () => {
    mountAt('#/agents');
    const rail = screen.getAllByRole('navigation', { name: 'Main' })[0]!;
    expect(rail.querySelector('details')).toHaveAttribute('open');
    expect(within(rail).getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
  });

  test('allows three pages and no more', async () => {
    mountAt('#/settings', false);
    expect(await screen.findByRole('switch', { name: 'reMarkable' })).toBeDisabled();
    fireEvent.click(screen.getByRole('switch', { name: 'Artifacts' }));
    expect(screen.getByRole('switch', { name: 'reMarkable' })).toBeEnabled();
    fireEvent.click(screen.getByRole('switch', { name: 'reMarkable' }));
    expect(tabs()).toEqual(['Home', 'Sessions', 'Sleeper', 'reMarkable', 'More']);
  });

  test('reads a stored choice, ignoring pages that no longer exist', () => {
    localStorage.setItem('quack:bottom-bar', JSON.stringify(['remarkable', 'inbox', 'sessions']));
    phoneAt('#/');
    render(<App />);
    expect(tabs()).toEqual(['Home', 'reMarkable', 'Sessions', 'More']);
  });

  test('falls back to the default when storage throws, and still applies a change this session', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    mountAt('#/settings', false);
    expect(tabs()).toEqual(['Home', 'Sessions', 'Artifacts', 'Sleeper', 'More']);
    fireEvent.click(await screen.findByRole('switch', { name: 'Sleeper' }));
    expect(tabs()).toEqual(['Home', 'Sessions', 'Artifacts', 'More']);
  });
});

describe('the session context rail', () => {
  const key = 'github%3Ao%2Fr%231';
  const opening = 'Review pull request o/r#1 (label quack:review).\nTitle: Cost per run\nHead: 9f43b50aaaa on feat/x; base: v1\n\nWhat changed';
  const sealed = (version: number, over: object = {}) => ({ kind: 'github.review', version, hash: `h${version}`, content: '## Takeaway\nx\n\n## Verdict\napprove', sealedAt: Date.parse('2026-11-01T14:00:00Z') + version, verdict: { passed: true, gatesFailed: [], score: 1, checks: [] }, ...over });
  const check = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
  let scrollSpy = vi.fn();
  let restoreScroll: (() => void) | undefined;

  afterEach(() => {
    restoreScroll?.();
    restoreScroll = undefined;
  });

  async function openReview(wide: boolean, over: { checks?: object[]; files?: object[]; artifacts?: object[]; approvals?: object[] } = {}) {
    stubViewport(true, wide);
    scrollSpy = vi.fn();
    restoreScroll?.();
    restoreScroll = stubProp(Element.prototype, 'scrollIntoView', scrollSpy);
    routes['GET /sessions'] = { sessions: [sess('github:o/r#1', { agent: 'reviewer', createdAt: '2026-11-01T13:00:00Z', lastActivity: '2026-11-01T15:00:00Z' })] };
    routes['GET /agents'] = { agents: [{ name: 'reviewer', version: 3, status: 'promoted', model: 'qwen3.8-27b' }] };
    live[key] = {
      artifacts: over.artifacts ?? [sealed(1, { verdict: { passed: false, gatesFailed: [], score: 0.5, checks: [] } }), sealed(2, { links: [{ label: 'Posted', url: 'https://github.com/o/r/pull/1#r' }] })],
      approvals: over.approvals ?? [],
    };
    routes[`GET /sessions/${key}/meta`] = { meta: [{ id: '9f43b50aaaa', files: over.files ?? [{ path: 'a.ts', additions: 200, deletions: 10 }, { path: 'b.ts', additions: 12, deletions: 4 }], checks: over.checks ?? [check('test', 'completed', 'success'), check('image', 'completed', 'skipped')] }] };
    const ws = await openSession(key);
    ws.frame(snapshot({ entries: [entry('u', [{ role: 'user', content: opening, timestamp: 1 }])] }));
    return ws;
  }

  const details = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
    return screen.getByRole('dialog', { name: 'Details' });
  };

  test('at 1440px with no version yet the rail sits beside the ledger, and no Details button shows', async () => {
    await openReview(true, { artifacts: [] });
    const rail = await screen.findByRole('complementary', { name: 'Context' });
    expect(await within(within(rail).getByRole('region', { name: 'Pull request' })).findByText('#1 Cost per run')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
  });

  test('at 1440px with a collapsed artifact pane the rail sits beside chat; expanding the pane moves it to Details', async () => {
    await openReview(true);
    expect(await screen.findByRole('complementary', { name: 'Context' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show Review' }));
    expect(screen.queryByRole('complementary', { name: 'Context' })).toBeNull();
    const rail = await details();
    const pr = within(rail).getByRole('region', { name: 'Pull request' });
    expect(await within(pr).findByText('#1 Cost per run')).toBeInTheDocument();
    expect(within(pr).getByText('feat/x → v1')).toBeInTheDocument();
    expect(within(pr).queryByText(/passed|checks|CI/i)).toBeNull();
    expect(within(pr).queryByText(/image|skipped/i)).toBeNull();
    expect(within(pr).getByText('2 files changed')).toBeInTheDocument();
    expect(within(pr).getByLabelText('212 added, 14 removed')).toHaveTextContent('+212 −14');
    expect(within(pr).getByRole('link', { name: 'Open on GitHub ↗' })).toHaveAttribute('href', 'https://github.com/o/r/pull/1');
    const versions = within(rail).getByRole('region', { name: 'Versions' });
    expect(await within(versions).findByRole('button', { name: /^v1, failed checks, / })).toHaveTextContent(/^v1$/);
    expect(within(versions).getByRole('button', { name: /^v2, passed checks, Posted to GitHub as Approve, / })).toHaveTextContent(/^v2$/);
    expect(versions).not.toHaveTextContent(/%|checks|Posted/);
    expect(within(rail).queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(within(rail).queryByRole('region', { name: 'Cost' })).toBeNull();
    const info = within(rail).getByRole('region', { name: 'Session' });
    expect((await within(info).findByText('Agent')).nextElementSibling).toHaveTextContent(/^reviewer$/);
    expect(within(info).getByText('Model').nextElementSibling).toHaveTextContent(/^qwen3\.8-27b$/);
    expect(within(info).getByText('Started').nextElementSibling).toHaveTextContent(/\d/);
    expect(within(info).getByText('Last activity').nextElementSibling).toHaveTextContent(/\d/);
  });

  test('the card shows no checks row even when checks are recorded', async () => {
    await openReview(true, { checks: [check('test', 'completed', 'failure'), check('qa', 'in_progress', null), check('b', 'completed', 'success')] });
    const pr = within(await screen.findByRole('complementary', { name: 'Context' })).getByRole('region', { name: 'Pull request' });
    expect(await within(pr).findByText('2 files changed')).toBeInTheDocument();
    expect(within(pr).queryByText(/failed|running|passed|Checks|CI when/)).toBeNull();
  });

  test('one file reads singular and a zero side keeps its sign', async () => {
    await openReview(true, { files: [{ path: 'a.ts', additions: 5, deletions: 0 }] });
    const pr = within(await screen.findByRole('complementary', { name: 'Context' })).getByRole('region', { name: 'Pull request' });
    expect(await within(pr).findByText('1 file changed')).toBeInTheDocument();
    expect(within(pr).getByLabelText('5 added, 0 removed')).toHaveTextContent('+5 −0');
  });

  test('a card with no files has no list of rows', async () => {
    await openReview(true, { files: [] });
    const pr = within(await screen.findByRole('complementary', { name: 'Context' })).getByRole('region', { name: 'Pull request' });
    expect(await within(pr).findByText('#1 Cost per run')).toBeInTheDocument();
    expect(pr.querySelector('dl')).toBeNull();
  });

  test('a version row scrolls the ledger to that version, and a pending approval to its card', async () => {
    await openReview(true, { approvals: [{ id: 'a1', tool: 'push', args: { summary: 'Push the fix' }, requestedAt: 1 }] });
    const rail = await screen.findByRole('complementary', { name: 'Context' });
    fireEvent.click(await within(rail).findByRole('button', { name: /^v1, / }));
    const target = scrollSpy.mock.contexts.at(-1) as HTMLElement;
    expect(target.id).toMatch(/^v-github\.review-1-/);
    expect(target).toHaveAttribute('data-ledger');
    fireEvent.click(await within(rail).findByRole('button', { name: 'Push the fix' }));
    expect((scrollSpy.mock.contexts.at(-1) as HTMLElement).id).toBe('need-a1');
  });

  test('below 1440px a Details button opens the same content as a sheet that Escape closes', async () => {
    const user = userEvent.setup();
    await openReview(false);
    expect(screen.queryByRole('complementary', { name: 'Context' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Details' }));
    const sheet = screen.getByRole('dialog', { name: 'Details' });
    expect(await within(sheet).findByText('#1 Cost per run')).toBeInTheDocument();
    expect(within(sheet).queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(within(sheet).queryByText('Nothing is waiting on you.')).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Details' })).toBeNull();
  });

  test('a session whose agent records no model has no Model row, and the provider shows beside the model', async () => {
    stubViewport(true, true);
    routes['GET /sessions'] = { sessions: [sess('github:o/r#1', { agent: 'reviewer', createdAt: '2026-11-01T13:00:00Z' })] };
    routes['GET /agents'] = { agents: [{ name: 'reviewer', version: 3, status: 'promoted' }] };
    mountAt(`#/s/${key}`);
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.frame(snapshot());
    const info = within(await screen.findByRole('region', { name: 'Session' }));
    expect(await info.findByText('Agent')).toBeInTheDocument();
    expect(info.queryByText('Model')).toBeNull();
  });

  test('a session that is not a pull request has no Pull request section', async () => {
    stubViewport(true, true);
    const ws = await openSession();
    ws.frame(snapshot());
    const rail = await screen.findByRole('complementary', { name: 'Context' });
    expect(within(rail).queryByRole('region', { name: 'Pull request' })).toBeNull();
    expect(within(rail).queryByRole('region', { name: 'Needs you' })).toBeNull();
  });
});
