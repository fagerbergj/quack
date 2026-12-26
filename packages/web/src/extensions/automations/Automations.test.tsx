import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { Row } from '../../sessions.ts';
import { SessionNamingContext } from '../../extension.ts';
import { sessionTitle, titleOf } from '../../kinds.ts';
import { Automations, takeLost } from './Automations.tsx';
import { formatDuration } from './RunHistory.tsx';

// Local wall times, so the day labels hold in any test-runner zone.
const at = (day: number, h: number, m: number) => new Date(2026, 10, day, h, m).toISOString();
const s = (id: string, over: object = {}) => ({ id, agent: 'sleeper-digest', sessionKey: id, input: 'go', times: [at(24, 9, 0)], lastRun: null, nextRun: at(24, 9, 0), missedRuns: [], ...over });
const stub = (res: () => Response) => vi.stubGlobal('fetch', vi.fn(async () => res()));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // A failure carried to the next visit must not reach the next test.
  takeLost();
});

// A list served from `list`; a DELETE answers `deleted` and drops the schedule from later reads.
function server(list: ReturnType<typeof s>[], deleted = () => new Response(null, { status: 204 })) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (init?.method !== 'DELETE') return new Response(JSON.stringify({ automations: list }));
    const res = deleted();
    if (res.ok) list = list.filter((x) => `apps/automations/${encodeURIComponent(x.id)}` !== url);
    return res;
  }));
  return { deletes: () => calls.filter((c) => c.startsWith('DELETE')) };
}

const deleteVia = (title: string) => {
  fireEvent.click(screen.getByRole('button', { name: `More for ${title}` }));
  fireEvent.click(within(screen.getByRole('menu', { name: `More for ${title}` })).getByRole('menuitem', { name: 'Delete schedule' }));
};

test('rows group under their local day, soonest first, and a run in the same minute shows its time once', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 22, 12, 0));
  stub(() => new Response(JSON.stringify({ automations: [
    s('late', { nextRun: at(24, 15, 0) }), s('none', { nextRun: null }), s('b', { nextRun: at(24, 1, 15) }), s('a', { nextRun: at(23, 4, 30) }), s('c', { nextRun: at(24, 1, 15) }),
  ] })));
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
  stub(() => new Response(JSON.stringify({ automations: [
    s('sleeper/digest/recap', { sessionKey: 'sleeper:L1:11:digest' }),
    s('weekly', { cron: '0 9 * * 1', tz: 'America/New_York', times: undefined, lastRun: '2026-11-02T14:00:00Z', missedRuns: ['x', 'y'] }),
    s('daily', { agent: 'morning-note', sessionKey: 'd-{time}', cron: '30 6 * * *', times: undefined }),
  ] })));
  render(
    <SessionNamingContext.Provider value={{ titleOf, iconOf: (r) => sessionTitle(r).icon }}>
      <Automations rows={rows} />
    </SessionNamingContext.Provider>,
  );
  expect(await screen.findByRole('link', { name: 'Week 11 recap' })).toHaveAttribute('href', '#/s/sleeper%3AL1%3A11%3Adigest');
  expect(screen.queryByText('sleeper/digest/recap')).toBeNull();
  expect(screen.getByRole('link', { name: 'Weekly plan' })).toHaveAttribute('href', '#/s/weekly');
  expect(screen.getByText('Every Monday').parentElement).toHaveAttribute('title', expect.stringMatching(/last ran Nov 2/));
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
  expect(items.map((i) => i.textContent)).toEqual(['Open session', 'Delete schedule']);
  expect(items[0]).toHaveAttribute('href', '#/s/weekly');
  fireEvent.click(screen.getByRole('button', { name: 'More for morning-note' }));
  expect(within(screen.getByRole('menu', { name: 'More for morning-note' })).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Delete schedule']);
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
  const api = server([s('weekly')], () => new Response('{"error":"db down"}', { status: 503 }));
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
  // That failure landed after the page went away, so the next visit names it beside the row it left.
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
    return new Response(JSON.stringify(token ? { automations: [s('daily')] } : { automations: [s('weekly')], nextPageToken: 'p2' }));
  }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('link', { name: 'daily' })).toBeInTheDocument();
  expect(calls.some((c) => c.includes('pageToken=p2'))).toBe(true);
});

