import { appEndpoint } from '@quack/sdk';
import { appGet, depsFromEnv, tryAppEndpoint } from '../deps.ts';
import { trendsWorkflow, TRENDS_WORKFLOW, type TrendsDeps } from './workflow.ts';

export { buildTrendsCard, type TrendsCard } from './card.ts';
export { buildTrendsFacts, diffSnapshots, type TrendsFacts } from './facts.ts';
export { registerTrendsSchedules, startTrends, trendsKey, TRENDS_AGENT } from './jobs.ts';
export { trendsDeclaration, trendsInputs, trendsInputsOf, trendsRubric } from './rubric.ts';
export { trendsWorkflow, TRENDS_WORKFLOW, type TrendsDeps } from './workflow.ts';

/** Every snapshot of a league, newest first, following the service's pages of 1000. */
export async function snapshotHistory(get: (path: string) => Promise<any>, path: string): Promise<Array<{ date: string; takenAt: string }>> {
  const all: Array<{ date: string; takenAt: string }> = [];
  for (let token = ''; ;) {
    const page = await get(`${path}?${new URLSearchParams({ pageSize: '1000', ...(token && { pageToken: token }) })}`);
    all.push(...page.snapshots);
    if (!page.nextPageToken) return all;
    token = page.nextPageToken;
  }
}

/** The trends workflow wired to the Sleeper API and the service half named in the environment, judged with the agent's decision model. */
export function trendsFromEnv(env: Record<string, string | undefined> = process.env, config?: { decisionModel?: TrendsDeps['decisionModel'] }) {
  const primed = tryAppEndpoint();
  const get = appGet();
  const path = (league: string) => `/leagues/${encodeURIComponent(league)}/snapshots`;
  const deps: TrendsDeps = {
    ...depsFromEnv(env),
    decisionModel: config?.decisionModel,
    snapshot: async (league) => {
      const { url, token } = primed ?? appEndpoint('sleeper');
      const res = await fetch(`${url}${path(league)}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`sleeper service: snapshot for ${league} returned ${res.status}`);
      return res.json();
    },
    history: (league) => snapshotHistory(get, path(league)),
    snapshotOn: (league, date) => get(`${path(league)}/${date}`),
  };
  return trendsWorkflow(deps);
}
