import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { accept, ACTIVE, bodyOf, fill, goTo, iso, listed, mountAt, openSession, PULLS, queries, ran, sent, startFromHome, typeQuickly, useAppHarness, WATCH } from './app-test-helpers.tsx';
import { navigation } from './auth.ts';
import { FakeSocket, Fail, fetchMock, live, routes, sess, snapshot, streamsOf } from './test-harness.ts';

useAppHarness();
beforeEach(() => localStorage.clear());

const expandScope = async (name: string) => {
  const region = await screen.findByRole('region', { name });
  const btn = within(region).getByRole('button', { name: new RegExp(`^${name}\\b`) });
  if (btn.getAttribute('aria-expanded') === 'false') fireEvent.click(btn);
  return region;
};
const expandAll = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Sort:/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Expand all scopes' }));
};

const withRow = (over: object = {}) => {
  routes['GET /sessions'] = { sessions: [sess('ui:u1', { title: 'Plan the trip', ...over })] };
  routes['PATCH /sessions/ui%3Au1'] = { key: 'ui:u1' };
  routes['DELETE /sessions/ui%3Au1'] = { key: 'ui:u1' };
};
const menu = async (label: string) => {
  fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
};

test('the list asks for last-activity order, keeps Running stably ordered by creation time, and labels rows by activity', async () => {
  const row = (key: string, title: string, over: object) => sess(key, { title, ...over });
  routes['GET /sessions'] = { sessions: [
    row('gh:old', 'Older', { state: 'running', createdAt: '2026-11-01T01:00:00.000Z', lastActivity: '2026-11-01T09:00:00.000Z' }),
    row('gh:a', 'Alpha', { state: 'running', createdAt: '2026-11-01T03:00:00.000Z', lastActivity: '2026-11-01T05:00:00.000Z' }),
    row('gh:new', 'Newer', { createdAt: '2026-11-01T02:00:00.000Z', lastActivity: '2026-11-01T04:00:00.000Z' }),
    row('gh:z', 'Zed', { createdAt: '2026-11-01T00:00:00.000Z', lastActivity: '2026-11-01T03:00:00.000Z' }),
  ] };
  mountAt('#/sessions', false);
  const running = await screen.findByRole('region', { name: 'Running' });
  expect(within(running).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['#/s/gh%3Aa', '#/s/gh%3Aold']);
  const untagged = await expandScope('Other');
  expect(within(untagged).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['#/s/gh%3Aold', '#/s/gh%3Aa', '#/s/gh%3Anew', '#/s/gh%3Az']);
  const time = within(running).getByRole('link', { name: /Older/ }).querySelector('time');
  expect(time).toHaveAttribute('datetime', '2026-11-01T09:00:00.000Z');
  expect(time).toHaveAttribute('title', 'Last activity');
  expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain(listed('sessions').slice('GET /'.length));
});

test('a change on the stream moves a session that worked to the top of its section; nothing is polled', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const a = sess('gh:a', { title: 'Alpha', lastActivity: '2026-11-01T02:00:00.000Z' }), b = sess('gh:b', { title: 'Beta', lastActivity: '2026-11-01T01:00:00.000Z' });
    routes['GET /sessions'] = { sessions: [a, b] };
    mountAt('#/sessions', false);
    const hrefs = () => within(screen.getByRole('region', { name: 'Other' })).getAllByRole('link').map((l) => l.getAttribute('href'));
    const lists = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('sessions?')).length;
    await expandScope('Other');
    expect(hrefs()).toEqual(['#/s/gh%3Aa', '#/s/gh%3Ab']);
    routes['GET /sessions'] = { sessions: [{ ...b, lastActivity: '2026-11-01T03:00:00.000Z' }, a] };
    const read = lists();
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(lists(), 'no read without a change').toBe(read);
    streamsOf(WATCH)[0]!.emit('changed', { keys: ['gh:b'] });
    await waitFor(() => expect(hrefs()).toEqual(['#/s/gh%3Ab', '#/s/gh%3Aa']));
  } finally {
    vi.useRealTimers();
  }
});