test('an empty list says so', async () => {
  stub(() => new Response('{"automations":[]}'));
  render(<Automations rows={undefined} />);
  expect(await screen.findByText('No automations yet.')).toBeInTheDocument();
});

test('a 503 names the cause', async () => {
  stub(() => new Response('{"error":"db down"}', { status: 503 }));
  render(<Automations rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Automations is unavailable: db down');
});

test('an unregistered app says schedules is not connected', async () => {
  stub(() => new Response('{"error":"no such app"}', { status: 404 }));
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
  const cadence = async (name: string, short: string, full: string) => {
    const shown = within(await row(name)).getByText(short);
    expect(shown).toHaveAttribute('aria-hidden', 'true');
    expect(shown.parentElement).toHaveAttribute('title', expect.stringContaining(full));
    expect(within(await row(name)).getByText(full)).toHaveClass('sr-only');
  };
  await cadence('weekly', 'Every Monday', 'Every Monday at 9:00 America/New_York');
  await cadence('weekdays', 'Weekdays', 'Weekdays at 7:30 America/New_York');
  await cadence('daily', 'Every day', 'Every day at 8:00 UTC');

  const oddRow = await row('odd');
  const reveal = within(oddRow).getByRole('button', { name: 'Show cron expression: */15 * * * * (UTC)' });
  expect(reveal).not.toHaveAttribute('aria-hidden');
  expect(reveal).not.toHaveAttribute('tabindex', '-1');
  expect(reveal).toHaveAttribute('aria-expanded', 'false');
  expect(reveal.className).toContain('min-h-7');
  expect(reveal).toHaveTextContent('Repeats');
  await userEvent.click(reveal);
  expect(reveal).toHaveAttribute('aria-expanded', 'true');
  expect(reveal).toHaveAccessibleName('Hide cron expression */15 * * * * (UTC)');
  expect(reveal).toHaveTextContent('*/15 * * * * (UTC)');
});

test('a DELETE that fails during the tab-close flush is named on the next visit', async () => {
  server([s('weekly')], () => new Response('{"error":"db down"}', { status: 503 }));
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
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    read += 1;
    const list = read === 1 ? [s('weekly'), s('daily')] : read === 2 ? [s('weekly')] : [s('weekly'), s('daily')];
    return new Response(JSON.stringify({ automations: list }));
  }));
  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'daily' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  deleteVia('daily');
  // The lapse sends the DELETE and the reload no longer lists daily, so its hide is dropped.
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  await vi.waitFor(() => expect(read).toBe(2));
  // A second delete's reload lists daily again (registered anew); it shows, not stays hidden.
  deleteVia('weekly');
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  vi.useRealTimers();
  expect(await screen.findByRole('link', { name: 'daily' })).toBeInTheDocument();
});

test('a failure the page showed before a back-forward cache restore is not named again on the next visit', async () => {
  server([s('weekly')], () => new Response('{"error":"db down"}', { status: 503 }));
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

test('a cron shape with no words opens its expression on a tap, since a tooltip needs a hover', async () => {
  server([s('odd', { cron: '*/15 * * * *', times: undefined })]);
  render(<Automations rows={undefined} />);
  const row = (await screen.findByRole('link', { name: 'odd' })).closest('li')!;
  const word = within(row).getByText('Repeats');
  expect(word.tagName).toBe('BUTTON');
  fireEvent.click(word);
  expect(word).toHaveTextContent('*/15 * * * * (UTC)');
  expect(location.hash).not.toBe('#/s/odd');
});

test('New schedule modal lets the user pick a workflow or agent target and PUTs the matching payload', async () => {
  const puts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'agents') return Response.json({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return Response.json({ workflows: [{ name: 'sleeper.lineup', description: 'Lineup' }] });
    if (init?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      return Response.json(s('created'), { status: 201 });
    }
    return Response.json({ automations: [] });
  }));

  render(<Automations rows={undefined} />);
  await userEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await userEvent.selectOptions(within(dialog).getByLabelText('Target'), 'workflow:sleeper.lineup');
  await userEvent.clear(within(dialog).getByLabelText('Cron expression'));
  await userEvent.type(within(dialog).getByLabelText('Cron expression'), '0 9 * * 0');
  await userEvent.type(within(dialog).getByLabelText('Input'), 'Run Sunday lineup');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toMatch(/^apps\/automations\//);
  expect(puts[0]!.body).toMatchObject({ workflow: 'sleeper.lineup', cron: '0 9 * * 0', input: 'Run Sunday lineup' });
  expect(puts[0]!.body.agent).toBeUndefined();
});

test('New schedule modal surfaces target-load errors and does not submit without loaded targets', async () => {
  const puts: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'agents') return new Response(JSON.stringify({ detail: 'distributor down' }), { status: 503 });
    if (url === 'workflows') return Response.json({ workflows: [] });
    if (init?.method === 'PUT') return puts.push(url), Response.json({}, { status: 201 });
    return Response.json({ automations: [] });
  }));
  render(<Automations rows={undefined} />);
  await userEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/distributor down/);
  expect(within(dialog).getByLabelText('Target')).toBeDisabled();
  await userEvent.type(within(dialog).getByLabelText('Input'), 'Run it');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(puts).toEqual([]);
});

