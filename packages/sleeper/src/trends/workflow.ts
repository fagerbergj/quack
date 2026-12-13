import { arr, lit, obj, opt, str, union } from '@earendil-works/pi-schema';
import { defineWorkflow } from '@quack/workflows';
import { CONTEXT_LEGEND, contextTail } from '../context.ts';
import { newsLink, subjectNews } from '../lineup/news.ts';
import type { StoredSnapshot } from '../ports.ts';
import type { LineupDeps } from '../lineup/workflow.ts';
import { buildTrendsCard, KINDS, TEXT_MAX, when, type TrendsDecision } from './card.ts';
import { buildTrendsFacts, type SnapshotRef, type TrendsFacts } from './facts.ts';
import { trendsDeclaration, trendsInputs, trendsRubric } from './rubric.ts';
import { cardSteps } from '../job.ts';

export const TRENDS_WORKFLOW = 'sleeper.trends';

/** The lineup wiring plus the service's snapshots, which the diff reads: today's (taken if missing) and the history. */
export type TrendsDeps = LineupDeps & {
  snapshot: (league: string) => Promise<StoredSnapshot>;
  history: (league: string) => Promise<SnapshotRef[]>;
  snapshotOn: (league: string, date: string) => Promise<StoredSnapshot>;
};

const decisionSchema = obj({
  items: arr(
    obj({
      kind: union(KINDS.map((k) => lit(k))),
      playerId: opt(str()),
      newsUrl: opt(str()),
      source: opt(str({ maxLength: 60 })),
      text: str({ minLength: 1, maxLength: TEXT_MAX }),
    }, { open: true }),
    { maxItems: 12 },
  ),
  source_note: str({ maxLength: 300 }),
}, { open: true });

export function factsPrompt(f: TrendsFacts): string {
  const base = (id: string) => `${f.players[id].name} (${f.players[id].pos ?? '-'}, ${f.players[id].team ?? '-'})`;
  const ids = Object.keys(f.players);
  const mine = new Set(f.ownerRoster ?? []);
  // Two players can share name, position and team; an index keeps each lookup line unique.
  const who = (id: string) => (ids.filter((o) => base(o) === base(id)).length > 1 ? `${base(id)} #${ids.filter((o) => base(o) === base(id)).indexOf(id) + 1}` : base(id));
  const links = (id: string) => (f.news[id] ?? []).map((n) => `\n    - ${newsLink(n)}`).join('');
  const tail = (id: string) => contextTail(f.context, id);
  const movers = (f.rosterMovers ?? []).map((m) => `- [YOUR ROSTER] ${who(m.playerId)}: ${m.summary}${tail(m.playerId)}${links(m.playerId)}`);
  const breakouts = (f.breakouts ?? []).map((b) => `- ${who(b.playerId)}: ${b.reason}, ${b.pts} pts last wk${tail(b.playerId)}${links(b.playerId)}`);
  const changes = f.changes.map((c) => `- ${mine.has(c.playerId) ? '[YOUR ROSTER] ' : ''}${who(c.playerId)}: ${c.field} ${c.from ?? 'none'} -> ${c.to ?? 'none'}${tail(c.playerId)}${links(c.playerId)}`);
  const rising = f.trending.map((t) => `- ${who(t.playerId)}: ${t.adds} adds in 24h, unrostered${tail(t.playerId)}${links(t.playerId)}`);
  return [
    ...(f.context && Object.keys(f.context).length ? [CONTEXT_LEGEND] : []),
    ...(movers.length ? [`Your roster role & usage shifts:\n${movers.join('\n')}`] : []),
    ...(breakouts.length ? [`Hidden unrostered usage breakouts (not just Sleeper trending):\n${breakouts.join('\n')}`] : []),
    f.since ? `Sleeper changes between ${when(Date.parse(`${f.since}T12:00:00Z`))} and ${when(Date.parse(`${f.date}T12:00:00Z`))}, week ${f.week}:\n${changes.join('\n') || 'none'}` : 'This is the first snapshot, so there is nothing to compare with.',
    `Free agents rising on Sleeper (only report if usage or news explains why — never repeat a bare add count):\n${rising.join('\n') || 'none'}`,
    `Values for \`playerId\`:\n${ids.map((id) => `- ${who(id)}: ${id}`).join('\n') || 'none'}`,
    'Write one item per actionable finding (prioritize [YOUR ROSTER] shifts, hidden breakouts, and explained news). Set `playerId` from the values above and name the player in `text`, never an id. A news link goes in `newsUrl` with `source` naming the outlet, and the reporter when known; only use a link listed directly under that same player\'s bullet (never borrow another player\'s or teammate\'s link — omit `newsUrl` if that player has no link of their own). When a dated report conflicts with Sleeper\'s designation, the item says so and which one you followed. `source_note` states each conflict and the rule followed, or "No source conflicts."',
  ].join('\n\n');
}

/** Trends job: facts, one model step for prose, a sealed card, then the judge's verdict on it. */
export function trendsWorkflow(deps: TrendsDeps) {
  return defineWorkflow({
    name: TRENDS_WORKFLOW,
    steps: cardSteps<TrendsFacts, TrendsDecision>(deps, {
      facts: async (c, i, at) => buildTrendsFacts({ ...deps, news: subjectNews(deps.news, c.api, deps.decisionModel, c.signal) }, await deps.snapshot(i.league), i, at),
      schema: decisionSchema, prompt: factsPrompt, card: buildTrendsCard, rubric: trendsRubric, declaration: trendsDeclaration, inputs: trendsInputs,
    }),
  });
}
