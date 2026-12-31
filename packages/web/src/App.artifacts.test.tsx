import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { iso, ledgerOf, listed, mountAt, openSession, useAppHarness } from './app-test-helpers.tsx';
import { parseArtifactRoute } from './ArtifactPage.tsx';
import { artifactHref } from './extension.ts';
import { CHAT_DEFAULT, CHAT_MIN, clampChat, PANE_MIN, useSplit } from './Split.tsx';
import { byVersion, FakeSocket, Fail, fetchMock, live, routes, sess, snapshot, stubProp, stubViewport, view } from './test-harness.ts';

useAppHarness();

const REPORT = {
  kind: 'research.report', version: 2, hash: 'h2', content: '## Short answer\n\nGain is 1.9x [S9].', sealedAt: 2,
  verdict: { passed: false, gatesFailed: [], score: 0.5, checks: [{ criterion: 'citations', id: 'support', label: 'Cites a source that does not say it', weight: 3, met: 0, notes: ['S7 does not mention TP'] }, { criterion: 'dated', id: 'claims', label: 'A claim has no date', weight: 2, met: 1, notes: [] }] },
};

const KEY = 'sleeper:L1:8:lineup';
const player = (name: string, over: object = {}) => ({ id: name, name, pos: 'WR', team: 'DET', inj: null, ...over });
const row = (name: string, over: object = {}) => ({ slot: 'WR1', player: player(name), proj: 12.34, action: 'keep', locked: false, replaces: null, game: { opponent: 'MIN', home: true, kickoff: '2026-11-01T18:00:00.000Z', locked: false, status: 'pre_game' }, why: `Why ${name}`, news: [], ...over });
const lineup = (over: object = {}) => ({ kind: 'lineup', league: 'L1', week: 8, team: 'Substation', opponent: 'Shore69', my_proj: 118.8, opp_proj: 130.5, summary: 'Start Allen over Concepcion.', bench: [{ player: player('Benchy'), proj: 3 }],
  starters: [row('Jefferson'), row('Allen', { slot: 'FLEX', action: 'start', replaces: player('Concepcion'), news: [{ title: 'Practice report', url: 'https://nfl.com/x', date: '2026-10-30', player: 'Concepcion' }] })], ...over });
const sealed = (card: object, verdict: object | null, version = 1) => ({ kind: 'sleeper.cards', version, hash: 'h', content: JSON.stringify(card), sealedAt: 1, verdict });
const chk = (id: string, label: string, weight: number | 'gate', met: number | null, notes: string[] = []) => ({ criterion: 'c', id, label, weight, met, notes });

async function openSleeper(artifacts: Array<ReturnType<typeof sealed>>, sessionOver: object = {}) {
  routes['GET /apps/sleeper'] = { league: 'L1' };
  routes['GET /sessions'] = { sessions: [sess(KEY, { agent: 'sleeper-lineup', ...sessionOver })] };
  routes[`GET /sessions/${encodeURIComponent(KEY)}/artifacts`] = { artifacts: artifacts.map((art) => { const { verdict: _, sealedAt, ...a } = art; return { session: KEY, ...a, sealedAt: iso(sealedAt) }; }) };
  mountAt('#/sleeper');
}

async function openCard(artifacts: object[]) {
  routes['GET /sessions'] = { sessions: [sess(KEY, { agent: 'sleeper-lineup' })] };
  live[encodeURIComponent(KEY)] = { artifacts, approvals: [] };
  const ws = await openSession(encodeURIComponent(KEY));
  ws.frame(snapshot());
  fireEvent.click(await screen.findByRole('button', { name: /^Show / }));
}

test('an artifact line renders the links stored with the version, with no stream entries to read', async () => {
  (live['ui%3Au1'] ??= {}).artifacts = [{ kind: 'github.review', version: 1, hash: 'h', content: 'x', sealedAt: 1, verdict: { passed: true, gatesFailed: [], score: 1, checks: [] }, links: [{ label: 'Posted', url: 'https://github.com/o/r/pull/1#pullrequestreview-9' }] }];
  const ws = await openSession();
  ws.frame(snapshot());
  const link = await screen.findByRole('link', { name: 'Posted ↗' });
  expect(link).toHaveAttribute('href', 'https://github.com/o/r/pull/1#pullrequestreview-9');
  expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
});