test('Event triggers appear in unified Automations list, visualize in Pipeline tab with namespace filter and inspector, and support modal creation', async () => {
  const puts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'agents') return Response.json({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return Response.json({ workflows: [] });
    if (init?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      return Response.json(s('ev-created'), { status: 201 });
    }
    return Response.json({
      automations: [
        {
          id: 'sdlc/review-to-fix',
          agent: 'quack',
          trust: 'public',
          on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } },
          sessionKey: '{{linkedSession}}',
          input: 'Address findings',
          lastRun: null,
          nextRun: null,
          missedRuns: [],
        },
        {
          id: 'sdlc/issue-plan',
          agent: 'quack',
          on: { event: 'github.issue.labeled', match: { label: 'quack:implement', state: 'open' } },
          sessionKey: 'impl:{{fullRepo}}#{{number}}',
          input: 'Draft plan',
          lastRun: null,
          nextRun: null,
          missedRuns: [],
        },
        {
          id: 'remarkable/auto-ingest',
          workflow: 'remarkable.ingest',
          on: { event: 'remarkable.document.changed' },
          sessionKey: 'remarkable:{{id}}',
          input: '{}',
          lastRun: null,
          nextRun: null,
          missedRuns: [],
        },
      ],
    });
  }));

  render(<Automations rows={undefined} />);
  // Default Automations view shows the grouped event trigger list cleanly.
  const sdlc = await screen.findByRole('region', { name: 'SDLC triggers' });
  const sdlcButtons = within(sdlc).getAllByRole('button');
  expect(sdlcButtons[0]).toHaveTextContent('Issue plan');
  expect(sdlcButtons[1]).toHaveTextContent('Review to fix');
  const rm = screen.getByRole('region', { name: 'Remarkable triggers' });
  expect(rm).toHaveTextContent('Auto ingest');

  // Switching to Pipeline tab renders Event -> Trigger -> Target graph with namespace filter and inspector.
  const switcher = screen.getByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(switcher).getByRole('tab', { name: 'Pipeline (3)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /github\.issue\.labeled/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /impl:\*/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /Linked session/ })).toBeInTheDocument();
  expect(within(canvas).getByRole('button', { name: /remarkable\.ingest/ })).toBeInTheDocument();

  // Clicking a trigger node in the graph updates the inspector with its full details and controls.
  fireEvent.click(within(canvas).getByRole('button', { name: /Review to fix/ }));
  expect(graph).toHaveTextContent('github.pr.review_submitted');
  expect(graph).toHaveTextContent('state=changes_requested');
  expect(graph).toHaveTextContent('author!=dependabot[bot]');
  expect(graph).toHaveTextContent('Address findings');
  expect(within(graph).getByRole('button', { name: 'Pause trigger' })).toBeInTheDocument();

  // Namespace filter narrows the graph dynamically without hardcoded group names.
  const groups = screen.getByRole('group', { name: 'Trigger groups' });
  await userEvent.click(within(groups).getByRole('button', { name: 'Remarkable (1)' }));
  expect(await within(canvas).findByRole('button', { name: /remarkable\.document\.changed/ })).toBeInTheDocument();
  expect(within(canvas).queryByRole('button', { name: /github\.issue\.labeled/ })).toBeNull();
  await userEvent.click(within(groups).getByRole('button', { name: 'All (3)' }));

  // New schedule modal supports both key=value (match) and key!=value (notMatch).
  await userEvent.click(screen.getByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await userEvent.selectOptions(within(dialog).getByLabelText('Trigger type'), 'event');
  await userEvent.selectOptions(within(dialog).getByLabelText('Trust tier'), 'public');
  const matchInput = within(dialog).getByLabelText(/Match filters/);
  await userEvent.clear(matchInput);
  await userEvent.type(matchInput, 'label=quack:implement, author!=dependabot[[bot]');
  await userEvent.type(within(dialog).getByLabelText('Max rounds (optional)'), '3');
  await userEvent.type(within(dialog).getByLabelText('Input'), 'Generate plan');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.body).toMatchObject({
    agent: 'quack',
    trust: 'public',
    on: { event: 'github.issue.labeled', match: { label: 'quack:implement' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } },
    input: 'Generate plan',
  });
});