test('the list is read again on every (re)open of the change stream, and a stream the server refused reopens after 30 s', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    routes['GET /sessions'] = { sessions: [sess('gh:a', { title: 'Alpha' })] };
    mountAt('#/sessions', false);
    await expandScope('Other');
    await screen.findByRole('link', { name: /Alpha/ });
    routes['GET /sessions'] = { sessions: [sess('gh:a', { title: 'Alpha' }), sess('gh:b', { title: 'Beta' })] };
    streamsOf(WATCH)[0]!.open();
    expect(await screen.findByRole('link', { name: /Beta/ })).toBeInTheDocument();
    routes['GET /sessions'] = { sessions: [sess('gh:c', { title: 'Gamma' })] };
    const reload = vi.mocked(navigation.reload);
    streamsOf(WATCH)[0]!.fail();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(streamsOf(WATCH)).toHaveLength(2);
    expect(fetchMock, 'the drop probes the sign-in, which answers').toHaveBeenCalledWith('version', { cache: 'no-store', redirect: 'manual' });
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: /Gamma/ }), 'read once the new stream opens, not before').toBeNull();
    streamsOf(WATCH)[1]!.open();
    expect(await screen.findByRole('link', { name: /Gamma/ })).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test('a dropped change stream whose probe is redirected to another origin sends the page to sign in', async () => {
  const reload = vi.mocked(navigation.reload);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url !== 'version') return fetchMock(url, init);
    if (init?.redirect === 'manual') return { type: 'opaqueredirect', ok: false, status: 0 } as Response;
    throw new TypeError('Failed to fetch');
  });
  mountAt('#/sessions', false);
  streamsOf(WATCH)[0]!.fail();
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
});

test('sessions past the first page are listed: the pages are followed to the end', async () => {
  routes[listed('sessions')] = { sessions: [sess('gh:1', { title: 'First page' })], nextPageToken: 'p2' };
  routes[listed('sessions', undefined, 'p2')] = { sessions: [sess('gh:2', { title: 'Second page' })] };
  mountAt('#/sessions', false);
  await expandScope('Other');
  expect(await screen.findByRole('link', { name: /First page/ })).toBeInTheDocument();
  expect(await screen.findByRole('link', { name: /Second page/ })).toBeInTheDocument();
  expect(fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('sessions?')).map((u) => new URLSearchParams(u.split('?')[1]).get('orderBy'))).toEqual(['lastActivity', 'lastActivity']);
});

test('groups sessions from the row alone: a running session with a pending ask lands in Needs you', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:1', { state: 'running', title: 'Fix the flake', pendingAsks: 1, oldestAskAt: iso(1) }), sess('gh:2', { state: 'running' }), sess('gh:3', { title: 'Old work' })] };
  mountAt('#/sessions', false);
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(within(needs).getByRole('link', { name: /Fix the flake/ })).toHaveAttribute('href', '#/s/gh%3A1');
  expect(within(needs).getByText('Waiting on you')).toBeInTheDocument();
  expect(fetchMock.mock.calls.map(([u]) => String(u).split('?')[0])).not.toContain('asks');
  expect(within(screen.getByRole('region', { name: 'Running' })).getByRole('link', { name: /gh:2/ })).toBeInTheDocument();
  const untagged = await expandScope('Other');
  expect(within(untagged).getByRole('link', { name: /Old work/ })).toHaveTextContent('reviewer');
});

