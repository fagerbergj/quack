import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Session } from '../../api.ts';
import { rowOf } from '../../sessions.ts';
import { sess } from '../../test-harness.ts';
import { Sleeper } from './Sleeper.tsx';
import { addsOf } from './shapes.tsx';
import digest7 from './fixtures/7-digest.json';
import retro7 from './fixtures/7-retro.json';
import history8 from './fixtures/8-history.json';
import lineup8 from './fixtures/8-lineup.json';
import finder8 from './fixtures/8-trade-finder.json';
import trends8 from './fixtures/8-trends.json';
import waivers8 from './fixtures/8-waivers.json';

// Real sealed results from the league's own sessions; week 9's lineup is still running and has none yet.
const L = '1356407594683482112';
const SEALED: Record<string, object> = { '8:lineup': lineup8, '8:waivers': waivers8, '8:trade-finder': finder8, '8:trends': trends8, '8:history': history8, '7:digest': digest7, '7:retro': retro7 };
const key = (week: number, job: string) => `sleeper:${L}:${week}:${job}`;
const row = (week: number, job: string, running = false) => rowOf(sess(key(week, job), { agent: 'a', state: running ? 'running' : 'idle' }) as Session, false);
// A sealed fixture as the Sessions API lists it: dates as RFC 3339, and no verdict, which is the judge's.
const listed = (session: string, a: { sealedAt: number } & Record<string, unknown>) =>
  ({ session, kind: a.kind, version: a.version, hash: a.hash, content: a.content, sealedAt: new Date(a.sealedAt).toISOString(), summary: a.summary });
const ALL = [...Object.keys(SEALED).map((k) => row(Number(k.split(':')[0]), k.split(':')[1]!)), row(9, 'lineup', true)];
// Sunday Nov 1 15:00 UTC is "now"; these are the service's next runs (Eastern times in the comments).
const RUNS = [{ job: 'digest', at: '2026-11-03T06:15:00.000Z' }, { job: 'retro', at: '2026-11-03T06:15:00.000Z' }, { job: 'waivers', at: '2026-11-03T20:00:00.000Z' }, { job: 'trade-finder', at: '2026-11-04T10:00:00.000Z' }, { job: 'trends', at: '2026-11-02T09:30:00.000Z' }];
const NOW = () => Date.parse('2026-11-01T15:00:00Z');

let live: number | undefined;
const calls: Array<[string, RequestInit | undefined]> = [];
beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  live = 9;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    if (init?.method === 'POST') return new Response(JSON.stringify({ sessionKey: key(9, 'waivers') }));
    if (url === 'apps/sleeper/schedule') return new Response(JSON.stringify({ week: live, runs: RUNS }));
    if (url === 'apps/sleeper') return new Response(JSON.stringify({ league: L }));
    const m = /^sessions\/([^/?]+)\/artifacts\?/.exec(url);
    const session = m ? decodeURIComponent(m[1]!) : '';
    const sealed = SEALED[session.split(':').slice(2, 4).join(':')] as { sealedAt: number } | undefined;
    return new Response(JSON.stringify({ artifacts: sealed ? [listed(session, sealed)] : [] }));
  }));
});
afterEach(() => vi.unstubAllGlobals());

const page = (rows = ALL) => render(<Sleeper rows={rows} now={NOW} />);
const card = async (name: string) => within(await screen.findByRole('article', { name }));

test('a card shows as soon as its own read lands, while a slow session is still booting', async () => {
  const stub = vi.mocked(fetch);
  const real = stub.getMockImplementation()!;
  const urlOf = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);
  stub.mockImplementation((url, init) => (urlOf(url).includes(encodeURIComponent(':history')) ? new Promise<Response>(() => {}) : real(url, init)));
  page();
  expect(await screen.findByRole('article', { name: 'Week 8 waivers' })).toBeInTheDocument();
  expect(screen.queryByRole('article', { name: 'League history' })).toBeNull();
});