test('Unified Automations view combines cron and event triggers with search, FilterButton, removable FilterChips, and Pipeline tab', async () => {
  server([
    s('daily', { cron: '0 7 * * *', times: undefined, enabled: true }),
    s('nightly', { cron: '0 22 * * *', times: undefined, enabled: false, nextRun: null }),
    s('sdlc/dependabot-review', {
      agent: 'quack',
      times: undefined,
      nextRun: null,
      enabled: true,
      on: { event: 'github.pr.checks_completed', match: { author: 'dependabot[bot]', conclusion: 'success' } },
      sessionKey: 'github:{{fullRepo}}#{{number}}',
    }),
    s('sdlc/ci-to-fix', {
      agent: 'quack',
      times: undefined,
      nextRun: null,
      enabled: false,
      on: { event: 'github.pr.checks_completed', match: { conclusion: 'failure' }, notMatch: { author: 'dependabot[bot]' }, when: { maxRounds: 3 } },
      sessionKey: '{{linkedSession}}',
    }),
    s('remarkable/auto-ingest', {
      workflow: 'remarkable.ingest',
      times: undefined,
      nextRun: null,
      enabled: true,
      on: { event: 'remarkable.document.changed' },
      sessionKey: 'remarkable:{{id}}',
    }),
  ]);
  render(<Automations rows={undefined} />);
  const switcher = await screen.findByRole('tablist', { name: 'Automations view' });
  const automationsTab = within(switcher).getByRole('tab', { name: 'Automations (5)' });
  const pipelineTab = within(switcher).getByRole('tab', { name: 'Pipeline (3)' });
  expect(automationsTab).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('link', { name: 'daily' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'SDLC triggers' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Remarkable triggers' })).toBeInTheDocument();

  // FilterButton opens Type, Status, and namespace Group filters; collapsing shows removable FilterChips.
  await userEvent.click(screen.getByRole('button', { name: 'Filter automations' }));
  await userEvent.click(within(screen.getByRole('group', { name: 'Automation type' })).getByRole('button', { name: 'Event triggers' }));
  await userEvent.click(within(screen.getByRole('group', { name: 'Automation status' })).getByRole('button', { name: 'Paused' }));
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Remarkable triggers' })).toBeNull();
  expect(screen.getByRole('region', { name: 'SDLC triggers' })).toHaveTextContent('CI to fix');

  await userEvent.click(screen.getByRole('button', { name: 'Filter automations (2 active)' }));
  const typeChip = screen.getByRole('button', { name: 'Remove filter: Type: Event triggers' });
  const statusChip = screen.getByRole('button', { name: 'Remove filter: Status: Paused' });
  expect(typeChip).toBeInTheDocument();
  expect(statusChip).toBeInTheDocument();
  await userEvent.click(typeChip);
  await userEvent.click(statusChip);
  expect(screen.getByRole('link', { name: 'daily' })).toBeInTheDocument();

  // Search box filters across both cron schedules and event triggers.
  await userEvent.type(screen.getByRole('searchbox', { name: 'Search automations' }), 'remarkable');
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
  expect(screen.getByRole('region', { name: 'Remarkable triggers' })).toBeInTheDocument();

  // Pipeline tab opens TriggerGraph with humanized match filters.
  await userEvent.click(pipelineTab);
  expect(pipelineTab).toHaveAttribute('aria-selected', 'true');
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /github\.pr\.checks_completed/ })).toBeInTheDocument();
  expect(canvas).toHaveTextContent('not dependabot');
  expect(within(canvas).getByTitle('author!=dependabot[bot]')).toHaveTextContent('not dependabot');
  expect(screen.queryByRole('link', { name: 'daily' })).toBeNull();
});