test('a GitHub key shows as #n with its title, and the full key stays as the tooltip', async () => {
  routes['GET /sessions'] = { sessions: [sess('github:fagerbergj/quack#1885', { title: 'Review the shell' })] };
  render(<App />);
  await expandAll();
  const link = await screen.findByRole('link', { name: /#1885 Review the shell/ });
  expect(link).toHaveAttribute('title', 'Review the shell\ngithub:fagerbergj/quack#1885');
});

test('review rows carry one PR badge each from the mirror, neutral when the service is not connected', async () => {
  const pr = (n: number, over: object) => ({ number: n, state: 'open', merged: false, merged_at: null, closed_at: null, html_url: `https://github.com/A/One/pull/${n}`, title: 't', ...over });
  routes['GET /sessions'] = { sessions: [sess('github:a/one#1', { title: 'fix: first' }), sess('github:a/one#2', { title: 'fix: second' }), sess('github:a/one#3', { title: 'fix: third' }), sess('gh:9', { title: 'Plain' })] };
  routes['GET /apps/github/repos/a/one/pulls/1'] = pr(1, {});
  routes['GET /apps/github/repos/a/one/pulls/2'] = pr(2, { state: 'closed', merged: true, merged_at: '2026-11-02T00:00:00Z', closed_at: '2026-11-02T00:00:00Z' });
  routes['GET /apps/github/repos/a/one/pulls/4'] = pr(4, { state: 'closed', closed_at: '2026-11-01T00:00:00Z' });
  const v = render(<App />);
  await screen.findByRole('region', { name: 'github' });
  await expandAll();
  expect(await screen.findByRole('link', { name: 'Pull request #1 on GitHub' })).toHaveAttribute('href', 'https://github.com/a/one/pull/1');
  await waitFor(() => expect(streamsOf(PULLS)).toHaveLength(1));
  streamsOf(PULLS)[0]!.open();
  expect(await screen.findByRole('link', { name: 'Pull request #2, merged, on GitHub' })).toHaveTextContent(/^#2$/);
  expect(screen.getByRole('link', { name: 'Pull request #1, open, on GitHub' })).toHaveAttribute('href', 'https://github.com/A/One/pull/1');
  expect(screen.getByRole('link', { name: 'Pull request #3 on GitHub' })).toHaveAttribute('href', 'https://github.com/a/one/pull/3');
  expect(screen.getAllByRole('link', { name: /on GitHub$/ })).toHaveLength(3);
  expect(within(screen.getByRole('link', { name: /#1 First/ })).getByText('#1')).toHaveClass('sr-only');
  v.unmount();
  expect(streamsOf(PULLS)[0]!.readyState, 'the stream closes with the last badge').toBe(2);
  routes['GET /sessions'] = { sessions: [sess('github:a/one#4', { title: 'fix: fourth' })] };
  render(<App />);
  await waitFor(() => expect(streamsOf(PULLS)).toHaveLength(2));
  streamsOf(PULLS)[1]!.open();
  expect(await screen.findByRole('link', { name: 'Pull request #4, closed, on GitHub' })).toBeInTheDocument();
});

test('review rows show their repo only when the list holds reviews from two repos', async () => {
  routes['GET /sessions'] = { sessions: [sess('github:a/one#1', { title: 'fix: first' }), sess('github:a/one#2', { title: 'fix: second' })] };
  const v = render(<App />);
  await screen.findByRole('region', { name: 'github' });
  await expandAll();
  expect(await screen.findByRole('link', { name: /#1 First/ })).not.toHaveTextContent('a/one');
  v.unmount();
  routes['GET /sessions'] = { sessions: [sess('github:a/one#1', { title: 'fix: first' }), sess('github:b/two#2', { title: 'fix: second' })] };
  render(<App />);
  await screen.findByRole('region', { name: 'github' });
  await expandAll();
  expect(await screen.findByRole('link', { name: /two #2 Second/ })).toBeInTheDocument();
});

test('each kind of session shows its own title and how its last run ended', async () => {
  routes['GET /sessions'] = { sessions: [
    sess('github:o/r#7', { title: 'Fix the cache', state: 'running', ...ran() }),
    sess('github:o/r#8', { title: 'Add retries', ...ran() }),
    sess('github:o/r#9', { title: 'Drop the flag' }),
    sess('ui:r1', { agent: 'researcher', title: 'What changed in v4?', ...ran() }),
    ...['lineup', 'waivers', 'history', 'trends', 'trade-finder', 'digest', 'retro'].map((job) => sess(`sleeper:123:8:${job}`, { agent: 'sleeper-x', ...ran() })),
    sess('remarkable:doc1', { agent: 'remarkable-ingest', title: 'Campaign Notes', ...ran('aborted') }),
    sess('ui:x', { agent: 'coder' }),
    sess('github:o/r#10', { state: 'idle', title: 'Review pull request o/r#10 (label quack:review). Title: feat(v1): Sleeper waivers job', ...ran() }),
  ] };
  mountAt('#/sessions', false);
  await screen.findByRole('region', { name: 'github' });
  await expandAll();
  const row = async (name: RegExp) => within((await screen.findAllByRole('link', { name }))[0]!);
  expect((await row(/#7 Fix the cache/)).getByText('Reviewing')).toBeInTheDocument();
  expect((await row(/#8 Add retries/)).getByText('Reviewed')).toBeInTheDocument();
  expect((await row(/#9 Drop the flag/)).getByText('Not reviewed yet')).toBeInTheDocument();
  expect((await row(/What changed/)).getByText('Report ready')).toBeInTheDocument();
  for (const job of ['lineup', 'waivers', 'scout', 'trade finder', 'recap', 'retro']) {
    expect((await row(new RegExp(`^Week 8 ${job}`))).getByText(`Week 8 ${job} ready`)).toBeInTheDocument();
  }
  expect((await row(/^League history/)).getByText('League history ready')).toBeInTheDocument();
  expect((await row(/Campaign Notes/)).getByText('Stopped')).toBeInTheDocument();
  const idle = await row(/#10 Sleeper waivers job/);
  expect(idle.getByText('Reviewed')).toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'r in github' })).getByRole('link', { name: /#10 Sleeper/ })).toBeInTheDocument();
  expect((await row(/ui:x/)).getByText('coder')).toBeInTheDocument();
});

test('search and the filters narrow the list on the server, by q', async () => {
  const flake = sess('github:1', { title: 'Fix the flake' });
  const sandboxes = sess('ui:2', { agent: 'researcher', title: 'Compare sandboxes' });
  routes['GET /sessions'] = { sessions: [flake, sandboxes] };
  routes[listed('sessions', `${ACTIVE} AND sandbox*`)] = { sessions: [sandboxes] };
  routes[listed('sessions', `${ACTIVE} AND key:github\\:*`)] = { sessions: [flake] };
  render(<App />);
  await expandScope('Other');
  await screen.findByRole('link', { name: /Fix the flake/ });
  typeQuickly(screen.getByRole('searchbox', { name: 'Search sessions' }), 'sandbox');
  await waitFor(() => expect(screen.queryByRole('link', { name: /Fix the flake/ })).toBeNull());
  expect(screen.getByRole('link', { name: /Compare sandboxes/ })).toBeInTheDocument();
  fill(screen.getByRole('searchbox', { name: 'Search sessions' }), '');
  fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Started by' }), 'GitHub');
  await waitFor(() => expect(screen.queryByRole('link', { name: /Compare sandboxes/ })).toBeNull());
  expect(screen.getByRole('link', { name: /Fix the flake/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Remove Started by: GitHub' })).toBeInTheDocument();
});

test('quick typing sends one search request, after the pause, and clearing shows the workspace rows with none', async () => {
  render(<App />);
  await waitFor(() => expect(queries('sessions')).toContain(null));
  const box = screen.getByRole('searchbox', { name: 'Search sessions' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (const v of ['f', 'fl', 'fla', 'flak', 'flake']) fill(box, v);
    act(() => void vi.advanceTimersByTime(249));
    expect(queries('sessions').filter((q) => q?.includes('*'))).toEqual([]);
    act(() => void vi.advanceTimersByTime(1));
    expect(queries('sessions').filter((q) => q?.includes('*'))).toEqual([`${ACTIVE} AND flake*`]);
    const before = queries('sessions').length;
    fill(box, '');
    expect(queries('sessions').slice(before)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('selecting a session opens it in the main pane and marks its row', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:u1', { title: 'Fix the flake' })] };
  render(<App />);
  await expandScope('Other');
  await userEvent.click(await screen.findByRole('link', { name: /Fix the flake/ }));
  expect(await screen.findByRole('heading', { name: 'Fix the flake' })).toBeInTheDocument();
  expect(FakeSocket.all[0]!.url).toMatch(/\/sessions\/ui%3Au1\/ws$/);
  expect(screen.getByRole('link', { name: /Fix the flake/ })).toHaveAttribute('aria-current', 'true');
});

test('starting a session opens a home: key for quack and sends the untouched first message once on open', async () => {
  await startFromHome('review it');
  const sock = FakeSocket.all[0]!;
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('review it');
  expect(sock.sent).toEqual([]);
  sock.open();
  await waitFor(() => expect(sock.sent).toHaveLength(1));
  accept(sock);
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(''));
  expect(sock.sent).toEqual([{ type: 'input', requestId: expect.any(String), input: 'review it', whenBusy: 'followUp' }]);
});

test('the first-ever Home message creates home:main by invocation before any socket opens', async () => {
  routes['POST /sessions/home%3Amain/invocations?agent=quack'] = { status: 'accepted' };
  render(<App />);
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'hello');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(FakeSocket.all[0]?.url).toMatch(/\/sessions\/home%3Amain\/ws\?agent=quack$/));
  const post = fetchMock.mock.calls.find(([u, i]) => i?.method === 'POST' && u.includes('home%3Amain/invocations'));
  expect(JSON.parse(bodyOf(post?.[1]))).toMatchObject({ input: 'hello' });
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
});

test('a double click on the first-ever Home send creates the session once', async () => {
  routes['POST /sessions/home%3Amain/invocations?agent=quack'] = { status: 'accepted' };
  render(<App />);
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'hello');
  const send = screen.getByRole('button', { name: 'Send' });
  await act(async () => { send.click(); send.click(); });
  await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
  expect(fetchMock.mock.calls.filter(([u, i]) => i?.method === 'POST' && u.includes('home%3Amain/invocations'))).toHaveLength(1);
});

test('the first Home send asks only for home:main, by an escaped key term', async () => {
  routes['POST /sessions/home%3Amain/invocations?agent=quack'] = { status: 'accepted' };
  render(<App />);
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'hello');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
  const queried = fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === '/sessions' && u.searchParams.has('q'));
  expect(queried.map((u) => u.searchParams.get('q')).filter((q) => q !== ACTIVE), 'besides the sidebar list').toEqual(['key:home\\:main']);
  expect(fetchMock.mock.calls.some(([u]) => String(u).includes('filter='))).toBe(false);
});

test('a first send the distributor refuses shows the error and keeps the text', async () => {
  routes['POST /sessions/home%3Amain/invocations?agent=quack'] = new Fail(409, { title: 'Conflict', detail: 'refused by the server' });
  render(<App />);
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'hello');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('refused by the server');
  expect(screen.getByRole('textbox', { name: 'What do you need?' })).toHaveValue('hello');
  expect(FakeSocket.all).toEqual([]);
});

test('two Home sends go to the same home:main session, queued as follow-ups', async () => {
  await startFromHome('first');
  FakeSocket.all[0]!.open();
  await waitFor(() => expect(FakeSocket.all[0]!.sent).toEqual([{ type: 'input', requestId: expect.any(String), input: 'first', whenBusy: 'followUp' }]));
  goTo('#/');
  fill(await screen.findByRole('textbox', { name: 'What do you need?' }), 'second');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(FakeSocket.all).toHaveLength(2));
  const urls = FakeSocket.all.map((w) => w.url.replace(/\?.*/, ''));
  expect(new Set(urls).size).toBe(1);
  expect(urls[0]).toMatch(/home%3Amain\/ws$/);
});

test('a seed the user edited is not sent on open, and a socket that never opens leaves the text', async () => {
  await startFromHome('review it');
  const sock = FakeSocket.all[0]!;
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('review it');
  fill(screen.getByRole('textbox', { name: 'Message' }), 'review it carefully');
  sock.open();
  expect(sock.sent).toEqual([]);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('review it carefully');
});

test('a failed session fetch shows its error on the list', async () => {
  routes['GET /sessions'] = new Fail(503, { title: 'Unavailable', detail: 'index down' });
  mountAt('#/sessions', false);
  expect(await screen.findByRole('alert')).toBeInTheDocument();
});

test('Rename saves the title, reloads the list and the header shows the new name', async () => {
  withRow();
  await openSession();
  await menu('Rename');
  const dialog = screen.getByRole('dialog', { name: 'Rename session' });
  const field = within(dialog).getByLabelText('Title');
  expect(field).toHaveValue('Plan the trip');
  routes['GET /sessions'] = { sessions: [sess('ui:u1', { title: 'Book flights' })] };
  fill(field, 'Book flights');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(sent('PATCH')).toEqual([['sessions/ui%3Au1', { title: 'Book flights' }]]);
  expect(await screen.findByRole('heading', { level: 1, name: 'Book flights' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('archived sessions leave the list and Home, and the Archived filter shows them', async () => {
  const trip = sess('ui:u1', { title: 'Plan the trip', state: 'archived' });
  routes['GET /sessions'] = { sessions: [trip, sess('ui:u2', { title: 'Other' })] };
  routes[listed('sessions', 'state:archived')] = { sessions: [trip] };
  render(<App />);
  await expandScope('Other');
  await screen.findByRole('link', { name: /Other/ });
  expect(screen.queryByRole('link', { name: /Plan the trip/ })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Running' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByLabelText('Show'), 'Archived');
  expect(await screen.findByRole('link', { name: /Plan the trip/ })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /Other/ })).toBeNull();
});

test('Archive posts the flag from the session menu', async () => {
  withRow();
  await openSession();
  await menu('Archive');
  expect(sent('PATCH')).toEqual([['sessions/ui%3Au1', { state: 'archived' }]]);
});

test('Export is a download link to the session file', async () => {
  withRow();
  await openSession();
  fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  const link = screen.getByRole('menuitem', { name: 'Export' });
  expect(link).toHaveAttribute('href', 'sessions/ui%3Au1/export');
  expect(link).toHaveAttribute('download');
});

test('an archived session is still readable and offers Unarchive', async () => {
  withRow({ state: 'archived' });
  const ws = await openSession();
  ws.frame(snapshot());
  expect(await screen.findByText('Archived')).toBeInTheDocument();
  await menu('Unarchive');
  expect(sent('PATCH')).toEqual([['sessions/ui%3Au1', { state: 'stopped' }]]);
});

test('a refused archive says why and the session stays', async () => {
  withRow();
  routes['PATCH /sessions/ui%3Au1'] = new Fail(409, { title: 'Conflict', detail: 'refused by the server' });
  await openSession();
  await menu('Archive');
  expect(await screen.findByRole('alert')).toHaveTextContent('refused by the server');
});

test('Delete asks first, names the session, and goes back to the list once confirmed', async () => {
  withRow();
  await openSession();
  await menu('Delete');
  const dialog = screen.getByRole('dialog', { name: 'Delete session?' });
  expect(dialog).toHaveTextContent('Plan the trip');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url);
  expect(deletes()).toEqual([]);
  await menu('Delete');
  routes['GET /sessions'] = { sessions: [] };
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(location.hash).toBe('#/'));
  expect(deletes()).toEqual(['sessions/ui%3Au1']);
});

test('a message the session could not be started for reads "Couldn\'t send" with Retry and Discard, the reason in its tooltip, and the delete dialog counts it', async () => {
  withRow();
  const ws = await openSession();
  ws.frame(snapshot());
  ws.frame({ type: 'queued', items: [{ id: 'queued:r1', text: 'are you there', failed: 'no capacity' }] });
  const label = screen.getByTitle('no capacity');
  expect(label).toHaveTextContent("Couldn't send: no capacity");
  expect(within(label).getByText(': no capacity')).toHaveClass('sr-only');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(ws.sent.at(-1)).toEqual({ type: 'steer', id: 'queued:r1' });
  fireEvent.click(screen.getByRole('button', { name: 'Discard message' }));
  expect(ws.sent.at(-1)).toEqual({ type: 'withdraw', id: 'queued:r1' });
  await menu('Delete');
  expect(screen.getByRole('dialog', { name: 'Delete session?' })).toHaveTextContent('Its queued message is discarded unsent.');
});

test('a refused delete keeps the dialog open with the server reason', async () => {
  withRow();
  routes['DELETE /sessions/ui%3Au1'] = new Fail(409, { title: 'Conflict', detail: 'refused by the server' });
  await openSession();
  await menu('Delete');
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('refused by the server');
});

test('the header shows the cost with tokens on hover when the model is priced, and never a $0', async () => {
  const ws = await openSession();
  ws.frame(snapshot({ usage: { models: { 'p/m': { input: 1200, output: 300, cacheRead: 5, cost: { total: 0.4162 } } }, tools: {} } }));
  const chip = await screen.findByText('$0.42');
  expect(chip).toHaveAttribute('title', '1,200 in, 300 out, 5 cached');
  ws.frame(snapshot({ usage: { models: { 'p/m': { input: 1200, output: 300, cost: { total: 0 } } }, tools: {} } }));
  expect(await screen.findByText('2k tokens')).toBeInTheDocument();
  expect(screen.queryByText(/\$/)).toBeNull();
});

test('session rows show their spend from the cost in micros: dollars when priced, tokens when not, nothing when idle', async () => {
  const tokens = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
  const usd = (amountMicros: string) => ({ currencyCode: 'USD', amountMicros });
  routes['GET /sessions'] = { sessions: [sess('gh:1', { title: 'Priced', cost: usd('420000'), tokens: tokens(9000) }), sess('gh:2', { title: 'Unpriced', cost: usd('0'), tokens: tokens(12000) }), sess('gh:3', { title: 'Fresh', cost: usd('0'), tokens: tokens(0) })] };
  render(<App />);
  await expandScope('Other');
  const row = (name: RegExp) => screen.getByRole('link', { name }).parentElement!;
  await screen.findByRole('link', { name: /Priced/ });
  expect(row(/Priced/)).toHaveTextContent('$0.42');
  expect(row(/Unpriced/)).toHaveTextContent('12k tokens');
  expect(row(/Fresh/)).not.toHaveTextContent(/tokens|\$/);
});

test('the session menu runs from harmless to destructive', async () => {
  (live['ui%3Au1'] ??= {}).artifacts = [{ kind: 'github.review', version: 1, hash: 'h', content: 'r', sealedAt: 1, verdict: null }];
  routes['GET /sessions'] = { sessions: [sess('ui:u1', { title: 'Plan the trip' })] };
  const ws = await openSession();
  ws.frame(snapshot({ run: true }));
  fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  const items = await screen.findAllByRole('menuitem');
  expect(items.map((i) => i.textContent)).toEqual(['Stop', 'Pin', 'Move to group…', 'Ticket & deliverables…', 'Rename', 'Export', 'Archive', 'Delete']);
});

test('a contract session reads its own title and its last run on its row, and the same title in its header', async () => {
  routes['GET /sessions'] = { sessions: [sess('contracts:c2', { title: 'Roster API', ...ran() })] };
  const { unmount } = mountAt('#/sessions', false);
  await expandScope('contracts');
  const row = await screen.findByRole('link', { name: /Roster API/ });
  expect(row).toHaveTextContent('Draft ready');
  unmount();
  routes['GET /sessions/contracts%3Ac2/asks'] = { asks: [] };
  mountAt('#/s/contracts%3Ac2');
  expect(await screen.findByRole('heading', { name: /Roster API/ })).toBeInTheDocument();
});
