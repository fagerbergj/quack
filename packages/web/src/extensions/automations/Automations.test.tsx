import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { SessionNamingContext } from '../../extension.ts';
import { sessionTitle, titleOf } from '../../kinds.ts';
import type { Row } from '../../sessions.ts';
import { jsonRes } from '../../test-harness.ts';
import { Automations, takeLost } from './Automations.tsx';
import { formatDuration } from './RunHistory.tsx';

const at = (day: number, h: number, m: number) => new Date(2026, 10, day, h, m).toISOString();
const s = (id: string, over: object = {}) => ({ id, agent: 'sleeper-digest', sessionKey: id, input: 'go', times: [at(24, 9, 0)], lastRun: null, nextRun: at(24, 9, 0), missedRuns: [], ...over });
const ev = (id: string, over: object = {}) => s(id, { agent: 'quack', times: undefined, nextRun: null, ...over });
const stub = (res: () => Response) => vi.stubGlobal('fetch', vi.fn(async () => res()));
const setVal = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); takeLost(); });

function server(list: ReturnType<typeof s>[], deleted = () => jsonRes(null, 204)) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (init?.method !== 'DELETE') return jsonRes({ automations: list });
    const res = deleted();
    if (res.ok) list = list.filter((x) => `apps/automations/${encodeURIComponent(x.id)}` !== url);
    return res;
  }));
  return { deletes: () => calls.filter((c) => c.startsWith('DELETE')) };
}

function mockAutomations(opts: {
  automations?: object[];
  agents?: object[];
  workflows?: object[];
  catalog?: { events?: object[]; actions?: object[] };
  onPut?: (url: string, body: Record<string, unknown>) => Response | void;
  onPost?: (url: string, body: Record<string, unknown>) => Response | void;
  onAgents?: () => Response;
} = {}) {
  const puts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'agents') return opts.onAgents ? opts.onAgents() : jsonRes({ agents: opts.agents ?? [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return jsonRes({ workflows: opts.workflows ?? [] });
    if (url === 'apps/automations/catalog') return jsonRes({ events: opts.catalog?.events ?? [], actions: opts.catalog?.actions ?? [] });
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      puts.push({ url, body });
      return opts.onPut?.(url, body) ?? jsonRes(s('created'), 201);
    }
    if (init?.method === 'POST' && opts.onPost) {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      return opts.onPost(url, body) ?? jsonRes({}, 200);
    }
    return jsonRes({ automations: opts.automations ?? [] });
  }));
  return puts;
}

const deleteVia = (title: string) => {
  fireEvent.click(screen.getByRole('button', { name: `More for ${title}` }));
  fireEvent.click(within(screen.getByRole('menu', { name: `More for ${title}` })).getByRole('menuitem', { name: 'Delete schedule' }));
};

test('rows group under their local day, soonest first, and a run in the same minute shows its time once', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 22, 12, 0));
  stub(() => jsonRes({ automations: [s('late', { nextRun: at(24, 15, 0) }), s('none', { nextRun: null }), s('b', { nextRun: at(24, 1, 15) }), s('a', { nextRun: at(23, 4, 30) }), s('c', { nextRun: at(24, 1, 15) })] }));
  render(<Automations rows={undefined} />);
  const tomorrow = await screen.findByRole('region', { name: 'Mon, Nov 23, Tomorrow' });
  expect(within(tomorrow).getByText('Tomorrow')).toBeInTheDocument();
  expect(within(tomorrow).getByText('4:30 AM')).toBeVisible();
  const tue = screen.getByRole('region', { name: 'Tue, Nov 24' });
  expect(within(tue).getAllByRole('link').map((l) => l.textContent)).toEqual(['b', 'c', 'late']);
  expect(within(tue).getAllByText('1:15 AM').map((t) => t.className)).toEqual(['', 'sr-only']);
  expect(within(screen.getByRole('region', { name: 'No upcoming run' })).getByRole('link')).toHaveTextContent('none');
});

test('a schedule is titled by its session, falls back to the agent for a new session each run, and repeats only for cron', async () => {
  const rows = [{ key: 'weekly', agent: 'sleeper-digest', title: 'Weekly plan', failures: [] }] as unknown as Row[];
  stub(() => jsonRes({ automations: [
    s('sleeper/digest/recap', { sessionKey: 'sleeper:L1:11:digest' }),
    s('weekly', { cron: '0 9 * * 1', tz: 'America/New_York', times: undefined, lastRun: '2026-11-02T14:00:00Z', missedRuns: ['x', 'y'] }),
    s('daily', { agent: 'morning-note', sessionKey: 'd-{time}', cron: '30 6 * * *', times: undefined }),
  ] }));
  render(<SessionNamingContext.Provider value={{ titleOf, iconOf: (r) => sessionTitle(r).icon }}><Automations rows={rows} /></SessionNamingContext.Provider>);
  expect(await screen.findByRole('link', { name: 'Week 11 recap' })).toHaveAttribute('href', '#/s/sleeper%3AL1%3A11%3Adigest');
  expect(screen.queryByText('sleeper/digest/recap')).toBeNull();
  expect(screen.getByRole('link', { name: 'Weekly plan' })).toHaveAttribute('href', '#/s/weekly');
  const expectedLastRun = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date('2026-11-02T14:00:00Z'));
  expect(screen.getByText('Every Monday').parentElement).toHaveAttribute('title', expect.stringContaining(`last ran ${expectedLastRun}`));
  expect(screen.getByText('2 missed')).toBeInTheDocument();
  expect(screen.getByText('morning-note')).toBeInTheDocument();
  expect(screen.getByText('Every day').parentElement).toHaveAttribute('title', expect.stringMatching(/New session each run/));
  expect(screen.getByRole('button', { name: 'More for morning-note' })).toBeInTheDocument();
  expect(screen.getAllByText(/^Every (day|Monday)$/)).toHaveLength(2);
  expect(screen.queryByText(/Once/)).toBeNull();
  expect(screen.queryByText(/has not run yet/)).toBeNull();
});

test('Delete sits in the row menu beside Open session; a run with no single session has no Open session', async () => {
  server([s('weekly'), s('daily', { sessionKey: 'd-{time}', agent: 'morning-note' })]);
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'More for weekly' }));
  const items = within(screen.getByRole('menu', { name: 'More for weekly' })).getAllByRole('menuitem');
  expect(items.map((i) => i.textContent)).toEqual(['Run now', 'Edit schedule', 'Open session', 'Delete schedule']);
  expect(items[2]).toHaveAttribute('href', '#/s/weekly');
  fireEvent.click(screen.getByRole('button', { name: 'More for morning-note' }));
  expect(within(screen.getByRole('menu', { name: 'More for morning-note' })).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Run now', 'Edit schedule', 'Delete schedule']);
});