test('Event trigger modal rejects invalid max rounds or malformed match rules instead of silently dropping them', async () => {
  const puts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'agents') return Response.json({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
    if (url === 'workflows') return Response.json({ workflows: [] });
    if (init?.method === 'PUT') return puts.push(init.body), Response.json(s('nope'), { status: 201 });
    return Response.json({ automations: [] });
  }));

  render(<Automations rows={undefined} />);
  await userEvent.click(await screen.findByRole('button', { name: 'New automation' }));
  const dialog = screen.getByRole('dialog', { name: 'New automation' });
  await userEvent.selectOptions(within(dialog).getByLabelText('Trigger type'), 'event');
  await userEvent.type(within(dialog).getByLabelText('Max rounds (optional)'), 'abc');
  await userEvent.type(within(dialog).getByLabelText('Input'), 'Run');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Max rounds must be a positive whole number/);
  expect(puts).toHaveLength(0);

  await userEvent.clear(within(dialog).getByLabelText('Max rounds (optional)'));
  const matchInput = within(dialog).getByLabelText(/Match/i);
  await userEvent.clear(matchInput);
  await userEvent.type(matchInput, 'badentry');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/expected key=value/i);
  expect(puts).toHaveLength(0);

  // Submitting with empty input surfaces an inline validation message instead of silently doing nothing.
  await userEvent.clear(within(dialog).getByLabelText('Input'));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Enter an input prompt/i);
  expect(puts).toHaveLength(0);
});