test('a Sleeper card in a session links its Ask about this back to that session', async () => {
  const fixture = (await import('./extensions/sleeper/fixtures/8-lineup.json')).default as { content: string };
  (live['ui%3Au1'] ??= {}).artifacts = [{ kind: 'sleeper.cards', version: 1, hash: 'h', content: fixture.content, sealedAt: 1, verdict: null }];
  const ws = await openSession();
  ws.frame(snapshot());
  fireEvent.click(await screen.findByRole('button', { name: 'Show Week 8 lineup' }));
  const asks = await screen.findAllByRole('link', { name: 'Ask about this' });
  for (const a of asks) expect(a).toHaveAttribute('href', '#/s/ui%3Au1');
});

test('lists artifacts with their check status and failing criteria', async () => {
  const check = (criterion: string, id: string, met: number | null) => ({ criterion, id, label: `Label ${id}`, weight: 2, met, notes: [] });
  (live['ui%3Au1'] ??= {}).artifacts = [
    { kind: 'github.review', version: 1, hash: 'h1', content: 'draft one', sealedAt: 1, verdict: { passed: false, gatesFailed: ['cites.lines'], score: 0.4, checks: [check('cites', 'lines', 0), check('tone', 'polite', 1), check('misc', 'na', null)] } },
    { kind: 'github.review', version: 2, hash: 'h2', content: 'final review', sealedAt: 2, verdict: { passed: true, gatesFailed: [], score: 1, checks: [check('cites', 'lines', 1)] } },
  ];
  const ws = await openSession();
  ws.frame(snapshot());
  const section = await screen.findByRole('log', { name: 'Transcript' });
  await waitFor(() => expect(ledgerOf(section)).toHaveLength(2));
  const items = ledgerOf(section);
  expect(items[0]).toHaveTextContent("Review didn't pass its checks");
  expect(items[1]).toHaveTextContent(/Review ready/);
  expect(items[1]).not.toHaveTextContent(/Cards|github\.review|sealed/);
  expect(screen.queryByRole('region', { name: 'Review' })).toBeNull();
  expect(section).not.toHaveTextContent('final review');
  expect(within(items[0]!).queryByText('Viewing')).toBeNull();
  expect(within(items[1]!).queryByText('Viewing')).toBeNull();
  fireEvent.click(within(items[0]!).getByRole('button', { name: /^Open Review v1/ }));
  const pane = screen.getByRole('region', { name: 'Review' });
  expect(within(pane).getByText('draft one')).toBeInTheDocument();
  expect(within(pane).getByRole('button', { name: /^Version: v1, failed checks/ })).toBeInTheDocument();
  expect(within(items[0]!).getByText('Viewing')).toHaveAttribute('aria-current', 'true');
  expect(within(items[1]!).queryByText('Viewing')).toBeNull();
  expect(within(items[1]!).getByRole('button', { name: /^Open Review v2/ })).toBeInTheDocument();
  fireEvent.click(within(pane).getByRole('button', { name: 'Follow the newest version' }));
  expect(within(pane).getByText('final review')).toBeInTheDocument();
  expect(within(items[0]!).queryByText('Viewing')).toBeNull();
  expect(within(items[0]!).getByRole('button', { name: /^Open Review v1/ })).toBeInTheDocument();
  expect(within(items[1]!).getByText('Viewing')).toHaveAttribute('aria-current', 'true');
  fireEvent.click(within(pane).getByRole('button', { name: 'Close Review' }));
  expect(within(items[1]!).queryByText('Viewing')).toBeNull();
  expect(within(items[1]!).getByRole('button', { name: /^Open Review v2/ })).toBeInTheDocument();
});