test('the current week is one scroll: the lineup, then each job\'s latest result, each header a closed toggle', async () => {
  page();
  expect(await screen.findByRole('heading', { name: 'Week 9' })).toBeInTheDocument();
  expect(await within(screen.getByRole('banner')).findByText('Substation Supremacy')).toBeInTheDocument();
  expect(await screen.findByText('Running now')).toBeInTheDocument();
  for (const name of ['Week 8 waivers', 'Week 8 trade finder', 'Week 8 scout', 'Week 7 recap', 'League history']) {
    const article = within(await screen.findByRole('article', { name }));
    expect(article.getByRole('heading', { level: 2 })).toContainElement(article.getByRole('button', { expanded: false }));
  }
  expect(screen.queryByRole('article', { name: 'Week 7 retro' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Open\b/ })).toBeNull();
  expect(screen.queryByText(/Open ›/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Later week' })).toBeDisabled();
  expect(document.body).not.toHaveTextContent(/\bcard\b|\bv\d+\b|version|sleeper\.cards|Waiver claims/i);
});

test("the current week's lineup shows the live card and when it locks", async () => {
  live = 8;
  page(ALL.filter((r) => !r.key.endsWith(':9:lineup')));
  const lineup = await card('Week 8 lineup');
  expect(lineup.getByText('Joe Burrow')).toBeInTheDocument();
  expect(lineup.getByText('Bench')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'This week' })).toHaveTextContent(/Lineup lock(s|ed)Sun/);
  expect(screen.getByLabelText('Today').closest('section')).toHaveTextContent('Sun');
});

test('waivers open to ranked claims, who to drop, why and the news', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Week 8 waivers' }));
  const w = await card('Week 8 waivers');
  expect(w.getByText('+ Pat Freiermuth')).toBeInTheDocument();
  expect(w.getAllByText(/− Jordyn Tyson/).length).toBeGreaterThan(0);
  expect(w.getByText('Rolling')).toBeInTheDocument();
  expect(within(w.getByText('Rolling').parentElement!).getByText('Priority 8 of 10')).toBeInTheDocument();
  expect(w.getByText(/Freiermuth sits wk 9 but starts wk 10/)).toBeInTheDocument();
  expect(w.getByText('52 more players checked')).toBeInTheDocument();
  expect(w.getByText('News (2)')).toBeInTheDocument();
  expect(w.getByRole('link', { name: 'Ask about this' })).toHaveAttribute('href', `#/s/${encodeURIComponent(key(8, 'waivers'))}`);
});

test('a trade finder with no deal is one quiet line that still opens', async () => {
  page();
  const t = await card('Week 8 trade finder');
  expect(t.getByRole('button', { name: 'Trade finder', expanded: false })).toBeInTheDocument();
  expect(t.getByText('No deals: no partner has a surplus player this team needs.')).toBeInTheDocument();
  expect(t.queryByRole('list')).toBeNull();
  await userEvent.click(t.getByRole('button', { name: 'Trade finder' }));
  expect(t.getByRole('button', { name: 'Week 8 trade finder', expanded: true })).toBeInTheDocument();
  expect(t.getByRole('link', { name: 'Ask about this' })).toBeInTheDocument();
});

test('the header is the toggle: it names the card, says whether it is open, and opens the full view', async () => {
  page();
  const w = await card('Week 8 waivers');
  const head = w.getByRole('button', { name: 'Week 8 waivers' });
  expect(head).toHaveAttribute('aria-expanded', 'false');
  expect(w.queryByRole('link', { name: 'Ask about this' })).toBeNull();
  await userEvent.click(head);
  expect(head).toHaveAttribute('aria-expanded', 'true');
  expect(w.getByText('Rolling')).toBeInTheDocument();
  expect(within(w.getByText('Rolling').parentElement!).getByText('Priority 8 of 10')).toBeInTheDocument();
  expect(w.getByRole('link', { name: 'Ask about this' })).toBeInTheDocument();
  await userEvent.click(head);
  expect(head).toHaveAttribute('aria-expanded', 'false');
});