test('Trigger graph renders safely when a trigger carries a non-ISO lastRun string', async () => {
  server([
    s('remarkable/auto-ingest', {
      agent: undefined,
      workflow: 'remarkable.ingest',
      times: undefined,
      nextRun: null,
      lastRun: 'f16ef67d-bc98-48fa-b146-1cb110492c71:2026-12-09T00:08:16.136Z',
      on: { event: 'remarkable.document.changed' },
      sessionKey: 'remarkable:{{id}}',
    }),
  ]);
  render(<Automations rows={undefined} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(await within(canvas).findByRole('button', { name: /remarkable\.document\.changed/ })).toBeInTheDocument();
  fireEvent.click(within(canvas).getByRole('button', { name: /Auto ingest/ }));
  expect(graph).toHaveTextContent('f16ef67d-bc98-48fa-b146-1cb110492c71:2026-12-09T00:08:16.136Z');
});

test('Trigger graph shows live status and supports inline editing while preserving dedupeKey, deadline, numeric filters, and roundKey', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-12T18:30:00Z'));
  const puts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      return Response.json(s('sdlc/ci-to-fix'), { status: 200 });
    }
    return Response.json({
      automations: [
        {
          id: 'sdlc/ci-to-fix',
          agent: 'quack',
          sessionKey: '{{linkedSession}}',
          dedupeKey: 'ci:{{fullRepo}}#{{number}}:{{headSha}}',
          deadline: '2026-12-31T00:00:00Z',
          whenBusy: 'queue',
          input: 'Fix CI failure',
          lastRun: '2026-12-12T18:15:00Z',
          nextRun: null,
          missedRuns: [],
          on: {
            event: 'github.pr.checks_completed',
            match: { conclusion: 'failure', attempt: 1 },
            notMatch: { author: 'dependabot[bot]' },
            when: { maxRounds: 3, roundKey: 'ci:{{fullRepo}}#{{number}}' },
          },
          rounds: [{ roundKey: 'ci:acme/widgets#42', count: 2, updated: '2026-12-12T18:15:00Z' }],
        },
      ],
    });
  }));

  render(<Automations rows={undefined} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  const nodeBtn = await within(canvas).findByRole('button', { name: /CI to fix/ });
  // Graph opens at full brightness with no dimmed nodes until a node is clicked.
  expect(nodeBtn.className).not.toContain('opacity-45');
  expect(nodeBtn).toHaveTextContent('15m ago');
  expect(nodeBtn).toHaveTextContent('2/3 rounds');
  fireEvent.click(nodeBtn);
  expect(graph).toHaveTextContent('ci:acme/widgets#42 (2/3)');
  const clearBtn = within(canvas).getByRole('button', { name: 'Clear selection' });
  expect(clearBtn.className).toContain('min-h-7');
  expect(clearBtn.className).toContain('px-2');

  await userEvent.click(within(graph).getByRole('button', { name: 'Edit trigger' }));
  const maxInput = within(graph).getByLabelText('Max rounds');
  await userEvent.clear(maxInput);
  await userEvent.type(maxInput, '5');
  await userEvent.selectOptions(within(graph).getByLabelText('When busy'), 'steer');
  await userEvent.click(within(graph).getByRole('button', { name: 'Save trigger' }));

  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]!.url).toBe('apps/automations/sdlc%2Fci-to-fix');
  expect(puts[0]!.body).toMatchObject({
    agent: 'quack',
    sessionKey: '{{linkedSession}}',
    dedupeKey: 'ci:{{fullRepo}}#{{number}}:{{headSha}}',
    deadline: '2026-12-31T00:00:00Z',
    whenBusy: 'steer',
    on: {
      event: 'github.pr.checks_completed',
      match: { conclusion: 'failure', attempt: 1 },
      notMatch: { author: 'dependabot[bot]' },
      when: { maxRounds: 5, roundKey: 'ci:{{fullRepo}}#{{number}}' },
    },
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
      return Response.json(items.find((x) => `apps/automations/${encodeURIComponent(x.id)}` === url));
    }
    return Response.json({ automations: items });
  }));

  render(<Automations rows={undefined} />);
  const pausedSection = await screen.findByRole('region', { name: 'Paused' });
  expect(within(pausedSection).getByText('paused')).toBeInTheDocument();
  expect(within(pausedSection).getByRole('link', { name: 'nightly' })).toBeInTheDocument();

  // Pause an active cron schedule via RowMenu.
  fireEvent.click(screen.getByRole('button', { name: 'More for morning' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for morning' })).getByRole('menuitem', { name: 'Pause' }));
  await vi.waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toEqual({ url: 'apps/automations/morning', body: { enabled: false } });

  // Resume a paused cron schedule via RowMenu.
  fireEvent.click(screen.getByRole('button', { name: 'More for nightly' }));
  fireEvent.click(within(screen.getByRole('menu', { name: 'More for nightly' })).getByRole('menuitem', { name: 'Resume' }));
  await vi.waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({ url: 'apps/automations/nightly', body: { enabled: true } });
});

test('History tab fetches /apps/automations/runs, links to session keys, filters by status, and loads more pages', async () => {
  const runUrls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      runUrls.push(url);
      const params = new URL(url, 'http://x').searchParams;
      if (params.get('status') === 'dropped') {
        return Response.json({
          runs: [{ automationId: 'morning', occurrence: '2026-11-24T08:00:00Z', status: 'dropped', at: '2026-11-24T08:00:01Z', sessionKey: 'briefing:morning', detail: 'session busy', durationMs: 42 }],
        });
      }
      if (params.get('pageToken') === 'tok2') {
        return Response.json({
          runs: [{ automationId: 'sdlc/review', occurrence: 'ev-2', status: 'missed', at: '2026-11-23T08:00:00Z', detail: 'missed deadline' }],
        });
      }
      return Response.json({
        runs: [{ automationId: 'morning', occurrence: '2026-11-24T09:00:00Z', status: 'fired', at: '2026-11-24T09:00:01Z', sessionKey: 'briefing:morning', durationMs: 125 }],
        nextPageToken: 'tok2',
      });
    }
    return Response.json({ automations: [s('morning', { cron: '0 9 * * *', times: undefined, sessionKey: 'briefing:morning' })] });
  }));

  render(<Automations rows={undefined} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'History' }));

  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText('fired')).toBeInTheDocument();
  expect(within(history).getByText('125ms')).toBeInTheDocument();
  const sessionLink = within(history).getByRole('link', { name: /briefing:morning/ });
  expect(sessionLink).toHaveAttribute('href', '#/s/briefing%3Amorning');

  // Pagination appends older runs.
  await userEvent.click(within(history).getByRole('button', { name: 'Load more' }));
  expect(await within(history).findByText('missed deadline')).toBeInTheDocument();

  // Status filter button reveals status chips and re-queries with status=dropped.
  await userEvent.click(within(history).getByRole('button', { name: 'Filter runs' }));
  await userEvent.click(within(history).getByRole('button', { name: 'Dropped' }));
  expect(await within(history).findByText('session busy')).toBeInTheDocument();
  expect(runUrls.some((u) => u.includes('status=dropped'))).toBe(true);
});