test('Delete hides the row at once, Undo brings it back with nothing sent, and a lapsed Undo sends one DELETE', async () => {
  const api = server([s('weekly'), s('daily')]);
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'daily' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('daily');
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Deleted daily');
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(screen.getByRole('link', { name: 'daily' })).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(api.deletes()).toEqual([]);

  deleteVia('daily');
  await act(() => vi.advanceTimersByTimeAsync(4_999));
  expect(api.deletes()).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(api.deletes()).toEqual(['DELETE apps/automations/daily']);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(api.deletes()).toHaveLength(1);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.getByRole('link', { name: 'weekly' })).toBeInTheDocument();
});

test('leaving the page sends the pending DELETE, and a failed one brings the row back with its cause', async () => {
  const api = server([s('weekly')], () => jsonRes({ error: 'db down' }, 503));
  const view = render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('weekly');
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('db down'));
  expect(screen.getByRole('link', { name: 'weekly' })).toBeInTheDocument();

  deleteVia('weekly');
  view.unmount();
  expect(api.deletes()).toHaveLength(2);
  await act(() => vi.advanceTimersByTimeAsync(0));
  vi.useRealTimers();
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete weekly: db down');
  expect(await screen.findByRole('link', { name: 'weekly' })).toBeInTheDocument();
});

test('a second delete inside the Undo window sends the first at once and holds the second', async () => {
  const api = server([s('weekly'), s('daily')]);
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'daily' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('daily');
  deleteVia('weekly');
  expect(api.deletes()).toEqual(['DELETE apps/automations/daily']);
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(api.deletes()).toEqual(['DELETE apps/automations/daily', 'DELETE apps/automations/weekly']);
});

test('closing or reloading the tab mid-countdown sends the DELETE once, as a request that outlives the page', async () => {
  const inits: Array<RequestInit | undefined> = [];
  const api = server([s('weekly')]);
  const served = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (init?.method === 'DELETE' && inits.push(init), served(url, init))));
  const view = render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('weekly');
  dispatchEvent(new Event('pagehide'));
  expect(api.deletes()).toEqual(['DELETE apps/automations/weekly']);
  expect(inits[0]?.keepalive).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  view.unmount();
  expect(api.deletes()).toHaveLength(1);
});

test('a delete moves focus to Undo, since the row that held the menu is gone', async () => {
  server([s('weekly')]);
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  deleteVia('weekly');
  expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
});

test('the list follows its pages', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const token = new URL(url, 'http://x').searchParams.get('pageToken');
    return jsonRes(token ? { automations: [s('daily')] } : { automations: [s('weekly')], nextPageToken: 'p2' });
  }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('link', { name: 'daily' })).toBeInTheDocument();
  expect(calls.some((c) => c.includes('pageToken=p2'))).toBe(true);
});

test('an empty list says so', async () => {
  stub(() => jsonRes({ automations: [] }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByText('No automations yet.')).toBeInTheDocument();
});

test('a 503 names the cause', async () => {
  stub(() => jsonRes({ error: 'db down' }, 503));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Automations is unavailable: db down');
});

test('an unregistered app says schedules is not connected', async () => {
  stub(() => jsonRes({ error: 'no such app' }, 404));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Automations is not connected.');
});

test('a network failure names the cause', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Automations is unavailable: Failed to fetch');
});

test('one set time says nothing more, several carry the count in their tooltip', async () => {
  server([s('once'), s('thrice', { times: [at(24, 9, 0), at(25, 9, 0), at(26, 9, 0)] })]);
  render(<Automations rows={undefined} />);
  const thrice = (await screen.findByRole('link', { name: 'thrice' })).closest('li')!;
  expect(within(thrice).getByText('sleeper-digest')).toHaveAttribute('title', 'sleeper-digest, 3 set times');
  expect(screen.getByRole('link', { name: 'once' }).closest('li')).not.toHaveTextContent(/set time|Once/);
});

test('a cron schedule says its cadence in a word or two; the time and zone are in its tooltip and accessible text', async () => {
  server([
    s('weekly', { cron: '0 9 * * 1', tz: 'America/New_York', times: undefined }),
    s('weekdays', { cron: '30 7 * * 1-5', tz: 'America/New_York', times: undefined }),
    s('daily', { cron: '0 8 * * *', times: undefined }),
    s('odd', { cron: '*/15 * * * *', times: undefined }),
  ]);
  render(<Automations rows={undefined} />);
  const row = async (name: string) => (await screen.findByRole('link', { name })).closest('li')!;
  for (const [name, short, full] of [
    ['weekly', 'Every Monday', 'Every Monday at 9:00 America/New_York'],
    ['weekdays', 'Weekdays', 'Weekdays at 7:30 America/New_York'],
    ['daily', 'Every day', 'Every day at 8:00 UTC'],
  ] as const) {
    const r = await row(name);
    const shown = within(r).getByText(short);
    expect(shown).toHaveAttribute('aria-hidden', 'true');
    expect(shown.parentElement).toHaveAttribute('title', expect.stringContaining(full));
    expect(within(r).getByText(full)).toHaveClass('sr-only');
  }
  const reveal = within(await row('odd')).getByRole('button', { name: 'Show cron expression: */15 * * * * (UTC)' });
  expect(reveal).not.toHaveAttribute('aria-hidden');
  expect(reveal).not.toHaveAttribute('tabindex', '-1');
  expect(reveal).toHaveAttribute('aria-expanded', 'false');
  expect(reveal.className).toContain('min-h-7');
  expect(reveal).toHaveTextContent('Repeats');
  fireEvent.click(reveal);
  expect(reveal).toHaveAttribute('aria-expanded', 'true');
  expect(reveal).toHaveAccessibleName('Hide cron expression */15 * * * * (UTC)');
  expect(reveal).toHaveTextContent('*/15 * * * * (UTC)');
  expect(location.hash).not.toBe('#/s/odd');
});

test('a DELETE that fails during the tab-close flush is named on the next visit', async () => {
  server([s('weekly')], () => jsonRes({ error: 'db down' }, 503));
  const view = render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  deleteVia('weekly');
  dispatchEvent(new Event('pagehide'));
  await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('db down'));
  view.unmount();
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete weekly: db down');
});