test('each job closes to its own shape', async () => {
  page();
  const w = await card('Week 8 waivers');
  expect(w.getByText('Priority 8 of 10')).toBeInTheDocument();
  expect(w.getByText('+ Pat Freiermuth')).toBeInTheDocument();
  expect(w.getByText('9.2')).toHaveTextContent('9.2proj');
  expect(w.getByText(/− Jordyn Tyson/)).toHaveTextContent('− Jordyn TysonWRIR');
  expect(w.getByText('Rostered in 42% of leagues')).toBeInTheDocument();
  expect(w.getByText('52 more players checked')).toBeInTheDocument();
  const t = await card('Week 8 scout');
  expect(t.getByText('Lamar Jackson').closest('li')).toHaveTextContent('↓Lamar Jackson QBOut');
  expect(t.getByText('James Cook III').closest('li')).toHaveTextContent('?James Cook III RBQuestionable');
  expect(t.getByText('Wire & breakouts')).toBeInTheDocument();
  expect(t.getByText('Adds')).toBeInTheDocument();
  expect(t.getByText('Devin Singletary').closest('li')).toHaveTextContent('Devin Singletary RB563k adds');
  const h = await card('League history');
  expect(h.getByText('5 seasons')).toBeInTheDocument();
  expect(h.getAllByRole('img', { name: /week by week/ })).toHaveLength(5);
  expect(h.getByRole('img', { name: '2026 week by week: L L L W L W W' })).toBeInTheDocument();
});

test('a recap closes to its scoreline, other games and the standings with the playoff line', async () => {
  page();
  const r = await card('Week 7 recap');
  expect(r.getByText('7 weeks to the playoffs')).toBeInTheDocument();
  expect(r.queryByText(/projected/)).toBeNull();
  expect(r.getByText('Other games')).toBeInTheDocument();
  const ladder = within(r.getByRole('list', { name: 'Standings' }));
  const line = ladder.getByRole('separator', { name: 'Playoff line' });
  expect(line.previousElementSibling).toHaveTextContent('6Achane Magic3-4');
  expect(line.nextElementSibling).toHaveTextContent(/^7I Think/);
  expect(ladder.getAllByRole('listitem').find((li) => li.getAttribute('aria-current'))).toHaveTextContent('5Substation Supremacy3-4');
});

test('a preview labels every number as projected and puts your team first', async () => {
  SEALED['7:digest'] = { ...digest7, content: JSON.stringify({ ...JSON.parse(digest7.content), past: false }) };
  try {
    page();
    const p = await card('Week 7 preview');
    expect(p.getAllByText('projected')).toHaveLength(2);
    expect(p.getByText('Other games')).toBeInTheDocument();
    expect(p.getByText('Projected')).toBeInTheDocument();
    expect(p.getAllByText(/^\d+\.\d\d$/)[0]).toHaveTextContent('140.28');
    expect(p.getAllByText(/^\d+\.\d\d$/)[0]!.previousElementSibling).toHaveTextContent('Substation Supremacy');
  } finally {
    SEALED['7:digest'] = digest7;
  }
});

test('waiver adds are read from the trend text only when it states them', () => {
  expect(addsOf('Justice Hill leads with 134,316 adds in 24h')).toBe(134316);
  expect(addsOf('6130 Devin Singletary leads free-agent adds with 563K in 24h, held by no team')).toBe(563000);
  expect(addsOf('Adonai Mitchell surges with 434K adds')).toBe(434000);
  expect(addsOf('Tyler Allgeier is a likely play on 13287 Jeremiyah Love’s ankle')).toBeUndefined();
});

test('scout groups by kind, names the player and carries no player id', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Week 8 scout' }));
  const t = await card('Week 8 scout');
  expect(t.getByText('Injuries & practice')).toBeInTheDocument();
  expect(t.getByText('Wire & breakouts')).toBeInTheDocument();
  expect(t.getByText('Devin Singletary')).toBeInTheDocument();
  expect(t.getByText('Devin Singletary').parentElement).toHaveTextContent('RB NYG');
  expect(t.getByText(/Devin Singletary leads free-agent adds/)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/6130|4881|7547/);
  expect(t.getByText('Source notes')).toBeInTheDocument();
});

test('the recap opens to every game and the standings with the playoff line', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Week 7 recap' }));
  const r = await card('Week 7 recap');
  expect(r.getByText('140.28')).toBeInTheDocument();
  expect(r.getAllByText('Rice Cooker').length).toBeGreaterThan(0);
  expect(r.getByText('Standings')).toBeInTheDocument();
  expect(r.getByText('Top 6 make it')).toBeInTheDocument();
  expect(r.getByText('Final scores from Sleeper, week 7.')).toBeInTheDocument();
});

