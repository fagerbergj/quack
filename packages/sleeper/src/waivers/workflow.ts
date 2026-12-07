import type { JsonValue } from '@earendil-works/chord/json';
import { arr, int, obj, opt, str } from '@earendil-works/pi-schema';
import { defineDoc, type JsonObject } from '@earendil-works/pi-durable';
import { defineWorkflow, type StepContext } from '@quack/workflows';
import { newsLink, subjectNews } from '../lineup/news.ts';
import { liveLeague } from '../snapshot.ts';
import type { LineupDeps } from '../lineup/workflow.ts';
import type { LineupInput } from '../lineup/facts.ts';
import { buildWaiversCard, type WaiverDecision } from './card.ts';
import { buildWaiverFacts, type Valued, type WaiverFacts } from './facts.ts';
import { waiversDeclaration, waiversInputs, waiversRubric } from './rubric.ts';
import { cardSteps } from '../job.ts';
import { CONTEXT_LEGEND, contextTail } from '../context.ts';
import { activityNote } from '../signals.ts';

export const WAIVERS_WORKFLOW = 'sleeper.waivers';

/** The facts the card was judged on, kept in the session beside the card. */
export const WAIVERS_FACTS_KIND = 'sleeper.waivers.facts';
export const WaiversFactsDoc = defineDoc<{ facts: JsonObject | null }>({ kind: WAIVERS_FACTS_KIND, version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ facts: null }), checkpointWhen: () => false });

/** The same wiring as the lineup job: the Sleeper API and an optional news source. */
export type WaiversDeps = LineupDeps;

const decisionSchema = obj({
  claims: arr(obj({ add: str(), drop: str(), bid: opt(int({ minimum: 0 })), why: str({ maxLength: 240 }) }, { open: true }), { maxItems: 6 }),
  passed: arr(obj({ playerId: str(), why: str({ maxLength: 160 }) }, { open: true })),
  summary: str({ maxLength: 400 }),
}, { open: true });

export const line = (p: Valued) => `${p.id} ${p.name} (${p.pos}, ${p.team ?? '-'}) proj ${p.proj}${p.ppg === undefined ? '' : `, season ${p.ppg}/g`}${p.inj ? `, ${p.inj}` : ''}${p.bye ? `, bye wk ${p.bye}` : ''}`;
const links = (f: WaiverFacts, id: string) => (f.news[id] ?? []).map((n) => ` ${newsLink(n)}`).join('');

export function factsPrompt(f: WaiverFacts): string {
  const faab = f.waiverType === 'faab';
  const mine = f.table.find((t) => t.mine)!;
  const teams = f.table.map((t) => {
    const habit = activityNote(f.activity?.[t.rosterId], 'waivers');
    return `${t.mine ? 'YOU ' : ''}${t.team}: ${faab ? `$${t.faabLeft} left` : `priority ${t.priority}`}; needs ${JSON.stringify(t.needs)}; bye holes ${JSON.stringify(t.byes)}${habit ? `; ${habit}` : ''}`;
  });
  const wide = new Set(f.widely);
  const free = Object.entries(f.buckets).map(([pos, ids]) => `${pos}\n${ids.map((id) => `  - ${line(f.free[id])}, owned ${f.free[id].owned ?? '?'}%, ${f.free[id].adds ?? 'no'} adds/24h${wide.has(id) ? ' [MARKED]' : ''}${links(f, id)}${contextTail(f.context, id)}`).join('\n')}`);
  const breakouts = (f.breakouts ?? []).filter((b) => f.free[b.playerId]).map((b) => `  - ${f.free[b.playerId].name} (${f.free[b.playerId].pos}, ${f.free[b.playerId].team}): ${b.reason}, ${b.pts} pts last wk`);
  const roster = Object.values(f.roster).sort((a, b) => a.role.localeCompare(b.role)).map((p) => `  - ${line(p)} [${p.role}]${links(f, p.id)}${contextTail(f.context, p.id)}`);
  return [
    `Week ${f.week}, ${f.team}. Waiver type: ${f.waiverType}${faab ? `, $${mine.faabLeft} left` : `, your priority ${f.myPriority} of ${f.teams}`}.`,
    `League competition:\n${teams.join('\n')}`,
    ...(f.depth?.length ? [`Free agents at or above your weakest starter's worth, by position: ${f.depth.join('; ')}`] : []),
    ...(breakouts.length ? [`Hidden usage breakouts on the wire (included in buckets below):\n${breakouts.join('\n')}`] : []),
    ...(f.context && Object.keys(f.context).length ? [CONTEXT_LEGEND] : []),
    `Free agents by position (ownership and adds are platform-wide):\n${free.join('\n')}`,
    `Your roster:\n${roster.join('\n')}`,
    ...(Object.values(f.news).some((n) => n.length) ? ['Linked news is dated. A newer report from a credible source beats the Sleeper designation, which lags; when they conflict, say which you followed.'] : []),
    `Rank your claims by id. Every [MARKED] player is a claim or goes in passed with a reason.${faab ? ' Give each bid as whole dollars.' : ' Give no bid: this league has none.'}`,
  ].join('\n\n');
}

/** Waivers job: facts, one model decision, a sealed card, then the judge's verdict on it. */
export function waiversWorkflow(deps: WaiversDeps) {
  const facts = async (c: StepContext, i: LineupInput, at: number) => {
    const f = (await buildWaiverFacts({ client: deps.client, market: deps.market, news: subjectNews(deps.news, c.api, deps.decisionModel, c.signal) }, await liveLeague(deps.client, i.league), i, at)) as unknown as JsonObject;
    await c.api.commit(async (tx) => { (await tx.doc(WaiversFactsDoc, c.api.conversationId)).facts = f; }, c.ctx);
    return f as unknown as WaiverFacts;
  };
  return defineWorkflow({
    name: WAIVERS_WORKFLOW,
    steps: cardSteps<WaiverFacts, WaiverDecision>(deps, { facts, schema: decisionSchema, prompt: factsPrompt, card: buildWaiversCard, rubric: waiversRubric, declaration: waiversDeclaration, inputs: waiversInputs }),
  });
}
