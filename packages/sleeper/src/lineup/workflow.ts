import { arr, obj, str } from '@earendil-works/pi-schema';
import type { DecisionModelRef } from '@quack/judge';
import { defineWorkflow } from '@quack/workflows';
import { newsLink, subjectNews } from '../news.ts';
import type { SleeperClient } from '../client.ts';
import { liveLeague } from '../snapshot.ts';
import { buildCard, type Decision } from './card.ts';
import { buildFacts, closeCalls, type Facts, type FactsDeps, type PlayerFact } from './facts.ts';
import { lineupDeclaration, lineupInputs, lineupRubric } from './rubric.ts';
import { cardSteps } from '../job.ts';
import { CONTEXT_LEGEND, contextTail } from '../context.ts';

export const LINEUP_WORKFLOW = 'sleeper.lineup';

export type LineupDeps = {
  client: SleeperClient;
  news?: FactsDeps['news'];
  market?: FactsDeps['market'];
  now?: () => number;
  pinnedFactsFile?: string;
  /** A decision model such as Clef, asked the judge's local questions first. */
  decisionModel?: DecisionModelRef;
};

const decisionSchema = obj({
  slots: arr(obj({ slot: str(), playerId: str(), why: str({ maxLength: 240 }) }, { open: true })),
}, { open: true });

const line = (p: PlayerFact) => {
  const g = p.game ? `${p.game.home ? 'vs' : 'at'} ${p.game.opponent}, kickoff ${p.game.kickoff ?? 'unknown'}` : 'no game';
  return `${p.id} ${p.name} (${p.pos}, ${p.team ?? '-'}) proj ${p.proj}${p.inj ? `, ${p.inj}` : ''}, ${g}`;
};

export function factsPrompt(f: Facts): string {
  const now = (s: string) => (f.current[s] ? line(f.players[f.current[s]!]) : 'empty');
  const open = f.open.map((s) => `${s} (now ${now(s)})\n${f.candidates[s].map((id) => `  - ${line(f.players[id])}${(f.news[id] ?? []).map((n) => ` ${newsLink(n)}`).join('')}`).join('\n')}`);
  const locked = f.slots.filter((s) => !f.open.includes(s)).map((s) => `${s}: ${now(s)}`);
  const base = f.baseline.map((b) => `${b.slot}: ${b.name} ${b.proj}${contextTail(f.context, b.id)}`);
  const starting = new Set(f.baseline.map((b) => b.id));
  const bench = closeCalls(f).filter((p) => !starting.has(p.id) && f.context?.[p.id]).map((p) => `${p.name} ${p.proj}${contextTail(f.context, p.id)}`);
  const posture = f.posture
    ? f.posture.label === 'favorite' ? `Matchup posture: favorite by ${f.posture.margin} pts (favor high-snap floor over boom-or-bust).`
      : f.posture.label === 'underdog' ? `Matchup posture: underdog by ${Math.abs(f.posture.margin)} pts (favor ceiling and target/air-yard upside over low-ceiling floor).`
      : `Matchup posture: even (${f.posture.margin >= 0 ? '+' : ''}${f.posture.margin} pts).`
    : undefined;
  const wx = Object.entries(f.weather ?? {}).map(([id, alert]) => `${f.players[id]?.name ?? id}: ${alert}`);
  return [
    `Week ${f.week}, ${f.team} (${f.record}) against ${f.opponent ?? 'a bye'}.`,
    ...(posture ? [posture] : []),
    ...(wx.length ? [`Outdoor weather alerts (downgrade passing/kicking, upgrade rushing):\n${wx.join('\n')}`] : []),
    ...(f.context && Object.keys(f.context).length ? [CONTEXT_LEGEND] : []),
    `Sleeper projection-only lineup (reference only — NOT an authority; override whenever usage trend, consensus market rank, weather, or beat news disagrees):\n${base.join('\n')}`,
    ...(bench.length ? [`Context for the other close calls:\n${bench.join('\n')}`] : []),
    `Locked slots, final this week:\n${locked.join('\n') || 'none'}`,
    `Open slots with the players who can fill them:\n${open.join('\n')}`,
    ...(Object.values(f.news).some((n) => n.length) ? ['Linked news is dated. A newer report from a credible source (the team, the league or a named beat reporter) beats the Sleeper designation, which lags; when they conflict, say which you followed.'] : []),
    'Decide every open slot, FLEX included, by player id. Never cite "matches projection baseline" as your reason; `why` names the usage, market rank, weather, matchup, or news signal that decided the slot.',
  ].join('\n\n');
}

/** Lineup job: facts, one model decision, a sealed card, then the judge's verdict on it. */
export function lineupWorkflow(deps: LineupDeps) {
  return defineWorkflow({
    name: LINEUP_WORKFLOW,
    steps: cardSteps<Facts, Decision>(deps, {
      facts: async (c, i, at) => buildFacts({ client: deps.client, market: deps.market, news: subjectNews(deps.news, c.api, deps.decisionModel, c.signal) }, await liveLeague(deps.client, i.league), i, at),
      // Without a news source no row carries news, so the news check has no item and is not scored.
      schema: decisionSchema, prompt: factsPrompt, card: buildCard, rubric: lineupRubric, declaration: lineupDeclaration, inputs: lineupInputs,
    }),
  });
}