test('a schedule the list shows again after its delete is a row again', async () => {
  let read = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') return jsonRes(null, 204);
    read += 1;
    return jsonRes({ automations: read === 2 ? [s('weekly')] : [s('weekly'), s('daily')] });
  }));
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'daily' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('daily');
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  await vi.waitFor(() => expect(read).toBe(2));
  deleteVia('weekly');
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  vi.useRealTimers();
  expect(await screen.findByRole('link', { name: 'daily' })).toBeInTheDocument();
});

test('a failure the page showed before a back-forward cache restore is not named again on the next visit', async () => {
  server([s('weekly')], () => jsonRes({ error: 'db down' }, 503));
  const view = render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  deleteVia('weekly');
  dispatchEvent(new Event('pagehide'));
  await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('db down'));
  dispatchEvent(new Event('pageshow'));
  view.unmount();
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'weekly' });
  expect(screen.queryByRole('alert')).toBeNull();
});

test('New schedule modal lets the user pick a workflow or agent target and PUTs the matching payload', async () => {
  const puts = mockAutomations({ workflows: [{ name: 'sleeper.lineup', description: 'Lineup' }] });
  render(<Automations rows={undefined} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await vi.waitFor(() => expect(within(dialog).getByLabelText('Target')).not.toBeDisabled());
  setVal(within(dialog).getByLabelText('Target'), 'workflow:sleeper.lineup');
  setVal(within(dialog).getByLabelText('Cron expression'), '0 9 * * 0');
  setVal(within(dialog).getByLabelText('Input'), 'Run Sunday lineup');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toMatch(/^apps\/automations\//);
  expect(puts[0]!.body).toMatchObject({ workflow: 'sleeper.lineup', cron: '0 9 * * 0', input: 'Run Sunday lineup' });
  expect(puts[0]!.body.agent).toBeUndefined();
});

test('New schedule modal surfaces target-load errors and does not submit without loaded targets', async () => {
  const puts = mockAutomations({ onAgents: () => jsonRes({ detail: 'distributor down' }, 503) });
  render(<Automations rows={undefined} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/distributor down/);
  expect(within(dialog).getByLabelText('Target')).toBeDisabled();
  setVal(within(dialog).getByLabelText('Input'), 'Run it');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(puts).toEqual([]);
});

test('Event triggers appear in unified Automations list, visualize in Pipeline tab with namespace filter and inspector, and support modal creation', async () => {
  const puts = mockAutomations({
    automations: [
      ev('sdlc/review-to-fix', { trust: 'public', on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } }, sessionKey: '{{linkedSession}}', input: 'Address findings' }),
      ev('sdlc/issue-plan', { on: { event: 'github.issue.labeled', match: { label: 'quack:implement', state: 'open' } }, sessionKey: 'impl:{{fullRepo}}#{{number}}', input: 'Draft plan' }),
      ev('remarkable/auto-ingest', { agent: undefined, workflow: 'remarkable.ingest', on: { event: 'remarkable.document.changed' }, sessionKey: 'remarkable:{{id}}', input: '{}' }),
    ],
  });
  render(<Automations rows={undefined} />);
  const sdlc = await screen.findByRole('region', { name: 'SDLC triggers' });
  expect(within(sdlc).getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringContaining('Issue plan'), expect.stringContaining('Review to fix')]);
  expect(screen.getByRole('region', { name: 'Remarkable triggers' })).toHaveTextContent('Auto ingest');

  fireEvent.click(within(screen.getByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'Pipeline (3)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /github\.issue\.labeled/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /impl:\*/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /Linked session/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /remarkable\.ingest/ })).toBeInTheDocument();

  fireEvent.click(within(canvas).getByRole('button', { name: /Review to fix/ }));
  for (const t of ['github.pr.review_submitted', 'state=changes_requested', 'author!=dependabot[bot]', 'Address findings']) expect(graph).toHaveTextContent(t);
  expect(within(graph).getByRole('button', { name: 'Pause trigger' })).toBeInTheDocument();

  const groups = screen.getByRole('group', { name: 'Trigger groups' });
  fireEvent.click(within(groups).getByRole('button', { name: 'Remarkable (1)' }));
  expect(await within(canvas).findByRole('button', { name: /remarkable\.document\.changed/ })).toBeInTheDocument();
  expect(within(canvas).queryByRole('button', { name: /github\.issue\.labeled/ })).toBeNull();
  fireEvent.click(within(groups).getByRole('button', { name: 'All (3)' }));

  fireEvent.click(screen.getByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await vi.waitFor(() => expect(within(dialog).getByLabelText('Target')).not.toBeDisabled());
  fireEvent.click(within(within(dialog).getByRole('group', { name: 'Trigger type' })).getByRole('button', { name: 'Event' }));
  setVal(within(dialog).getByLabelText('Trust tier'), 'public');
  setVal(within(dialog).getByLabelText(/Match filters/), 'label=quack:implement, author!=dependabot[bot]');
  setVal(within(dialog).getByLabelText('Max rounds (optional)'), '3');
  setVal(within(dialog).getByLabelText('Input'), 'Generate plan');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.body).toMatchObject({ agent: 'quack', trust: 'public', on: { event: 'github.issue.labeled', match: { label: 'quack:implement' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } }, input: 'Generate plan' });
});

test('Unified Automations view combines cron and event triggers with search, FilterButton, removable FilterChips, and Pipeline tab', async () => {
  server([
    s('daily', { cron: '0 7 * * *', times: undefined, enabled: true }),
    s('nightly', { cron: '0 22 * * *', times: undefined, enabled: false, nextRun: null }),
    ev('sdlc/dependabot-review', { enabled: true, on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', conclusion: 'success' } }, sessionKey: 'github:{{fullRepo}}#{{number}}' }),
    ev('sdlc/ci-to-fix', { enabled: false, on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } }, sessionKey: '{{linkedSession}}' }),
    ev('remarkable/auto-ingest', { agent: undefined, workflow: 'remarkable.ingest', enabled: true, on: { event: 'remarkable.document.changed' }, sessionKey: 'remarkable:{{id}}' }),
  ]);
  render(<Automations rows={undefined} />);
  const switcher = await screen.findByRole('tablist', { name: 'Automations view' });
  expect(within(switcher).getByRole('tab', { name: 'Automations (5)' })).toHaveAttribute('aria-selected', 'true');
  const pipelineTab = within(switcher).getByRole('tab', { name: 'Pipeline (3)' });
  expect(screen.getByRole('link', { name: 'daily' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'SDLC triggers' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Remarkable triggers' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Filter automations' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Automation type' })).getByRole('button', { name: 'Event triggers' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Automation status' })).getByRole('button', { name: 'Paused' }));
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Remarkable triggers' })).toBeNull();
  expect(screen.getByRole('region', { name: 'SDLC triggers' })).toHaveTextContent('CI to fix');

  fireEvent.click(screen.getByRole('button', { name: 'Filter automations (2 active)' }));
  const typeChip = screen.getByRole('button', { name: 'Remove filter: Type: Event triggers' });
  const statusChip = screen.getByRole('button', { name: 'Remove filter: Status: Paused' });
  expect(typeChip).toBeInTheDocument();
  expect(statusChip).toBeInTheDocument();
  fireEvent.click(typeChip);
  fireEvent.click(statusChip);
  expect(screen.getByRole('link', { name: 'daily' })).toBeInTheDocument();

  setVal(screen.getByRole('searchbox', { name: 'Search automations' }), 'remarkable');
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.getByRole('region', { name: 'Remarkable triggers' })).toBeInTheDocument();

  fireEvent.click(pipelineTab);
  expect(pipelineTab).toHaveAttribute('aria-selected', 'true');
  const canvas = within(await screen.findByRole('region', { name: 'Event trigger graph' })).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /github\.pr\.checks_completed/ })).toBeInTheDocument();
  expect(canvas).toHaveTextContent('not dependabot');
  expect(within(canvas).getByTitle('author!=dependabot[bot]')).toHaveTextContent('not dependabot');
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
});

