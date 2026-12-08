import { readFileSync } from 'node:fs';
import type { JsonValue } from '@earendil-works/chord/json';
import { arr, int, obj, str } from '@earendil-works/pi-schema';
import { defineWorkflow, type StepContext, type Step } from '@quack/workflows';
import { newsFor, newsLink, subjectNews } from '../lineup/news.ts';
import { liveLeague } from '../snapshot.ts';
import type { NewsItem } from '../lineup/facts.ts';
import type { LineupDeps } from '../lineup/workflow.ts';
import { cardsKind } from '../lineup/card.ts';
import { buildFinderCard, type FinderDecision } from './card.ts';
import { buildTradeFacts, dealable, type FinderInput, type Side, type TradeFacts } from './facts.ts';
import { tradeDeclaration, tradeInputs, tradeRubric } from './rubric.ts';
import { cardJudge } from '../job.ts';
import { contextTail, TRADE_LEGEND } from '../context.ts';
import { activityNote } from '../signals.ts';
import { line } from '../waivers/workflow.ts';

export const FINDER_WORKFLOW = 'sleeper.trade-finder';

/** The same wiring as the other jobs: the Sleeper API and an optional news source. */
export type TradeJobDeps = LineupDeps;
type News = Record<string, NewsItem[]>;

const finderSchema = obj({
  suggestions: arr(obj({ partner: int(), give: str(), get: str(), partner_need: str({ maxLength: 32 }), note: str({ maxLength: 350 }) }, { open: true }), { maxItems: 3 }),
  summary: str({ maxLength: 300 }),
}, { open: true });

const links = (news: News, id: string) => (news[id] ?? []).map((n) => ` ${newsLink(n)}`).join('');
const mover = (f: TradeFacts, id: string) => (f.movers?.[id] ? ` [${f.movers[id]}]` : '');
const roster = (f: TradeFacts, news: News) => Object.values(f.mine.players).sort((a, b) => a.role.localeCompare(b.role) || b.proj - a.proj).map((p) => `  - ${line(p)} [${p.role}]${mover(f, p.id)}${links(news, p.id)}${contextTail(f.context, p.id)}`).join('\n');
const standing = (s: Side, of: number, extra?: string) => `${s.team} (${s.record}, ${s.rank} of ${of}, ${s.stance}${extra ? `, ${extra}` : ''}); needs ${JSON.stringify(s.needs)}; bye holes ${JSON.stringify(s.byes)}`;
const header = (f: TradeFacts) => `Week ${f.week}, ${standing(f.mine, f.teams)}. The league has ${f.teams} teams and ${f.playoffTeams} playoff spots; market ranks are calibrated to this league.${f.tradeDeadline && f.week > f.tradeDeadline ? ` NOTE: Trade deadline was week ${f.tradeDeadline} and has passed.` : ''}`;

const NEWS_RULE = 'Linked news is dated. A newer report from a credible source beats the Sleeper designation, which lags; when they conflict, say which you followed.';

export function finderPrompt(f: TradeFacts, news: News): string {
  const partners = f.partners.map((p) => `[${p.rosterId}] ${standing(p, f.teams, activityNote(f.activity?.[p.rosterId], 'trades'))}\n  Surplus (the only players you may ask for):\n${p.surplus.map((id) => `    - ${line(p.players[id])}${mover(f, id)}${links(news, id)}${contextTail(f.context, id)}`).join('\n') || '    none'}`);
  return [
    header(f),
    ...(f.context && Object.keys(f.context).length ? [TRADE_LEGEND] : []),
    `Your roster; your surplus ids: ${JSON.stringify(f.mine.surplus)}:\n${roster(f, news)}`,
    `Partners:\n${partners.join('\n')}`,
    ...(Object.values(news).some((n) => n.length) ? [NEWS_RULE] : []),
    'Choose at most three deals, best first. Each trades one of your players (give) for one of that team\'s surplus players (get); name the team by its bracketed roster id. In `note`, cite the linked news for both players of the deal, or say none was found. With no fit, return none and say so.',
  ].join('\n\n');
}

const prior = <T>(c: StepContext, step: string) => c.prior[step] as unknown as T;

const at = (deps: TradeJobDeps, c: StepContext) => (deps.now ? deps.now() : c.api.now());

/** Trade finder: the partner table is code; news for every dealable player is searched once, before the model picks at most three deals. */
export function finderWorkflow(deps: TradeJobDeps) {
  const facts: Step = {
    name: 'facts',
    kind: 'code',
    run: async (c) => {
      if (deps.pinnedFactsFile) return JSON.parse(readFileSync(deps.pinnedFactsFile, 'utf8')) as JsonValue;
      const i = JSON.parse(String(c.input)) as FinderInput;
      return (await buildTradeFacts({ client: deps.client, market: deps.market }, await liveLeague(deps.client, i.league), i)) as unknown as JsonValue;
    },
  };
  const news: Step = { name: 'news', kind: 'code', run: async (c) => (await newsFor(subjectNews(deps.news, c.api, deps.decisionModel, c.signal), dealable(prior(c, 'facts')), at(deps, c))) as unknown as JsonValue };
  const judgeOf = cardJudge(tradeRubric, { declaration: tradeDeclaration, inputs: tradeInputs });
  const card: Step = {
    name: 'card',
    kind: 'judged',
    artifact: cardsKind,
    schema: finderSchema,
    prompt: (c) => finderPrompt(prior(c, 'facts'), prior(c, 'news')),
    card: (c, d) => buildFinderCard(prior(c, 'facts'), d as unknown as FinderDecision, prior(c, 'news')),
    judge: (c) => judgeOf(prior(c, 'facts')),
  };
  return defineWorkflow({ name: FINDER_WORKFLOW, steps: [facts, news, card] });
}