test('the retro still opens in a past week to figures, lineup and waiver misses and lessons', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Earlier week' }));
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Week 7 retro' }));
  const r = await card('Week 7 retro');
  expect(r.getByText('scored')).toBeInTheDocument();
  expect(r.getByText('Won')).toBeInTheDocument();
  expect(r.getByText('165.08')).toBeInTheDocument();
  expect(r.getByText('Jameson Williams over Justin Jefferson')).toBeInTheDocument();
  expect(r.getByText('Tampa Bay Buccaneers over New England Patriots')).toBeInTheDocument();
  expect(r.getAllByText('Not knowable').length).toBeGreaterThan(0);
  expect(r.getByText('Lessons')).toBeInTheDocument();
});

test('league history opens to every season with its record and draft', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'League history' }));
  const h = await card('League history');
  expect(h.getByText('In progress')).toBeInTheDocument();
  expect(h.getByText('2025')).toBeInTheDocument();
  expect(h.getByText(/Champion The Olave Garden/)).toBeInTheDocument();
  expect(h.getByText('Draft: 6 steals, 2 reaches')).toBeInTheDocument();
});

test('the week stepper goes back, and a past week shows only results that exist', async () => {
  page();
  await screen.findByRole('article', { name: 'Week 8 waivers' });
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  expect(screen.getByRole('heading', { name: 'Week 8' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Later week' })).toBeEnabled();
  await userEvent.click(screen.getByRole('button', { name: 'Later week' }));
  expect(screen.getByRole('heading', { name: 'Week 9' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  expect(screen.getByRole('button', { name: 'This week' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run a job' })).toBeNull();
  for (const name of ['Week 8 lineup', 'Week 8 waivers', 'Week 8 trade finder', 'Week 8 scout', 'League history']) expect(await screen.findByRole('article', { name })).toBeInTheDocument();
  expect(screen.queryByRole('article', { name: /Recap|Retro/ })).toBeNull();
  // Week 8 has no retro and its history row does not exist yet, so there is no result block.
  expect(screen.queryByRole('region', { name: 'Week 8 result' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  expect(screen.getByRole('button', { name: 'Earlier week' })).toBeDisabled();
});

test('a past week leads with how it ended, then its own results, each a closed toggle', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Earlier week' }));
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  const result = await screen.findByRole('region', { name: 'Week 7 result' });
  expect(result).toHaveTextContent('Won');
  expect(result).toHaveTextContent('140.28 to 99.68');
  expect(result).toHaveTextContent('Left 24.8 on the bench (best lineup 165.08)');
  expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['Week 7 recap', 'Week 7 retro']);
  await userEvent.click(screen.getByRole('button', { name: 'Week 7 retro' }));
  expect(await screen.findByText('Lessons')).toBeInTheDocument();
});

test('the result falls back to the history job when the week has no retro', async () => {
  page(ALL.filter((r) => !r.key.endsWith(':7:retro')));
  await userEvent.click(await screen.findByRole('button', { name: 'Earlier week' }));
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  const result = await screen.findByRole('region', { name: 'Week 7 result' });
  expect(result).toHaveTextContent(/(Won|Lost)\s*140.28 to 99.68/);
  expect(result).toHaveTextContent(/Left \d+(\.\d+)? on the bench/);
});

test('This week returns to the current week', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Earlier week' }));
  await userEvent.click(screen.getByRole('button', { name: 'This week' }));
  expect(await screen.findByRole('heading', { name: 'Week 9' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Later week' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Run a job' })).toBeInTheDocument();
});

test('Run a job lists every active job with its last result and starts one through the proxy route', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Run a job' }));
  const sheet = within(await screen.findByRole('dialog', { name: 'Run a job' }));
  // The running lineup is a link to its session, retro is retired; every other active row is one button.
  expect(sheet.getAllByRole('button', { name: /^Run / })).toHaveLength(5);
  expect(sheet.queryByRole('button', { name: 'Run Retro' })).toBeNull();
  expect(sheet.getByRole('link', { name: /^Lineup Running Open/ })).toHaveAttribute('href', `#/s/${encodeURIComponent(key(9, 'lineup'))}`);
  expect(sheet.getByRole('button', { name: 'Run Recap' })).toHaveAccessibleDescription(/Week 7 recap\s*Sun/);
  expect(sheet.getAllByText(/Next Tue 1:15 AM/)).toHaveLength(1);
  await userEvent.click(sheet.getByRole('button', { name: 'Run Waivers' }));
  expect(await sheet.findByRole('link', { name: /^Waivers Running Open/ })).toHaveAttribute('href', `#/s/${encodeURIComponent(key(9, 'waivers'))}`);
  expect(sheet.queryByRole('button', { name: 'Run Waivers' })).toBeNull();
  const posts = calls.filter(([, i]) => i?.method === 'POST');
  expect(posts.map(([u]) => u)).toEqual(['apps/sleeper/jobs/waivers/runs']);
  expect(posts[0]![1]?.headers).toBeUndefined();
});

test('a run shows Starting… and cannot start twice; a refused one shows the reason and runs again', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Run a job' }));
  let refuse!: (r: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((ok) => (refuse = ok)));
  await userEvent.click(screen.getByRole('button', { name: 'Run Scout' }));
  const row = screen.getByRole('button', { name: 'Run Scout' });
  expect(row).toBeDisabled();
  expect(row).toHaveAccessibleDescription('Starting…');
  refuse(new Response(JSON.stringify({ error: 'on-demand jobs are not configured' }), { status: 501 }));
  expect(await screen.findByRole('status')).toHaveTextContent('Could not start: on-demand jobs are not configured');
  expect(screen.getByRole('button', { name: 'Run Scout' })).toBeEnabled();
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('without a league the page says it is not set up', async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response('{}', { status: 501 }));
  page([]);
  expect(await screen.findByText('Sleeper is not set up on this server.')).toBeInTheDocument();
});

test('a league with no sessions invites the first run', async () => {
  live = undefined;
  page([]);
  expect(await screen.findByText('No results yet. Run a job from the menu.')).toBeInTheDocument();
});

test('the week strip lists the runs coming this week, grouped by time, and when the lineup locks', async () => {
  live = 8;
  page(ALL.filter((r) => !r.key.endsWith(':9:lineup')));
  const strip = await screen.findByRole('region', { name: 'This week' });
  expect(await within(strip).findByText('Recap and retro')).toBeInTheDocument();
  expect(within(strip).getByText('Waivers')).toBeInTheDocument();
  expect(within(strip).getByText('Trade finder')).toBeInTheDocument();
  expect(within(strip).queryByText(/Trends/)).toBeNull();
  // The lock comes from the lineup's artifact, which lands after the schedule.
  expect(await within(strip).findByText(/Lineup lock/)).toBeInTheDocument();
  expect(within(strip).getByRole('img', { name: 'Today' }).tagName.toLowerCase()).toBe('svg');
});

test('the week is a timeline: the duck faces right, runs sit at their time, the list is time-sorted with stable colors', async () => {
  live = 8;
  page(ALL.filter((r) => !r.key.endsWith(':9:lineup')));
  const strip = await screen.findByRole('region', { name: 'This week' });
  await within(strip).findByText(/Lineup lock/);
  expect(within(strip).getByRole('img', { name: 'Today' })).toHaveStyle({ transform: 'scaleX(-1)' });
  expect(strip.querySelector('[data-marker="lock"]')).not.toBeNull();
  const dots = [...strip.querySelectorAll<HTMLElement>('[data-marker="run"]')];
  const lefts = dots.map((d) => parseFloat(d.style.left));
  expect(lefts).toHaveLength(3);
  expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
  // Tue 1:15 AM is next week's Tuesday: past the first day, not in today's column.
  expect(lefts[0]).toBeGreaterThan(100 / 7);
  const rows = within(strip).getAllByRole('listitem').map((li) => li.textContent);
  expect(rows[0]).toMatch(/Lineup lock.*Sun/);
  expect(rows.slice(1).map((r) => r!.replace(/.*(Tue|Wed).*/, '$1'))).toEqual(['Tue', 'Tue', 'Wed']);
  const tone = (name: string) => within(strip).getByText(name).previousElementSibling!.className.match(/bg-\w+/)![0];
  expect(tone('Waivers')).toBe('bg-warning');
  expect(tone('Trade finder')).toBe('bg-success');
});

test('a past week rows say what each result is, not just the week again', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Earlier week' }));
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  const recap = await card('Week 7 recap');
  expect(recap.getByText('League recap')).toBeInTheDocument();
  expect((await card('Week 7 retro')).getByText('Your lineup calls, looked back on')).toBeInTheDocument();
});

test('results read from the Sessions API carry no verdict: no tick, no failed-checks line, no minor notes', async () => {
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Week 8 scout' }));
  await card('Week 8 scout');
  expect(screen.queryAllByRole('img', { name: 'Double-checked' })).toEqual([]);
  expect(screen.queryByText("Didn't pass its checks")).toBeNull();
  expect(document.body).not.toHaveTextContent(/\d+ minor notes?/);
});

test("Sleeper's live week is current even when only an earlier week has sessions", async () => {
  page(ALL.filter((r) => !r.key.includes(':9:')));
  expect(await screen.findByRole('heading', { name: 'Week 9' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Later week' })).toBeDisabled();
  expect(await screen.findByText('No lineup yet this week')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Run a job' }));
  expect(screen.getByRole('button', { name: 'Run Lineup' })).toBeEnabled();
});

test('a week with no sessions says there is nothing from it', async () => {
  page(ALL.filter((r) => !r.key.includes(':7:') && !r.key.includes(':9:')).filter((r) => !r.key.includes(':8:')).concat(row(6, 'digest')));
  await screen.findByRole('heading', { name: 'Week 9' });
  await userEvent.click(screen.getByRole('button', { name: 'Earlier week' }));
  expect(await screen.findByText('Nothing from this week.')).toBeInTheDocument();
});

test('trend prose keeps years but loses player ids', async () => {
  const t = JSON.parse(trends8.content);
  t.items[0].text = '4881 Lamar Jackson is out; the 2026 draft class has no 5000 yard rushers and Brees is headed to the 2026 Pro Bowl.';
  SEALED['8:trends'] = { ...trends8, content: JSON.stringify(t) };
  page();
  await userEvent.click(await screen.findByRole('button', { name: 'Week 8 scout' }));
  const card = await screen.findByRole('article', { name: 'Week 8 scout' });
  expect(card).toHaveTextContent('the 2026 draft class has no 5000 yard rushers and Brees is headed to the 2026 Pro Bowl');
  expect(card).not.toHaveTextContent('4881');
  SEALED['8:trends'] = trends8;
});

test('a lineup card with signals shows posture, ROS rank, snap trend, weather and splits active calls above steady starters', async () => {
  const c = JSON.parse(lineup8.content);
  c.posture = { label: 'underdog', margin: -12.4 };
  c.starters[0].market_rank = 'QB4';
  c.starters[0].weather = 'wind 20mph rain';
  c.starters[0].snap_trend = '60%→88%';
  SEALED['8:lineup'] = { ...lineup8, content: JSON.stringify(c) };
  try {
    live = 8;
    page(ALL.filter((r) => !r.key.endsWith(':9:lineup')));
    const lineup = await card('Week 8 lineup');
    expect(lineup.getByText('Underdog −12.4')).toBeInTheDocument();
    expect(lineup.getByText('Ceiling')).toBeInTheDocument();
    expect(lineup.getByText('ROS QB4')).toBeInTheDocument();
    expect(lineup.getByText('Snaps 60%→88%')).toBeInTheDocument();
    expect(lineup.getByText('Wind 20mph rain')).toBeInTheDocument();
    expect(lineup.getByText('Calls & alerts')).toBeInTheDocument();
    expect(lineup.getByText('Steady starters')).toBeInTheDocument();
  } finally {
    SEALED['8:lineup'] = lineup8;
  }
});

test('a run past the end of the week track is labelled Next, so it is not read as today', async () => {
  live = 8;
  // Now is Sun 10:00 AM ET; the track runs to next Sun midnight, so Sun 9:00 AM next week falls past it.
  RUNS.push({ job: 'history', at: '2026-11-08T14:00:00.000Z' });
  try {
    page(ALL.filter((r) => !r.key.endsWith(':9:lineup')));
    const strip = await screen.findByRole('region', { name: 'This week' });
    const row = (await within(strip).findByText('League history')).closest('li')!;
    expect(row).toHaveTextContent(/Next Sun/);
    expect(within(strip).getByText('Trade finder').closest('li')).not.toHaveTextContent(/Next/);
  } finally {
    RUNS.pop();
  }
});

test('the week picker jumps straight to any available week and back to the current week', async () => {
  page();
  await screen.findByRole('article', { name: 'Week 8 waivers' });
  const select = screen.getByRole('combobox', { name: 'Select week' });
  const heading = screen.getByRole('heading', { name: 'Week 9' });
  expect(heading.className).toContain('whitespace-nowrap');
  expect(heading.parentElement).not.toContainElement(select);
  expect(select).toHaveValue('9');
  await userEvent.selectOptions(select, '7');
  expect(screen.getByRole('heading', { name: 'Week 7' })).toBeInTheDocument();
  expect(await screen.findByRole('region', { name: 'Week 7 result' })).toBeInTheDocument();
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Select week' }), '9');
  expect(screen.getByRole('heading', { name: 'Week 9' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Run a job' })).toBeInTheDocument();
});

test('the section jump bar shows only sections present on the viewed week and scrolls smoothly to their anchors', async () => {
  const scrolled: string[] = [];
  const orig = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: Element) { scrolled.push(this.id); } });
  try {
    page();
    await screen.findByRole('article', { name: 'League history' });
    const nav = screen.getByRole('navigation', { name: 'Jump to section' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual(['Start/Sit', 'Waivers', 'Trades', 'Trends', 'Recap', 'History']);
    await userEvent.click(within(nav).getByRole('button', { name: 'Waivers' }));
    expect(scrolled).toEqual(['sleeper-waivers']);

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Select week' }), '7');
    await screen.findByRole('article', { name: 'Week 7 retro' });
    const pastNav = screen.getByRole('navigation', { name: 'Jump to section' });
    expect(within(pastNav).getAllByRole('button').map((b) => b.textContent)).toEqual(['Recap', 'Retro']);
  } finally {
    if (orig) Object.defineProperty(Element.prototype, 'scrollIntoView', orig);
    else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
});

test('active-week waiver, trade and lineup start/sit decisions toggle acted/skipped and persist in localStorage', async () => {
  const lineup = JSON.parse(lineup8.content);
  lineup.starters[0].action = 'start';
  lineup.starters[0].replaces = { id: '999', name: 'Backup QB', pos: 'QB', team: 'CIN', inj: null };
  const trades = {
    ...JSON.parse(finder8.content),
    summary: 'One deal worth sending.',
    suggestions: [{ partner: { team: 'Rice Cooker' }, give: { name: 'Keenan Allen' }, get: { name: 'DeVonta Smith' }, note: 'Mutual positional need.' }],
  };
  SEALED['8:lineup'] = { ...lineup8, content: JSON.stringify(lineup) };
  SEALED['8:trade-finder'] = { ...finder8, content: JSON.stringify(trades) };
  try {
    live = 8;
    const activeRows = ALL.filter((r) => !r.key.endsWith(':9:lineup'));
    const first = page(activeRows);

    // Lineup START recommendation toggles Acted ✓; unchanged/locked rows have no toggle.
    const lineupCard = await card('Week 8 lineup');
    const qbGroup = within(lineupCard.getByRole('group', { name: 'Decision for QB Joe Burrow' }));
    expect(lineupCard.queryByRole('group', { name: /Bucky Irving/ })).toBeNull();
    await userEvent.click(qbGroup.getByRole('button', { name: 'Mark acted' }));
    expect(qbGroup.getByRole('button', { name: 'Acted ✓' })).toHaveAttribute('aria-pressed', 'true');

    // Waivers top claim (closed) toggles Skip -> Skipped and stays synced when opened.
    const waiversCard = await card('Week 8 waivers');
    const topGroup = within(waiversCard.getByRole('group', { name: 'Decision for Pat Freiermuth' }));
    await userEvent.click(topGroup.getByRole('button', { name: 'Skip' }));
    expect(topGroup.getByRole('button', { name: 'Skipped' })).toHaveAttribute('aria-pressed', 'true');

    // Trade proposal toggles Acted ✓.
    const tradesCard = await card('Week 8 trade finder');
    const dealGroup = within(tradesCard.getByRole('group', { name: 'Decision for Rice Cooker: Keenan Allen for DeVonta Smith' }));
    await userEvent.click(dealGroup.getByRole('button', { name: 'Mark acted' }));
    expect(dealGroup.getByRole('button', { name: 'Acted ✓' })).toHaveAttribute('aria-pressed', 'true');

    // Persists across remount via localStorage keyed by (season, week, itemKey).
    first.unmount();
    page(activeRows);
    const reloadedLineup = await card('Week 8 lineup');
    expect(within(reloadedLineup.getByRole('group', { name: 'Decision for QB Joe Burrow' })).getByRole('button', { name: 'Acted ✓' })).toHaveAttribute('aria-pressed', 'true');
    const reloadedWaivers = await card('Week 8 waivers');
    expect(within(reloadedWaivers.getByRole('group', { name: 'Decision for Pat Freiermuth' })).getByRole('button', { name: 'Skipped' })).toHaveAttribute('aria-pressed', 'true');

    // Past weeks do not render active decision toggles.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Select week' }), '7');
    await screen.findByRole('article', { name: 'Week 7 recap' });
    expect(screen.queryByRole('button', { name: /Mark acted|Acted ✓|Skip/ })).toBeNull();
  } finally {
    SEALED['8:lineup'] = lineup8;
    SEALED['8:trade-finder'] = finder8;
  }
});

test('decision toggles wait for pending history to avoid switching season buckets, and fall back to UTC year when no history session exists', async () => {
  const jan2027 = () => Date.parse('2027-01-15T15:00:00Z');
  const stub = vi.mocked(fetch);
  const real = stub.getMockImplementation()!;
  const urlOf = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);
  let resolveHistory!: (r: Response) => void;
  stub.mockImplementation((url, init) => (
    urlOf(url).includes(encodeURIComponent(':history'))
      ? new Promise<Response>((ok) => { resolveHistory = ok; })
      : real(url, init)
  ));

  const first = render(<Sleeper rows={ALL} now={jan2027} />);
  const waivers = await card('Week 8 waivers');
  expect(waivers.queryByRole('group', { name: /Decision for/ })).toBeNull();

  resolveHistory(new Response(JSON.stringify({ artifacts: [listed(key(8, 'history'), history8)] })));
  const group = within(await waivers.findByRole('group', { name: 'Decision for Pat Freiermuth' }));
  await userEvent.click(group.getByRole('button', { name: 'Mark acted' }));
  expect(group.getByRole('button', { name: 'Acted ✓' })).toHaveAttribute('aria-pressed', 'true');
  expect(window.localStorage.getItem('quack:sleeper:decisions:2026:w8')).toBe(JSON.stringify({ 'waivers:7600': 'acted' }));
  expect(window.localStorage.getItem('quack:sleeper:decisions:2027:w8')).toBeNull();
  first.unmount();

  // With no history session at all, toggles render immediately using the UTC-year fallback.
  window.localStorage.clear();
  stub.mockImplementation(real);
  render(<Sleeper rows={ALL.filter((r) => !r.key.endsWith(':history'))} now={jan2027} />);
  const fallbackWaivers = await card('Week 8 waivers');
  const fallbackGroup = within(await fallbackWaivers.findByRole('group', { name: 'Decision for Pat Freiermuth' }));
  await userEvent.click(fallbackGroup.getByRole('button', { name: 'Skip' }));
  expect(window.localStorage.getItem('quack:sleeper:decisions:2027:w8')).toBe(JSON.stringify({ 'waivers:7600': 'skipped' }));
});