test('Event trigger modal rejects invalid max rounds or malformed match rules instead of silently dropping them', async () => {
  const puts = mockAutomations();
  render(<Automations rows={undefined} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await vi.waitFor(() => expect(within(dialog).getByLabelText('Target')).not.toBeDisabled());
  fireEvent.click(within(within(dialog).getByRole('group', { name: 'Trigger type' })).getByRole('button', { name: 'Event' }));
  setVal(within(dialog).getByLabelText('Max rounds (optional)'), 'abc');
  setVal(within(dialog).getByLabelText('Input'), 'Run');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Max rounds must be a positive whole number/);
  expect(puts).toHaveLength(0);

  setVal(within(dialog).getByLabelText('Max rounds (optional)'), '');
  setVal(within(dialog).getByLabelText(/Match/i), 'badentry');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/expected key=value/i);
  expect(puts).toHaveLength(0);

  setVal(within(dialog).getByLabelText('Input'), '');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Enter an input prompt/i);
  expect(puts).toHaveLength(0);
});

test('Trigger graph renders safely when a trigger carries a non-ISO lastRun string', async () => {
  server([ev('remarkable/auto-ingest', { agent: undefined, workflow: 'remarkable.ingest', lastRun: 'f16ef67d-bc98-48fa-b146-1cb110492c71:2026-12-09T00:08:16.136Z', on: { event: 'remarkable.document.changed' }, sessionKey: 'remarkable:{{id}}' })]);
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /remarkable\.document\.changed/ })).toBeInTheDocument();
  fireEvent.click(within(canvas).getByRole('button', { name: /Auto ingest/ }));
  expect(graph).toHaveTextContent('f16ef67d-bc98-48fa-b146-1cb110492c71:2026-12-09T00:08:16.136Z');
});

test('Trigger graph shows live status and supports inline editing while preserving dedupeKey, deadline, numeric filters, and roundKey', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-12T18:30:00Z'));
  const puts = mockAutomations({
    automations: [ev('sdlc/ci-to-fix', {
      sessionKey: '{{linkedSession}}', dedupeKey: 'ci:{{fullRepo}}#{{number}}:{{headSha}}', deadline: '2026-12-31T00:00:00Z',
      whenBusy: 'queue', input: 'Fix CI failure', lastRun: '2026-12-12T18:15:00Z',
      on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure', attempt: 1 }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3, roundKey: 'ci:{{fullRepo}}#{{number}}' } },
      rounds: [{ roundKey: 'ci:acme/widgets#42', count: 2, updated: '2026-12-12T18:15:00Z' }],
    })],
    onPut: () => jsonRes(s('sdlc/ci-to-fix')),
  });
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  const nodeBtn = await within(canvas).findByRole('button', { name: /CI to fix/ });
  expect(nodeBtn.className).not.toContain('opacity-45');
  expect(nodeBtn).toHaveTextContent('15m ago');
  expect(nodeBtn).toHaveTextContent('2/3 rounds');
  fireEvent.click(nodeBtn);
  expect(graph).toHaveTextContent('ci:acme/widgets#42 (2/3)');
  const clearBtn = within(canvas).getByRole('button', { name: 'Clear selection' });
  expect(clearBtn.className).toContain('min-h-11');

  fireEvent.click(within(graph).getByRole('button', { name: 'Edit trigger' }));
  setVal(within(graph).getByLabelText('Max rounds'), '5');
  setVal(within(graph).getByLabelText('When busy'), 'steer');
  fireEvent.click(within(graph).getByRole('button', { name: 'Save trigger' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toBe('apps/automations/sdlc%2Fci-to-fix');
  expect(puts[0]!.body).toMatchObject({
    agent: 'quack', sessionKey: '{{linkedSession}}', dedupeKey: 'ci:{{fullRepo}}#{{number}}:{{headSha}}', deadline: '2026-12-31T00:00:00Z', whenBusy: 'steer',
    on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure', attempt: 1 }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 5, roundKey: 'ci:{{fullRepo}}#{{number}}' } },
  });
});

test('cron schedules support Pause and Resume via PATCH and visually mark paused schedules', async () => {
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  let items: Array<Record<string, unknown> & { id: string }> = [
    s('morning', { cron: '0 8 * * *', times: undefined, enabled: true }),
    s('nightly', { cron: '0 22 * * *', times: undefined, enabled: false, nextRun: null }),
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { enabled?: boolean };
      patches.push({ url, body });
      items = items.map((x) => (`apps/automations/${encodeURIComponent(x.id)}` === url ? { ...x, ...body, nextRun: body.enabled === false ? null : at(24, 22, 0) } : x));
      return jsonRes(items.find((x) => `apps/automations/${encodeURIComponent(x.id)}` === url));
    }
    return jsonRes({ automations: items });
  }));
  render(<Automations rows={undefined} />);
  const pausedSection = await screen.findByRole('region', { name: 'Paused' });
  expect(within(pausedSection).getByText('paused')).toBeInTheDocument();
  expect(within(pausedSection).getByRole('link', { name: 'nightly' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'More for morning' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for morning' })).getByRole('menuitem', { name: 'Pause' }));
  await vi.waitFor(() => expect(patches).toEqual([{ url: 'apps/automations/morning', body: { enabled: false } }]));

  fireEvent.click(screen.getByRole('button', { name: 'More for nightly' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for nightly' })).getByRole('menuitem', { name: 'Resume' }));
  await vi.waitFor(() => expect(patches).toEqual([{ url: 'apps/automations/morning', body: { enabled: false } }, { url: 'apps/automations/nightly', body: { enabled: true } }]));
});

test('History tab fetches /apps/automations/runs, links to session keys, filters by status, and loads more pages', async () => {
  const runUrls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      runUrls.push(url);
      const params = new URL(url, 'http://x').searchParams;
      if (params.get('status') === 'dropped') return jsonRes({ runs: [{ automationId: 'morning', occurrence: '2026-11-24T08:00:00Z', status: 'dropped', at: '2026-11-24T08:00:01Z', sessionKey: 'briefing:morning', detail: 'session busy', durationMs: 42 }] });
      if (params.get('pageToken') === 'tok2') return jsonRes({ runs: [{ automationId: 'sdlc/review', occurrence: 'ev-2', status: 'missed', at: '2026-11-23T08:00:00Z', detail: 'missed deadline' }] });
      return jsonRes({ runs: [{ automationId: 'morning', occurrence: '2026-11-24T09:00:00Z', status: 'fired', at: '2026-11-24T09:00:01Z', sessionKey: 'briefing:morning', durationMs: 125 }], nextPageToken: 'tok2' });
    }
    return jsonRes({ automations: [s('morning', { cron: '0 9 * * *', times: undefined, sessionKey: 'briefing:morning' })] });
  }));
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'History' }));
  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText('fired')).toBeInTheDocument();
  expect(within(history).getByText('125ms')).toBeInTheDocument();
  expect(within(history).getByRole('link', { name: /briefing:morning/ })).toHaveAttribute('href', '#/s/briefing%3Amorning');

  fireEvent.click(within(history).getByRole('button', { name: 'Load more' }));
  expect(await within(history).findByText('missed deadline')).toBeInTheDocument();

  fireEvent.click(within(history).getByRole('button', { name: 'Filter runs' }));
  fireEvent.click(within(history).getByRole('button', { name: 'Dropped' }));
  expect(await within(history).findByText('session busy')).toBeInTheDocument();
  expect(runUrls.some((u) => u.includes('status=dropped'))).toBe(true);
});