test('RunHistory never renders raw {{...}} title templates and links rows cleanly without raw session-key pills', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('apps/automations/runs')) {
      return Response.json({
        runs: [
          {
            automationId: 'sdlc/pr-review',
            occurrence: 'gh-1',
            status: 'fired',
            at: '2026-11-24T09:00:01Z',
            sessionKey: 'github:fagerbergj/quack#2816',
            durationMs: 4905,
          },
          {
            automationId: 'sdlc/pr-review',
            occurrence: 'gh-2',
            status: 'fired',
            at: '2026-11-24T08:00:01Z',
            sessionKey: 'github:fagerbergj/quack#2810',
            title: 'Review fagerbergj/quack#2810: Old PR',
            durationMs: 3100,
          },
        ],
      });
    }
    return Response.json({
      automations: [
        s('sdlc/pr-review', {
          times: undefined,
          nextRun: null,
          title: 'Review {{fullRepo}}#{{number}}: {{title}}',
          sessionKey: 'github:{{fullRepo}}#{{number}}',
          on: { event: 'github.pr.labeled' },
        }),
      ],
    });
  }));

  const rows = [
    { key: 'github:fagerbergj/quack#2816', agent: 'quack', title: 'Move design lint into sloplint', failures: [] },
  ] as unknown as Row[];
  render(<Automations rows={rows} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'History' }));

  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText(/Move design lint into sloplint/)).toBeInTheDocument();
  expect(within(history).getByText('Review fagerbergj/quack#2810: Old PR')).toBeInTheDocument();
  expect(within(history).queryByText(/\{\{fullRepo\}\}/)).toBeNull();
  expect(within(history).queryByText('github:fagerbergj/quack#2816')).toBeNull();
  const prLink = within(history).getByRole('link', { name: /Move design lint into sloplint/ });
  expect(prLink).toHaveAttribute('href', '#/s/github%3Afagerbergj%2Fquack%232816');
});