test('the artifact pane copies the raw content, and its status is an icon with a name, not a word', async () => {
  const writeText = vi.fn(async () => undefined);
  const restoreClipboard = stubProp(navigator, 'clipboard', { writeText });
  try {
    (live['ui%3Au1'] ??= {}).artifacts = [{ kind: 'github.review', version: 1, hash: 'h1', content: '# Raw **markdown**', sealedAt: 1, verdict: { passed: true, gatesFailed: [], score: 1, checks: [] } }];
    const ws = await openSession();
    ws.frame(snapshot());
    const section = await screen.findByRole('log', { name: 'Transcript' });
    await waitFor(() => expect(ledgerOf(section)).toHaveLength(1));
    fireEvent.click(within(ledgerOf(section)[0]!).getByRole('button', { name: /^Open Review v1/ }));
    const pane = screen.getByRole('region', { name: 'Review' });
    const picker = within(pane).getByRole('button', { name: 'Version: v1, passed checks' });
    expect(picker).toHaveTextContent(/^v1$/);
    expect(picker).toHaveAttribute('title', 'v1, passed checks');
    fireEvent.click(within(pane).getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('# Raw **markdown**');
    expect(await within(pane).findByRole('status')).toHaveTextContent('Copied');
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(within(pane).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(within(pane).getByRole('status')).toHaveTextContent('Could not copy'));
  } finally {
    restoreClipboard();
  }
});

test('a non-studio artifact pane starts collapsed on desktop and expands/collapses via the header toggle, close button, or transcript card', async () => {
  const ws = await openSession();
  ws.frame(snapshot());
  await screen.findByRole('log', { name: 'Transcript' });
  expect(screen.queryByRole('region', { name: 'Report' })).toBeNull();
  expect(screen.queryByRole('separator')).toBeNull();
  expect(screen.queryByRole('button', { name: /Report$/ })).toBeNull();
  ws.frame({ type: 'artifacts', artifacts: [REPORT] });
  const toggle = await screen.findByRole('button', { name: 'Show Report' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('region', { name: 'Report' })).toBeNull();
  expect(screen.queryByRole('separator')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole('button', { name: 'Hide Report' })).toHaveAttribute('aria-expanded', 'true');
  const pane = screen.getByRole('region', { name: 'Report' });
  expect(within(pane).getByRole('heading', { name: 'Short answer' })).toBeInTheDocument();
  expect(screen.getByRole('log', { name: 'Transcript' })).not.toHaveTextContent('Gain is 1.9x');
  expect(within(pane).getByRole('button', { name: 'Version: v2, failed checks, 1 to fix' })).toBeInTheDocument();
  expect(pane).toHaveTextContent('Cites a source that does not say it');
  expect(pane).toHaveTextContent('S7 does not mention TP');
  expect(pane).not.toHaveTextContent('citations.support');
  expect(screen.getByRole('separator', { name: 'Resize the chat' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Hide Report' }));
  expect(screen.queryByRole('region', { name: 'Report' })).toBeNull();
  expect(screen.queryByRole('separator')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Open Report v2/ }));
  expect(screen.getByRole('region', { name: 'Report' })).toBeInTheDocument();
  const close = screen.getByRole('button', { name: 'Close Report' });
  expect(close.className).toContain('h-11');
  expect(close.className).toContain('w-11');
  expect(close.querySelector('svg')?.getAttribute('width')).toBe('18');
  await userEvent.click(close);
  expect(screen.queryByRole('region', { name: 'Report' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Show Report' })).toHaveFocus();
});

test('a contract studio session still opens its pane beside chat by default on desktop', async () => {
  routes['GET /sessions'] = { sessions: [sess('contracts:c1', { agent: 'contracts', title: 'Schedule API' })] };
  routes[`GET /sessions/contracts%3Ac1/asks?${new URLSearchParams({ pageSize: '1000', q: 'type:question state:resolved' })}`] = { asks: [] };
  const ws = await openSession('contracts%3Ac1');
  ws.frame(snapshot());
  expect(await screen.findByRole('region', { name: 'Contract' })).toBeInTheDocument();
  expect(screen.getByRole('separator', { name: 'Resize the chat' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^(Show|Hide) Contract$/ })).toBeNull();
});

test('the divider resizes the chat from the keyboard within its bounds, and the width is remembered in this browser', async () => {
  localStorage.removeItem('quack.split.chat');
  (live['ui%3Au1'] ??= {}).artifacts = [REPORT];
  const ws = await openSession();
  ws.frame(snapshot());
  fireEvent.click(await screen.findByRole('button', { name: 'Show Report' }));
  const bar = await screen.findByRole('separator', { name: 'Resize the chat' });
  expect(bar).toHaveAttribute('aria-valuenow', String(CHAT_DEFAULT));
  bar.focus();
  await userEvent.keyboard('{ArrowRight}{ArrowRight}');
  expect(bar).toHaveAttribute('aria-valuenow', String(CHAT_DEFAULT + 48));
  await userEvent.keyboard('{Home}{ArrowLeft}');
  expect(bar).toHaveAttribute('aria-valuenow', String(CHAT_MIN));
  expect(localStorage.getItem('quack.split.chat')).toBe(String(CHAT_MIN));
  cleanup();
  render(<App />);
  FakeSocket.all.at(-1)!.open();
  fireEvent.click(await screen.findByRole('button', { name: 'Show Report' }));
  expect(await screen.findByRole('separator', { name: 'Resize the chat' })).toHaveAttribute('aria-valuenow', String(CHAT_MIN));
});

test('the chat width stays between its minimum and what leaves the pane its own, and a blocked store keeps the default', () => {
  expect(clampChat(100, 1600)).toBe(CHAT_MIN);
  expect(clampChat(1500, 1600)).toBe(1600 - PANE_MIN);
  expect(clampChat(500.4, 1600)).toBe(500);
  expect(clampChat(900)).toBe(900);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  try {
    const { result } = renderHook(() => useSplit());
    expect(result.current.separator['aria-valuenow']).toBe(CHAT_DEFAULT);
  } finally {
    vi.restoreAllMocks();
  }
});

test.each(['onPointerCancel', 'onLostPointerCapture'] as const)('a split drag clears on %s so later pointer moves do not resize', (end) => {
  const { result } = renderHook(() => useSplit());
  const target = document.createElement('div');
  document.body.append(target);
  try {
    act(() => result.current.separator.onPointerDown({ pointerId: 1, clientX: 400, currentTarget: target } as unknown as Parameters<typeof result.current.separator.onPointerDown>[0]));
    act(() => result.current.separator.onPointerMove({ clientX: 460 } as unknown as Parameters<typeof result.current.separator.onPointerMove>[0]));
    expect(result.current.separator['aria-valuenow']).toBe(CHAT_DEFAULT + 60);
    act(() => result.current.separator[end]());
    act(() => result.current.separator.onPointerMove({ clientX: 520 } as unknown as Parameters<typeof result.current.separator.onPointerMove>[0]));
    expect(result.current.separator['aria-valuenow']).toBe(CHAT_DEFAULT + 60);
  } finally {
    target.remove();
  }
});

test('on a phone a session with a version opens on Chat, the pane a tab away; a pending question is counted on Chat', async () => {
  stubViewport(false);
  (live['ui%3Au1'] ??= {}).artifacts = [REPORT];
  const ws = await openSession();
  ws.frame(snapshot());
  expect(await screen.findByRole('tab', { name: 'Report' })).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
  ws.frame({ type: 'standing', questions: [{ id: '7:type', question: 'Which source wins?', options: ['a', 'b'], evidence: null, askedAt: 1 }], failures: [], approvals: [] });
  expect(await screen.findByRole('tab', { name: 'Chat 1' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('region', { name: 'Question' })).toHaveTextContent('Which source wins?');
  fireEvent.click(screen.getByRole('tab', { name: 'Report' }));
  expect(screen.getByRole('tab', { name: 'Report' })).toHaveAttribute('aria-selected', 'true');
});

test('on a phone each tab controls its column as a tab panel, and the arrow keys move between the tabs', async () => {
  stubViewport(false);
  (live['ui%3Au1'] ??= {}).artifacts = [REPORT];
  const ws = await openSession();
  ws.frame(snapshot());
  const report = await screen.findByRole('tab', { name: 'Report' });
  const chat = screen.getByRole('tab', { name: 'Chat' });
  const panel = (tab: HTMLElement) => document.getElementById(tab.getAttribute('aria-controls')!)!;
  expect(panel(report)).toHaveAttribute('role', 'tabpanel');
  expect(panel(report)).toHaveAccessibleName('Report');
  expect(within(panel(report)).getByRole('heading', { name: 'Short answer' })).toBeInTheDocument();
  expect(within(panel(chat)).getByRole('log', { name: 'Transcript' })).toBeInTheDocument();
  expect(panel(chat)).toHaveAttribute('aria-labelledby', chat.id);
  expect([report.tabIndex, chat.tabIndex]).toEqual([-1, 0]);
  chat.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(report).toHaveFocus();
  expect(report).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowLeft}');
  expect(chat).toHaveFocus();
  expect(chat).toHaveAttribute('aria-selected', 'true');
});

test('Open on a ledger line shows that version on the pane tab on a phone', async () => {
  stubViewport(false);
  (live['ui%3Au1'] ??= {}).artifacts = [{ ...REPORT, version: 1, hash: 'h1', content: 'first take', sealedAt: 1 }, REPORT];
  (live['ui%3Au1'] ??= {}).approvals = [{ id: 'a', tool: 'bash', args: {}, requestedAt: 1 }];
  const ws = await openSession();
  ws.frame(snapshot());
  expect(await screen.findByRole('tab', { name: 'Chat 1' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByRole('button', { name: /^Open Report v1/ }));
  expect(screen.getByRole('tab', { name: 'Report' })).toHaveAttribute('aria-selected', 'true');
  expect(within(screen.getByRole('tabpanel', { name: 'Report' })).getByText('first take')).toBeInTheDocument();
});

test('Artifacts opens one on its own page with a real URL: versions to pick, a link to its session, and Back returns to the list', async () => {
  routes['GET /sessions'] = { sessions: [sess('gh:3', { title: 'Old work' })] };
  routes['GET /artifacts'] = { artifacts: [
    { session: 'gh:3', kind: 'github.review', version: 2, hash: 'h', sealedAt: iso(2) },
    { session: 'gh:3', kind: 'github.review', version: 1, hash: 'g', sealedAt: iso(1) },
  ] };
  routes['GET /sessions/gh%3A3/artifacts'] = byVersion([
    { session: 'gh:3', kind: 'github.review', version: 2, hash: 'h', content: 'final review', sealedAt: iso(2) },
    { session: 'gh:3', kind: 'github.review', version: 1, hash: 'g', content: 'first draft', sealedAt: iso(1) },
  ]);
  mountAt('#/artifacts');
  const open = await within(screen.getByRole('main')).findByRole('link', { name: /^Old work/ });
  expect(within(open).queryByRole('img')).toBeNull();
  expect(open).not.toHaveTextContent(/versions|Double-checked|Passed/);
  expect(within(screen.getByRole('main')).getAllByRole('link', { name: /^Old work/ })).toHaveLength(1);
  expect(open).toHaveAttribute('href', '#/s/gh%3A3/a/github.review');
  await userEvent.click(open);
  await waitFor(() => expect(location.hash).toBe('#/s/gh%3A3/a/github.review'));
  const main = within(screen.getByRole('main'));
  expect(await main.findByText('final review')).toBeInTheDocument();
  const reads = () => fetchMock.mock.calls.map(([u]) => decodeURIComponent(String(u))).filter((u) => u.startsWith('sessions/gh:3/artifacts'));
  expect(reads()).toHaveLength(1);
  expect(reads()[0]).toMatch(/kind:github.*version:2/);
  expect(main.getByRole('heading', { name: 'Review' })).toBeInTheDocument();
  expect(main.getByText('Old work')).toBeInTheDocument();
  expect(main.getByRole('link', { name: 'Open its session' })).toHaveAttribute('href', '#/s/gh%3A3');
  fireEvent.click(main.getByRole('button', { name: /^Version: v2/ }));
  fireEvent.click(main.getByRole('menuitem', { name: /^v1/ }));
  await waitFor(() => expect(location.hash).toBe('#/s/gh%3A3/a/github.review?v=1'));
  expect(await main.findByText('first draft')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  history.back();
  expect(await within(screen.getByRole('main')).findByRole('link', { name: /^Old work/ })).toBeInTheDocument();
  expect(location.hash).toBe('#/artifacts');
  history.forward();
  expect(await within(screen.getByRole('main')).findByText('first draft')).toBeInTheDocument();
});

test('an artifact route names its session, kind and version, and round-trips the link it is built from', () => {
  expect(parseArtifactRoute(artifactHref('github:o/r#7', 'github.review', 3))).toEqual({ key: 'github:o/r#7', kind: 'github.review', version: 3 });
  expect(parseArtifactRoute('#/s/gh%3A3/a/research.report')).toEqual({ key: 'gh:3', kind: 'research.report', version: undefined });
  expect(parseArtifactRoute('#/s/gh%3A3')).toBeUndefined();
  expect(parseArtifactRoute('#/s/%E0%A4%A/a/x')).toBeUndefined();
});

test('Artifacts rows show what each kind draws, and the kind filter asks the server', async () => {
  routes['GET /sessions'] = { sessions: [sess('github:o/r#7', { title: 'feat: Declare requires' }), sess('ui:r1', { agent: 'researcher', title: 'Why is it slow?', state: 'running' })] };
  routes['GET /artifacts'] = { artifacts: [
    { session: 'github:o/r#7', kind: 'github.review', version: 1, hash: 'h', summary: 'Approve · 1 nit', sealedAt: iso(2) },
    { session: 'ui:r1', kind: 'research.report', version: 1, hash: 'g', summary: 'Cold caches dominate', sealedAt: iso(1) },
    { session: 'ui:old', kind: 'research.report', version: 1, hash: 'o', sealedAt: iso(1) },
  ] };
  mountAt('#/artifacts');
  const main = within(await screen.findByRole('main'));
  const review = await main.findByRole('link', { name: /^Declare requires r#7 1 nit Approved/ });
  expect(within(review).getByRole('img', { name: 'Approved' })).toBeInTheDocument();
  expect(main.getByRole('link', { name: /^Why is it slow\? Cold caches dominate/ })).toBeInTheDocument();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(Date.parse(iso(1)));
  expect(main.getByRole('link', { name: `ui:old ${clock}` })).toBeInTheDocument();
  const rows = () => within(screen.getByRole('main')).getAllByRole('link').filter((l) => l.getAttribute('href')?.includes('/a/'));
  routes[listed('artifacts', 'kind:github\\.review')] = { artifacts: [{ session: 'github:o/r#7', kind: 'github.review', version: 1, hash: 'h', sealedAt: iso(2) }] };
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'Filter' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Kind' }), 'Review');
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(screen.getByRole('option', { name: 'Report' })).toBeInTheDocument();
});

test('Artifacts shows why when the list cannot be read', async () => {
  routes['GET /artifacts'] = new Fail(503, { title: 'Service Unavailable', detail: 'the catalog is unavailable' });
  mountAt('#/artifacts');
  expect(await screen.findByRole('alert')).toHaveTextContent('the catalog is unavailable');
});

test('Sleeper leads with the week strip and renders a lineup card, with no verdict tick', async () => {
  await openSleeper([sealed(lineup(), { passed: true, gatesFailed: [], score: 1, checks: [] })]);
  const strip = await screen.findByRole('region', { name: 'This week' });
  expect(await screen.findByRole('article', { name: 'Week 8 lineup' })).toBeInTheDocument();
  expect(strip).toHaveTextContent(/Lineup lock(s|ed)Sun/);
  expect(within(screen.getByRole('article', { name: 'Week 8 lineup' })).queryByTitle('Double-checked')).toBeNull();
  expect(document.body).not.toHaveTextContent(/v1 ·|sealed|not checked/);
  const card = screen.getByRole('article', { name: 'Week 8 lineup' });
  expect(within(card).getByText('Allen')).toBeInTheDocument();
  expect(within(card).getByText('START')).toBeInTheDocument();
  expect(within(card).getByText('Why Allen')).toBeInTheDocument();
  expect(within(card).getByText(/replaces Concepcion/)).toBeInTheDocument();
  const news = within(card).getByText('News (1)').closest('details')!;
  expect(within(news).getByRole('link', { name: /Practice report/ })).toHaveAttribute('href', 'https://nfl.com/x');
  expect(within(news).getByText('nfl.com')).toBeInTheDocument();
  expect(within(news).getByText('2026-10-30')).toBeInTheDocument();
  expect(within(card).getByRole('link', { name: 'Ask about this' })).toHaveAttribute('href', `#/s/${encodeURIComponent(KEY)}`);
});

test('a failed lineup card names its failing checks by label, with the reason open', async () => {
  const failed = { passed: false, gatesFailed: [], score: 0.4, checks: [chk('summary_names_changes', 'Summary skips a lineup change', 'gate', 0, ['RB2: Summary says nothing about the swap. It also omits FLEX.'])] };
  await openCard([sealed(lineup(), null, 1), sealed(lineup(), failed, 2)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(within(card).getByText("Didn't pass its checks")).toBeInTheDocument();
  const label = within(card).getByText('Summary skips a lineup change');
  expect(label).toHaveAttribute('title', 'c.summary_names_changes');
  expect(card).not.toHaveTextContent('Summary names changes');
  expect(within(card).getByText('RB2')).toBeInTheDocument();
  expect(card).not.toHaveTextContent('RB2:');
  expect(card).toHaveTextContent('Summary says nothing about the swap.');
  expect(card).not.toHaveTextContent('It also omits FLEX');
  fireEvent.click(within(card).getByRole('button', { name: 'More' }));
  expect(card).toHaveTextContent('It also omits FLEX');
});

test('a note about the whole card drops its "card:" prefix and renders backticks as code', async () => {
  const failed = { passed: false, gatesFailed: [], score: 0.4, checks: [chk('x', 'Misses the news', 3, 0, ['card: Does not use `why` for the news.'])] };
  await openCard([sealed(lineup(), failed)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(card).not.toHaveTextContent('card:');
  expect(card.querySelector('code')).toHaveTextContent('why');
});

test('a passed pitfall is not shown as failed, a triggered pitfall and a missed positive check are', async () => {
  const checks = [chk('weather', 'Blames weather for a call weather did not change', -2, 0), chk('bye', 'Misses a bye week in the plan', -2, 1), chk('news', 'A close call does not cite the news', 3, 0.5), chk('na', 'Not applicable one', -2, null)];
  await openCard([sealed(lineup(), { passed: false, gatesFailed: [], score: 0.5, checks })]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(card).not.toHaveTextContent('Blames weather');
  expect(card).not.toHaveTextContent('Not applicable one');
  expect(card).toHaveTextContent('Misses a bye week in the plan');
  expect(card).toHaveTextContent('A close call does not cite the news');
});

test('a passed card shows no red boxes; partial misses are named in its title tick', async () => {
  const checks = [chk('news', 'A close call does not cite the news', 3, 0.6, ['RB2: Only half the report is cited.'])];
  await openCard([sealed(lineup(), { passed: true, gatesFailed: [], score: 0.9, checks })]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(within(card).getByRole('img', { name: 'Double-checked; partly missed: A close call does not cite the news' })).toBeInTheDocument();
  expect(card).not.toHaveTextContent("Didn't pass");
  expect(card.querySelector('.text-danger')).toBeNull();
});

test('a failing check with no judge note has no disclosure', async () => {
  const failed = { passed: false, gatesFailed: [], score: 0.4, checks: [chk('s', 'Summary skips a lineup change', 'gate', 0)] };
  await openCard([sealed(lineup(), failed)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(card).toHaveTextContent('Summary skips a lineup change');
  expect(card.querySelector('details summary .chev')).toBeNull();
});

test('in the pane, a failed check starts open, a passed one with a note is closed, one with no note has no chevron of its own', async () => {
  const checks = [chk('a', 'Quotes text that is not in the source', 3, 0, ['Not in the source.']), chk('b', 'Cites a source that was not opened', 3, 1, ['All sources opened.']), chk('c', 'A finding cites no source', 3, 1)];
  (live['ui%3Au1'] ??= {}).artifacts = [{ kind: 'research.report', version: 2, hash: 'h2', content: '## Short answer\n\nx', sealedAt: 2, verdict: { passed: false, gatesFailed: [], score: 0.5, checks } }];
  const ws = await openSession();
  ws.frame(snapshot());
  fireEvent.click(await screen.findByRole('button', { name: 'Show Report' }));
  const pane = await screen.findByRole('region', { name: 'Report' });
  const findRow = (label: string) => within(pane).getByText(label).closest('details');
  expect(findRow('Quotes text that is not in the source')).toHaveAttribute('open');
  expect(findRow('Cites a source that was not opened')).not.toHaveAttribute('open');
  expect(findRow('A finding cites no source')!.querySelector('summary')).toHaveTextContent(/^Double-check failed/);
  expect(pane.querySelectorAll('summary .chev')).toHaveLength(3);
  expect(pane).not.toHaveTextContent('Why');
});

test('a card with no verdict yet shows no status text', async () => {
  await openSleeper([sealed(lineup(), null)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(card).not.toHaveTextContent(/checked|v1/);
});

test('a card with no changes shows the calm banner, not the change summary', async () => {
  await openSleeper([sealed(lineup({ summary: 'No changes.', starters: [row('Jefferson')] }), null)]);
  expect(await screen.findByText('No changes: your lineup stands')).toBeInTheDocument();
});

test('without the Sleeper route the page says it is not set up, whatever sessions exist', async () => {
  routes['GET /sessions'] = { sessions: [sess('ui:u1'), sess('github:a/b#1')] };
  mountAt('#/sleeper');
  expect(await screen.findByText('Sleeper is not set up on this server.')).toBeInTheDocument();
});

test('the transcript line names each artifact in plain words and never shows the raw kind', async () => {
  const art = (kind: string, version: number, content: string, extra: object = {}) => ({ kind, version, hash: `h${version}`, content, sealedAt: version, verdict: null, ...extra });
  const pass = { passed: true, gatesFailed: [], score: 1, checks: [] };
  const fail = { passed: false, gatesFailed: [], score: 0.2, checks: [] };
  (live['ui%3Au1'] ??= {}).artifacts = [
    art('sleeper.cards', 10, JSON.stringify({ kind: 'lineup', week: 8, starters: [] }), { verdict: pass }),
    art('sleeper.cards', 11, JSON.stringify({ kind: 'waivers', week: 8 }), { verdict: pass }),
    art('sleeper.cards', 12, JSON.stringify({ kind: 'trade-finder', week: 8 }), { verdict: pass }),
    art('sleeper.cards', 14, JSON.stringify({ kind: 'trends', week: 8 }), { verdict: pass }),
    art('sleeper.cards', 15, JSON.stringify({ kind: 'digest', week: 7, past: true }), { verdict: pass }),
    art('sleeper.cards', 16, JSON.stringify({ kind: 'digest', week: 8, past: false }), { verdict: pass }),
    art('sleeper.cards', 17, JSON.stringify({ kind: 'retro', week: 6 }), { verdict: pass }),
    art('sleeper.cards', 18, JSON.stringify({ kind: 'history', week: 8 }), { verdict: pass }),
    art('sleeper.cards', 19, JSON.stringify({ kind: 'novel' }), { verdict: pass }),
    art('sleeper.cards', 30, JSON.stringify({ kind: 'lineup', week: 9, starters: [] }), { verdict: fail }),
    art('github.review', 5, 'r', { verdict: pass }),
    art('github.review', 6, 'r', { verdict: pass, links: [{ label: 'GitHub', url: 'https://example.com/pull/1' }] }),
    art('remarkable.transcript', 7, 't'),
    art('mystery.thing', 8, 'x', { verdict: fail }),
    art('mystery.other', 9, 'x'),
  ];
  const ws = await openSession();
  ws.frame(snapshot());
  const section = await screen.findByRole('log', { name: 'Transcript' });
  await waitFor(() => expect(ledgerOf(section).length).toBeGreaterThan(0));
  const lines = ledgerOf(section).map((li) => li.textContent ?? '');
  const has = (x: string) => expect([x, lines.some((l) => l.includes(x))]).toEqual([x, true]);
  for (const x of ['Week 8 lineup ready', 'Week 8 waivers ready', 'Week 8 trade finder ready', 'Week 8 scout ready', 'Week 7 recap ready', 'Week 8 preview ready', 'Week 6 retro ready', 'League history ready']) has(x);
  expect(lines.some((l) => l.replace('✓', '').startsWith('Ready'))).toBe(true);
  has("Week 9 lineup didn't pass its checks");
  has('Review ready'); has('Review posted'); has('Transcript ready'); has("Result didn't pass its checks"); has('Result ready');
  expect(lines.join(' ')).not.toMatch(/Cards|Thing|Other/);
  expect(within(section).getByRole('link', { name: /GitHub/ })).toBeInTheDocument();
});

test('a verdict sealed before checks had labels falls back to the id in plain words', async () => {
  const old = { passed: false, gatesFailed: [], score: 0.4, checks: [{ criterion: 'c', id: 'weather_mentioned_unmoved', weight: -2, met: 1, notes: [] }] };
  await openCard([sealed(lineup(), old)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(within(card).getByText('weather mentioned unmoved')).toBeInTheDocument();
});

test('a note does not end its first sentence at e.g.', async () => {
  const failed = { passed: false, gatesFailed: [], score: 0.4, checks: [chk('x', 'Misses the news', 3, 0, ['Cites no report, e.g. the practice update. It stops there.'])] };
  await openCard([sealed(lineup(), failed)]);
  const card = await screen.findByRole('article', { name: 'Week 8 lineup' });
  expect(card).toHaveTextContent('Cites no report, e.g. the practice update.');
  expect(card).not.toHaveTextContent('It stops there');
});

test('the pinned artifact line reads Previous review, without a tick, while a new request runs, and Review posted once it ends', async () => {
  const key = 'github:fagerbergj/quack#2042';
  const postedV5 = { kind: 'github.review', version: 5, hash: 'h5', content: '## Verdict\nrequest_changes', sealedAt: 5, verdict: { passed: true, gatesFailed: [], score: 1, checks: [] }, links: [{ label: 'Posted', url: 'https://github.com/x/review-5' }] };
  routes['GET /sessions'] = { sessions: [sess(key, { title: 'Sleeper week stepper', state: 'running' })] };
  live[encodeURIComponent(key)] = { artifacts: [postedV5], approvals: [] };
  mountAt(`#/s/${encodeURIComponent(key)}`);
  await screen.findByRole('heading', { name: /Sleeper week stepper/ });
  const ws = FakeSocket.all[0]!;
  ws.open();
  ws.frame(snapshot());
  ws.frame(view({ run: true }));
  const line = (await screen.findByText('Previous review')).closest<HTMLElement>('[data-ledger]')!;
  expect(line.querySelector('[data-mark]'), 'no mark while a new request runs').toBeNull();
  expect(within(line).queryByRole('region', { name: 'Review' })).toBeNull();
  expect(line).not.toHaveTextContent('Double-checked');
  ws.frame(view({}));
  expect(await screen.findByText('Review posted')).toBeInTheDocument();
  const done = screen.getByText('Review posted').closest<HTMLElement>('[data-ledger]')!;
  expect(done.querySelectorAll('[data-mark="ok"]')).toHaveLength(1);
  expect(within(done).queryByRole('link', { name: /Posted/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show Review' }));
  expect(screen.getAllByRole('link', { name: /Posted/ })).toHaveLength(1);
});
