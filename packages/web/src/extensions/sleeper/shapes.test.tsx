import { render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
// The app loads shapes through the extension index; importing it first here would enter the cycle from the wrong end.
import '../index.ts';
import { metas, SHAPES } from './shapes.tsx';
import digest7 from './fixtures/7-digest.json';
import retro7 from './fixtures/7-retro.json';
import history8 from './fixtures/8-history.json';
import trends8 from './fixtures/8-trends.json';
import waivers8 from './fixtures/8-waivers.json';

type Card = Record<string, unknown>;
type RetroCard = Card & { opp: unknown; won: boolean; bye?: boolean; summary: string };
type TrendItem = Card & { kind: string; text: string; player: { name: string; pos: string | null } };
type TrendsCard = Card & { items: TrendItem[] };
type WaiversCard = Card & {
  waiver_type?: string;
  my_priority?: number | null;
  faab_left?: number;
  candidates: Array<Card & { drop: { role: string }; size?: { kind: string; bid: number; left: number; pct: number } }>;
};
type DigestCard = Card & { games: Array<{ mine: boolean }>; playoff_line: { standings: Array<{ in_playoff_line: boolean }> } };
type HistoryCard = Card & { seasons: Array<{ weeks: Array<{ result: string | null }> }> };

const card = <T extends Card = Card>(f: { content: string }, edit: (c: T) => void = () => {}): T => {
  const c = JSON.parse(f.content) as T;
  edit(c);
  return c;
};

test('a retro whose matchup had no second roster states no opponent score and no result', () => {
  render(<SHAPES.retro c={card<RetroCard>(retro7, (c) => ((c.opp = null), (c.won = false)))} />);
  expect(screen.queryByText(/to 0/)).toBeNull();
  expect(screen.queryByText(/WON|LOST/)).toBeNull();
  expect(screen.getByText(/^vs I Think/)).toBeInTheDocument();
});

test('a bye-week retro is its summary alone', () => {
  render(<SHAPES.retro c={card<RetroCard>(retro7, (c) => ((c.bye = true), (c.summary = 'Bye week, nothing started.')))} />);
  expect(screen.getByText('Bye week, nothing started.')).toBeInTheDocument();
  expect(screen.queryByRole('img')).toBeNull();
});

const waiverItems = (c: TrendsCard) => c.items.filter((i) => i.kind === 'waiver');

test('waiver adds rank by count, largest bar first', () => {
  // Reversed, so the feed order is ascending and only a sort puts the largest first.
  render(<SHAPES.trends c={card<TrendsCard>(trends8, (c) => void c.items.reverse())} />);
  const counts = within(screen.getByText('Adds').closest('section')!).getAllByRole('listitem').map((li) => li.lastElementChild!.textContent!);
  const value = (s: string) => Number.parseFloat(s) * (s.includes('M') ? 1e6 : s.includes('k') ? 1e3 : 1);
  expect(counts.length).toBeGreaterThan(1);
  expect(counts.map(value)).toEqual(counts.map(value).toSorted((a, b) => b - a));
});

test('one waiver item without a count turns the group to chips, never a bar with a guessed number', () => {
  render(<SHAPES.trends c={card<TrendsCard>(trends8, (c) => void (waiverItems(c)[0].text = 'Rising fast in the league.'))} />);
  expect(screen.getByText('Wire & breakouts')).toBeInTheDocument();
  expect(screen.queryByText('Adds')).toBeNull();
});

test('a trend kind the labels do not know reads as a sentence, and a player with no position gets no empty tag', () => {
  render(<SHAPES.trends c={card<TrendsCard>(trends8, (c) => ((c.items[0].kind = 'alert'), (c.items[0].player.pos = null)))} />);
  expect(screen.getByText('Alert')).toBeInTheDocument();
  const chip = screen.getByText(c0Name()).closest('li')!;
  expect(chip.querySelector('.font-mono')).toBeNull();
});
const c0Name = () => (JSON.parse(trends8.content) as TrendsCard).items[0].player.name;

test('the drop line names the role as the opened card does', () => {
  render(<SHAPES.waivers c={card<WaiversCard>(waivers8, (c) => void (c.candidates[0].drop.role = 'bench'))} />);
  expect(screen.getByText('Bench')).toBeInTheDocument();
});

test('a digest with no game of yours lists every game and no scoreline', () => {
  render(<SHAPES.digest c={card<DigestCard>(digest7, (c) => c.games.forEach((g) => (g.mine = false)))} />);
  expect(screen.queryByText('vs')).toBeNull();
  expect(within(screen.getByText('Other games').closest('section')!).getAllByRole('listitem')).toHaveLength(5);
});

test('standings with no team inside the playoff line draw no line', () => {
  render(<SHAPES.digest c={card<DigestCard>(digest7, (c) => c.playoff_line.standings.forEach((s) => (s.in_playoff_line = false)))} />);
  expect(screen.queryByRole('separator', { name: 'Playoff line' })).toBeNull();
});

test('a waiver claim renders breakout, ROS rank, snap trend and playoff schedule badges when present', () => {
  render(<SHAPES.waivers c={card<WaiversCard>(waivers8, (c) => Object.assign(c.candidates[0], { breakout: true, market_rank: 'TE13', snap_trend: '67%→84%', playoff_sched: 'Playoffs easy #25' }))} />);
  expect(screen.getByText('Breakout')).toBeInTheDocument();
  expect(screen.getByText('ROS TE13')).toBeInTheDocument();
  expect(screen.getByText('Snaps 67%→84%')).toBeInTheDocument();
  expect(screen.getByText('Playoffs easy #25')).toBeInTheDocument();
});

test('a FAAB waiver shape shows remaining budget in meta and candidate bid on the claim', () => {
  const c = card<WaiversCard>(waivers8, (x) => {
    x.waiver_type = 'faab';
    x.my_priority = null;
    x.faab_left = 65;
    x.candidates[0].size = { kind: 'faab', bid: 18, left: 65, pct: 28 };
  });
  expect(metas.waivers(c)).toBe('$65 FAAB left');
  render(<SHAPES.waivers c={c} />);
  expect(screen.getByText('$18 FAAB (28%)')).toBeInTheDocument();
});

test('a week with no result is marked in the season strip label, so the count matches the cells', () => {
  render(<SHAPES.history c={card<HistoryCard>(history8, (c) => void (c.seasons[0].weeks[1].result = null))} />);
  expect(screen.getByRole('img', { name: /week by week: L – L W/ })).toBeInTheDocument();
});