test('RunHistory never renders raw {{...}} title templates and links rows cleanly without raw session-key pills', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      return jsonRes({
        runs: [
          { automationId: 'sdlc/pr-review', occurrence: 'gh-1', status: 'fired', at: '2026-11-24T09:00:01Z', sessionKey: 'github:fagerbergj/quack#2816', durationMs: 4905 },
          { automationId: 'sdlc/pr-review', occurrence: 'gh-2', status: 'fired', at: '2026-11-24T08:00:01Z', sessionKey: 'github:fagerbergj/quack#2810', title: 'Review fagerbergj/quack#2810: Old PR', durationMs: 3100 },
        ],
      });
    }
    return jsonRes({ automations: [ev('sdlc/pr-review', { title: 'Review {{fullRepo}}#{{number}}: {{title}}', sessionKey: 'github:{{fullRepo}}#{{number}}', on: { event: 'github.pr.labeled' } })] });
  }));
  const rows = [{ key: 'github:fagerbergj/quack#2816', agent: 'quack', title: 'Move design lint into sloplint', failures: [] }] as unknown as Row[];
  render(<Automations rows={rows} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'History' }));
  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText(/Move design lint into sloplint/)).toBeInTheDocument();
  expect(within(history).getByText('Review fagerbergj/quack#2810: Old PR')).toBeInTheDocument();
  expect(within(history).queryByText(/\{\{fullRepo\}\}/)).toBeNull();
  expect(within(history).queryByText('github:fagerbergj/quack#2816')).toBeNull();
  expect(within(history).getByRole('link', { name: /Move design lint into sloplint/ })).toHaveAttribute('href', '#/s/github%3Afagerbergj%2Fquack%232816');
});

test('TriggerGraph renders desktop canvas (hidden sm:block) and mobile vertical pipeline cards (sm:hidden) that select into the inspector', async () => {
  server([ev('sdlc/review-to-fix', { on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' } }, sessionKey: '{{linkedSession}}', input: 'Fix review findings' })]);
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(canvas.className).toContain('hidden');
  expect(canvas.className).toContain('sm:block');

  const mobileList = within(graph).getByRole('list', { name: 'Trigger pipelines' });
  expect(mobileList.className).toContain('sm:hidden');
  const cardBtn = within(mobileList).getByRole('button', { name: /Review to fix/ });
  for (const t of ['PR review submitted', 'changes requested', 'Linked session']) expect(cardBtn).toHaveTextContent(t);
  fireEvent.click(cardBtn);
  expect(graph).toHaveTextContent('Fix review findings');
  expect(within(graph).getByRole('button', { name: 'Pause trigger' })).toBeInTheDocument();
});

test('formatDuration rounds total seconds first so 119500ms renders 2m 0s instead of 1m 60s', () => {
  expect(formatDuration(undefined)).toBeUndefined();
  expect(formatDuration(Number.NaN)).toBeUndefined();
  expect(formatDuration(42)).toBe('42ms');
  expect(formatDuration(1250)).toBe('1.3s');
  expect(formatDuration(59_400)).toBe('59.4s');
  expect(formatDuration(59_500)).toBe('1m 0s');
  expect(formatDuration(119_500)).toBe('2m 0s');
  expect(formatDuration(125_400)).toBe('2m 5s');
});

test('RunHistory drops an in-flight Load more response if the status filter changes before it settles', async () => {
  let resolveLoadMore!: (res: Response) => void;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      const params = new URL(url, 'http://x').searchParams;
      if (params.get('status') === 'dropped') return Promise.resolve(jsonRes({ runs: [{ automationId: 'morning', occurrence: 'drop-1', status: 'dropped', at: '2026-11-24T08:00:01Z', detail: 'fresh dropped row' }] }));
      if (params.get('pageToken') === 'tok2') return new Promise<Response>((resolve) => { resolveLoadMore = resolve; });
      return Promise.resolve(jsonRes({ runs: [{ automationId: 'morning', occurrence: 'fire-1', status: 'fired', at: '2026-11-24T09:00:01Z', detail: 'initial fired row' }], nextPageToken: 'tok2' }));
    }
    return Promise.resolve(jsonRes({ automations: [s('morning', { cron: '0 9 * * *', times: undefined })] }));
  }));
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'History' }));
  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText('initial fired row')).toBeInTheDocument();

  fireEvent.click(within(history).getByRole('button', { name: 'Load more' }));
  fireEvent.click(within(history).getByRole('button', { name: 'Filter runs' }));
  fireEvent.click(within(history).getByRole('button', { name: 'Dropped' }));
  expect(await within(history).findByText('fresh dropped row')).toBeInTheDocument();

  await act(async () => { resolveLoadMore(jsonRes({ runs: [{ automationId: 'morning', occurrence: 'stale-2', status: 'fired', at: '2026-11-23T08:00:00Z', detail: 'stale page two row' }] })); });
  expect(within(history).queryByText('stale page two row')).toBeNull();
  expect(within(history).getByText('fresh dropped row')).toBeInTheDocument();
});