test('TriggerGraph renders desktop canvas (hidden sm:block) and mobile vertical pipeline cards (sm:hidden) that select into the inspector', async () => {
  server([
    s('sdlc/review-to-fix', {
      agent: 'quack',
      times: undefined,
      nextRun: null,
      on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' } },
      sessionKey: '{{linkedSession}}',
      input: 'Fix review findings',
    }),
  ]);
  render(<Automations rows={undefined} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'Pipeline (1)' }));
  const graph = await screen.findByRole('region', { name: 'Event trigger graph' });
  const canvas = within(graph).getByRole('region', { name: 'Trigger graph canvas' });
  expect(canvas.className).toContain('hidden');
  expect(canvas.className).toContain('sm:block');

  const mobileList = within(graph).getByRole('list', { name: 'Trigger pipelines' });
  expect(mobileList.className).toContain('sm:hidden');
  const cardBtn = within(mobileList).getByRole('button', { name: /Review to fix/ });
  expect(cardBtn).toHaveTextContent('PR review submitted');
  expect(cardBtn).toHaveTextContent('changes requested');
  expect(cardBtn).toHaveTextContent('Linked session');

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
      if (params.get('status') === 'dropped') {
        return Promise.resolve(Response.json({
          runs: [{ automationId: 'morning', occurrence: 'drop-1', status: 'dropped', at: '2026-11-24T08:00:01Z', detail: 'fresh dropped row' }],
        }));
      }
      if (params.get('pageToken') === 'tok2') {
        return new Promise<Response>((resolve) => { resolveLoadMore = resolve; });
      }
      return Promise.resolve(Response.json({
        runs: [{ automationId: 'morning', occurrence: 'fire-1', status: 'fired', at: '2026-11-24T09:00:01Z', detail: 'initial fired row' }],
        nextPageToken: 'tok2',
      }));
    }
    return Promise.resolve(Response.json({ automations: [s('morning', { cron: '0 9 * * *', times: undefined })] }));
  }));

  render(<Automations rows={undefined} />);
  const tabs = await screen.findByRole('tablist', { name: 'Automations view' });
  await userEvent.click(within(tabs).getByRole('tab', { name: 'History' }));

  const history = await screen.findByRole('region', { name: 'Run history' });
  expect(await within(history).findByText('initial fired row')).toBeInTheDocument();

  // Start Load more (stays pending), then immediately switch status filter to Dropped.
  await userEvent.click(within(history).getByRole('button', { name: 'Load more' }));
  await userEvent.click(within(history).getByRole('button', { name: 'Filter runs' }));
  await userEvent.click(within(history).getByRole('button', { name: 'Dropped' }));
  expect(await within(history).findByText('fresh dropped row')).toBeInTheDocument();

  // Now settle the stale Load more request; its rows must NOT be appended.
  await act(async () => {
    resolveLoadMore(Response.json({
      runs: [{ automationId: 'morning', occurrence: 'stale-2', status: 'fired', at: '2026-11-23T08:00:00Z', detail: 'stale page two row' }],
    }));
  });
  expect(within(history).queryByText('stale page two row')).toBeNull();
  expect(within(history).getByText('fresh dropped row')).toBeInTheDocument();
});

test('global Pause/Resume button and paused banner call /pause and /resume and reflect pause state', async () => {
  const posts: string[] = [];
  let paused = false;
  let pausedAt: string | null = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === 'apps/automations/pause') {
      posts.push(url);
      paused = true;
      pausedAt = '2026-11-24T10:00:00Z';
      return Response.json({ paused, pausedAt, reason: null });
    }
    if (init?.method === 'POST' && url === 'apps/automations/resume') {
      posts.push(url);
      paused = false;
      pausedAt = null;
      return Response.json({ paused, pausedAt, reason: null });
    }
    return Response.json({
      automations: [s('morning', { cron: '0 8 * * *', times: undefined })],
      paused,
      pausedAt,
      reason: null,
    });
  }));

  render(<Automations rows={undefined} />);
  await screen.findByRole('link', { name: 'morning' });

  // Initially active: Pause button visible, no paused banner.
  expect(screen.queryByRole('status', { name: 'Automations paused' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Pause automations' }));

  const banner = await screen.findByRole('status', { name: 'Automations paused' });
  expect(banner).toHaveTextContent("Automations paused — scheduled runs and event triggers won't fire until resumed");
  expect(screen.getByRole('button', { name: 'Resume automations' })).toBeInTheDocument();
  expect(posts).toEqual(['apps/automations/pause']);

  // Direct Resume button in banner calls /resume and hides banner.
  await userEvent.click(within(banner).getByRole('button', { name: 'Resume' }));
  await vi.waitFor(() => expect(screen.queryByRole('status', { name: 'Automations paused' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Pause automations' })).toBeInTheDocument();
  expect(posts).toEqual(['apps/automations/pause', 'apps/automations/resume']);
});

test('initially paused state shows reason in banner and header Resume automations button clears it', async () => {
  const posts: string[] = [];
  let paused = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === 'apps/automations/resume') {
      posts.push(url);
      paused = false;
      return Response.json({ paused: false, pausedAt: null, reason: null });
    }
    return Response.json({
      automations: [],
      paused,
      pausedAt: paused ? '2026-11-24T10:00:00Z' : null,
      reason: paused ? 'maintenance window' : null,
    });
  }));

  render(<Automations rows={undefined} />);
  const banner = await screen.findByRole('status', { name: 'Automations paused' });
  expect(banner).toHaveTextContent('maintenance window');
  await userEvent.click(screen.getByRole('button', { name: 'Resume automations' }));
  await vi.waitFor(() => expect(screen.queryByRole('status', { name: 'Automations paused' })).toBeNull());
  expect(posts).toEqual(['apps/automations/resume']);
});