test('global Pause/Resume overflow menu and paused banner call /pause and /resume and reflect pause state', async () => {
  const posts: string[] = [];
  let paused = false;
  let pausedAt: string | null = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && (url === 'apps/automations/pause' || url === 'apps/automations/resume')) {
      posts.push(url);
      paused = url.endsWith('/pause');
      pausedAt = paused ? '2026-11-24T10:00:00Z' : null;
      return jsonRes({ paused, pausedAt, reason: null });
    }
    return jsonRes({ automations: [s('morning', { cron: '0 8 * * *', times: undefined })], paused, pausedAt, reason: null, pendingCount: 0 });
  }));
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'morning' });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Pause automations' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Automations actions' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'Automations actions' })).getByRole('menuitem', { name: 'Pause automations' }));

  const banner = await screen.findByRole('status');
  expect(banner).toHaveTextContent(/Automations paused/);
  expect(posts).toEqual(['apps/automations/pause']);

  fireEvent.click(screen.getByRole('button', { name: 'Automations actions' }));
  expect(within(screen.getByRole('menu', { name: 'Automations actions' })).getByRole('menuitem', { name: 'Resume automations' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Automations actions' }));

  fireEvent.click(within(banner).getByRole('button', { name: 'Resume' }));
  await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Automations actions' }));
  expect(within(screen.getByRole('menu', { name: 'Automations actions' })).getByRole('menuitem', { name: 'Pause automations' })).toBeInTheDocument();
  expect(posts).toEqual(['apps/automations/pause', 'apps/automations/resume']);
});

test('initially paused state shows reason in banner and overflow menu Resume automations clears it', async () => {
  const posts: string[] = [];
  let paused = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === 'apps/automations/resume') { posts.push(url); paused = false; return jsonRes({ paused: false, pausedAt: null, reason: null }); }
    return jsonRes({ automations: [], paused, pausedAt: paused ? '2026-11-24T10:00:00Z' : null, reason: paused ? 'maintenance window' : null, pendingCount: 0 });
  }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('status')).toHaveTextContent('maintenance window');
  fireEvent.click(screen.getByRole('button', { name: 'Automations actions' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'Automations actions' })).getByRole('menuitem', { name: 'Resume automations' }));
  await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(posts).toEqual(['apps/automations/resume']);
});

test('paused banner shows queued count toggle, loads GET /pending on expand, and drops queued triggers via DELETE /pending/:id', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-24T10:30:00Z'));
  let pending = [
    {
      id: 'sdlc/pr-review:ev-1', triggerId: 'sdlc/pr-review', sessionKey: 'github:acme/app#42', kind: 'session',
      title: 'Review acme/app#42', detail: 'quack', at: '2026-11-24T10:15:00Z', expiresAt: '2026-11-24T16:15:00Z',
    },
    {
      id: 'sdlc/auto-merge:ev-2', triggerId: 'sdlc/auto-merge', sessionKey: '', kind: 'action',
      title: 'Auto-merge PR', detail: 'github.merge_pull_request (github.pr.approved)', at: '2026-11-24T10:25:00Z', expiresAt: '2026-11-24T16:25:00Z',
    },
  ];
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url === 'apps/automations/pending') return jsonRes({ pending });
    if (method === 'DELETE' && url.startsWith('apps/automations/pending/')) {
      const id = decodeURIComponent(url.slice('apps/automations/pending/'.length));
      pending = pending.filter((p) => p.id !== id);
      return jsonRes(null, 204);
    }
    return jsonRes({ automations: [], paused: true, pausedAt: '2026-11-24T10:00:00Z', reason: 'deploy', pendingCount: pending.length });
  }));

  render(<Automations rows={undefined} />);
  const banner = await screen.findByRole('status');
  const toggle = within(banner).getByRole('button', { name: '2 queued' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const list = await within(banner).findByRole('list', { name: 'Queued triggers' });
  expect(calls).toContain('GET apps/automations/pending');
  expect(within(list).getByText('Review acme/app#42')).toBeInTheDocument();
  expect(within(list).getByText('sdlc/pr-review')).toBeInTheDocument();
  expect(within(list).getByText('Auto-merge PR')).toBeInTheDocument();
  expect(within(list).getByText('github.merge_pull_request (github.pr.approved)')).toBeInTheDocument();

  const firstRow = within(list).getByText('Review acme/app#42').closest('li')!;
  fireEvent.click(within(firstRow).getByRole('button', { name: 'Drop' }));

  await vi.waitFor(() => expect(within(list).queryByText('Review acme/app#42')).toBeNull());
  expect(calls).toContain(`DELETE apps/automations/pending/${encodeURIComponent('sdlc/pr-review:ev-1')}`);
  expect(within(banner).getByRole('button', { name: '1 queued' })).toBeInTheDocument();
  expect(calls.filter((c) => c.startsWith('GET apps/automations?')).length).toBeGreaterThanOrEqual(2);
});

test('agenda keeps Paused and No upcoming run items grouped cleanly without interleaving duplicate sections', async () => {
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    stub(() => jsonRes({
      automations: [
        s('p1', { cron: '0 8 * * *', times: undefined, enabled: false, nextRun: null }),
        s('n1', { nextRun: null, enabled: true }),
        s('p2', { cron: '0 22 * * *', times: undefined, enabled: false, nextRun: null }),
        s('n2', { nextRun: null, enabled: true }),
      ],
    }));
    render(<Automations rows={undefined} />);
    const pausedRegions = await screen.findAllByRole('region', { name: 'Paused' });
    const noRunRegions = screen.getAllByRole('region', { name: 'No upcoming run' });
    expect(pausedRegions).toHaveLength(1);
    expect(noRunRegions).toHaveLength(1);
    expect(within(pausedRegions[0]!).getAllByRole('link').map((l) => l.textContent)).toEqual(['p1', 'p2']);
    expect(within(noRunRegions[0]!).getAllByRole('link').map((l) => l.textContent)).toEqual(['n1', 'n2']);
    expect(errSpy).not.toHaveBeenCalled();
  } finally {
    errSpy.mockRestore();
  }
});

test('RunHistory clears nextPageToken immediately when status filter changes so Load more cannot reuse the old cursor', async () => {
  let resolveDropped!: (res: Response) => void;
  const runUrls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      runUrls.push(url);
      const params = new URL(url, 'http://x').searchParams;
      if (params.get('status') === 'dropped') return new Promise<Response>((resolve) => { resolveDropped = resolve; });
      return Promise.resolve(jsonRes({ runs: [{ automationId: 'morning', occurrence: 'f-1', status: 'fired', at: '2026-11-24T09:00:01Z', detail: 'all page one' }], nextPageToken: 'tok-all-2' }));
    }
    return Promise.resolve(jsonRes({ automations: [s('morning', { cron: '0 9 * * *', times: undefined })] }));
  }));
  render(<Automations rows={undefined} />);
  fireEvent.click(within(await screen.findByRole('tablist', { name: 'Automations view' })).getByRole('tab', { name: 'History' }));
  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByRole('button', { name: 'Load more' })).toBeInTheDocument();

  fireEvent.click(within(history).getByRole('button', { name: 'Filter runs' }));
  fireEvent.click(within(history).getByRole('button', { name: 'Dropped' }));
  expect(within(history).queryByRole('button', { name: 'Load more' })).toBeNull();

  await act(async () => {
    resolveDropped(jsonRes({ runs: [{ automationId: 'morning', occurrence: 'd-1', status: 'dropped', at: '2026-11-24T08:00:01Z', detail: 'dropped row' }] }));
  });
  expect(await within(history).findByText('dropped row')).toBeInTheDocument();
  expect(runUrls.some((u) => u.includes('pageToken=tok-all-2'))).toBe(false);
});

const FANOUT_ACTION = {
  id: 'github.fanout_repos',
  app: 'github',
  name: 'fanout_repos',
  description: 'Fan out one scheduled session per active installed repository',
  params: ['skill', 'sessionPrefix', 'branchPrefix', 'titlePrefix', 'prompt', 'repo', 'excludeRepos', 'maxActiveDays', 'agent', 'dryRun'],
};

test('Edit schedule modal edits a scheduled action automation while preserving commas in excludeRepos and numeric maxActiveDays', async () => {
  const puts = mockAutomations({
    catalog: { actions: [FANOUT_ACTION] },
    automations: [{
      id: 'sdlc/weekly-test-audit',
      action: 'github.fanout_repos',
      enabled: true,
      trust: 'public',
      cron: '0 8 * * 0',
      tz: 'America/Chicago',
      params: {
        skill: 'test-audit',
        sessionPrefix: 'test-audit',
        branchPrefix: 'quack/test-audit',
        excludeRepos: 'fagerbergj/home-server',
        maxActiveDays: 30,
      },
      lastRun: null,
      nextRun: at(24, 8, 0),
      missedRuns: [],
    }],
  });

  render(<Automations rows={undefined} />);
  await screen.findByText('github.fanout_repos');
  fireEvent.click(screen.getByRole('button', { name: 'More for github.fanout_repos' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for github.fanout_repos' })).getByRole('menuitem', { name: 'Edit schedule' }));

  const dialog = screen.getByRole('dialog', { name: 'Edit schedule' });
  await vi.waitFor(() => expect(within(dialog).getByLabelText('excludeRepos')).toBeInTheDocument());
  setVal(within(dialog).getByLabelText('Cron expression'), '30 9 * * 1');
  setVal(within(dialog).getByLabelText('Time zone'), 'UTC');
  setVal(within(dialog).getByLabelText('excludeRepos'), 'fagerbergj/home-server, fagerbergj/other');
  setVal(within(dialog).getByLabelText('maxActiveDays'), '45');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toBe('apps/automations/sdlc%2Fweekly-test-audit');
  expect(puts[0]!.body).toEqual({
    enabled: true,
    action: 'github.fanout_repos',
    trust: 'public',
    cron: '30 9 * * 1',
    tz: 'UTC',
    params: {
      skill: 'test-audit',
      sessionPrefix: 'test-audit',
      branchPrefix: 'quack/test-audit',
      excludeRepos: 'fagerbergj/home-server, fagerbergj/other',
      maxActiveDays: 45,
    },
  });
});

test('New automation modal uses structured param fields for catalog actions and preserves commas and numbers', async () => {
  const puts = mockAutomations({ catalog: { actions: [FANOUT_ACTION] } });
  render(<Automations rows={undefined} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await vi.waitFor(() => expect(within(dialog).getByLabelText('Target')).not.toBeDisabled());
  setVal(within(dialog).getByLabelText('Target'), 'action:github.fanout_repos');
  setVal(within(dialog).getByLabelText('skill'), 'doc-audit');
  setVal(within(dialog).getByLabelText('sessionPrefix'), 'doc-audit');
  setVal(within(dialog).getByLabelText('excludeRepos'), 'acme/legacy, acme/sandbox');
  setVal(within(dialog).getByLabelText('maxActiveDays'), '60');
  setVal(within(dialog).getByLabelText('dryRun'), 'true');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.body).toMatchObject({
    action: 'github.fanout_repos',
    params: {
      skill: 'doc-audit',
      sessionPrefix: 'doc-audit',
      excludeRepos: 'acme/legacy, acme/sandbox',
      maxActiveDays: 60,
      dryRun: true,
    },
  });
});

test('Run now executes a session schedule directly with a dismissible notice and opens a modal with repo/dryRun overrides for action schedules', async () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  mockAutomations({
    catalog: { actions: [FANOUT_ACTION] },
    automations: [
      s('morning-briefing', { cron: '0 8 * * *', times: undefined, sessionKey: 'briefing:morning', title: 'Daily Briefing' }),
      {
        id: 'sdlc/weekly-test-audit',
        action: 'github.fanout_repos',
        cron: '0 8 * * 0',
        params: { skill: 'test-audit', sessionPrefix: 'test-audit' },
        lastRun: null,
        nextRun: at(24, 9, 0),
        missedRuns: [],
      },
    ],
    onPost: (url, body) => {
      posts.push({ url, body });
      if (url.includes('weekly-test-audit')) {
        return jsonRes({
          ok: true,
          automationId: 'sdlc/weekly-test-audit',
          occurrence: 'manual:2026-11-24T10:00:00Z',
          outcome: 'fired',
          detail: 'dry run: would dispatch 1 repo(s), skip 2 (acme/app)',
          durationMs: 18,
          data: { dryRun: true, dispatched: ['acme/app'], skipped: ['acme/a', 'acme/b'] },
        });
      }
      return jsonRes({
        ok: true,
        automationId: 'morning-briefing',
        occurrence: 'manual:2026-11-24T10:00:00Z',
        outcome: 'fired',
        sessionKey: 'briefing:morning',
        detail: 'manual run',
        durationMs: 12,
      });
    },
  });

  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'briefing:morning' });

  // Session schedule fires immediately and shows a dismissible notice.
  fireEvent.click(screen.getByRole('button', { name: 'More for briefing:morning' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for briefing:morning' })).getByRole('menuitem', { name: 'Run now' }));

  const notice = await screen.findByRole('alert');
  expect(notice).toHaveTextContent('Ran briefing:morning');
  expect(posts[0]).toEqual({ url: 'apps/automations/morning-briefing/run', body: {} });
  fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('Ran briefing:morning')).toBeNull();

  // Action schedule opens Run now modal with repo + Dry run overrides and displays returned detail.
  fireEvent.click(screen.getByRole('button', { name: 'More for github.fanout_repos' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for github.fanout_repos' })).getByRole('menuitem', { name: 'Run now' }));

  const dialog = screen.getByRole('dialog', { name: 'Run now' });
  setVal(within(dialog).getByLabelText('Repo (optional)'), 'acme/app');
  fireEvent.click(within(dialog).getByRole('switch', { name: /Dry run/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run now' }));

  expect(await within(dialog).findByRole('alert')).toHaveTextContent('dry run: would dispatch 1 repo(s), skip 2 (acme/app)');
  expect(posts[1]).toEqual({
    url: 'apps/automations/sdlc%2Fweekly-test-audit/run',
    body: { params: { repo: 'acme/app', dryRun: true } },
  });
});

test('EventTriggers inline editor uses ActionParamsEditor for action triggers and preserves commas', async () => {
  const puts = mockAutomations({
    catalog: { actions: [FANOUT_ACTION] },
    automations: [
      ev('sdlc/manual-fanout', {
        agent: undefined,
        action: 'github.fanout_repos',
        sessionKey: undefined,
        input: undefined,
        on: { event: 'github.pr.labeled', match: { label: 'audit' } },
        params: { skill: 'test-audit', sessionPrefix: 'test-audit', excludeRepos: 'acme/one' },
      }),
    ],
  });

  render(<Automations rows={undefined} />);
  const sdlc = await screen.findByRole('region', { name: 'SDLC triggers' });
  fireEvent.click(within(sdlc).getByRole('button', { name: /Manual fanout/ }));
  fireEvent.click(within(sdlc).getByRole('button', { name: 'Edit trigger' }));
  await vi.waitFor(() => expect(within(sdlc).getByLabelText('excludeRepos')).toBeInTheDocument());
  setVal(within(sdlc).getByLabelText('excludeRepos'), 'acme/one, acme/two');
  fireEvent.click(within(sdlc).getByRole('button', { name: 'Save trigger' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.body).toMatchObject({
    action: 'github.fanout_repos',
    params: { skill: 'test-audit', sessionPrefix: 'test-audit', excludeRepos: 'acme/one, acme/two' },
  });
});

test('RunNowModal renders failed action runs (HTTP 502) in the danger result alert and refreshes the list', async () => {
  mockAutomations({
    catalog: { actions: [FANOUT_ACTION] },
    automations: [{
      id: 'sdlc/weekly-test-audit',
      action: 'github.fanout_repos',
      cron: '0 8 * * 0',
      params: { skill: 'test-audit', sessionPrefix: 'test-audit' },
      lastRun: null,
      nextRun: at(24, 9, 0),
      missedRuns: [],
    }],
    onPost: () => jsonRes({
      ok: false,
      automationId: 'sdlc/weekly-test-audit',
      occurrence: 'manual:2026-11-24T10:00:00Z',
      outcome: 'failed',
      detail: 'upstream action failed',
      durationMs: 42,
    }, 502),
  });

  render(<Automations rows={undefined} />);
  await screen.findByText('github.fanout_repos');
  const listLoads = () => vi.mocked(globalThis.fetch).mock.calls.filter(([u]) => typeof u === 'string' && u.startsWith('apps/automations?')).length;
  const loadsBefore = listLoads();

  fireEvent.click(screen.getByRole('button', { name: 'More for github.fanout_repos' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for github.fanout_repos' })).getByRole('menuitem', { name: 'Run now' }));
  const dialog = screen.getByRole('dialog', { name: 'Run now' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run now' }));

  const alert = await within(dialog).findByRole('alert');
  expect(alert).toHaveTextContent('upstream action failed');
  expect(alert.className).toContain('bg-danger-bg');
  await vi.waitFor(() => expect(listLoads()).toBeGreaterThan(loadsBefore));
});

test('ScheduleEditModal catches synchronous payload validation errors inline and recovers when fixed', async () => {
  const puts = mockAutomations({
    automations: [{
      id: 'ops/custom-action',
      action: 'custom.job',
      cron: '0 8 * * *',
      params: { foo: 'bar' },
      lastRun: null,
      nextRun: at(24, 8, 0),
      missedRuns: [],
    }],
  });

  render(<Automations rows={undefined} />);
  await screen.findByText('custom.job');
  fireEvent.click(screen.getByRole('button', { name: 'More for custom.job' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for custom.job' })).getByRole('menuitem', { name: 'Edit schedule' }));

  const dialog = screen.getByRole('dialog', { name: 'Edit schedule' });
  const textarea = within(dialog).getByLabelText('Parameters (one key=value per line)');
  setVal(textarea, 'not-a-kv-pair');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Invalid param "not-a-kv-pair"; expected key=value/);
  expect(puts).toHaveLength(0);
  expect(within(dialog).getByRole('button', { name: 'Save' })).not.toBeDisabled();

  setVal(textarea, 'foo=baz');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.body).toMatchObject({ action: 'custom.job', params: { foo: 'baz' } });
});
