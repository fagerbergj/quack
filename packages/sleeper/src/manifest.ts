import type { ExtensionManifest } from '@quack/sdk';
import type { Workflow } from '@quack/workflows';
import { sleeperApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { runJob } from './action.ts';
import { withChat } from './chat.ts';
import { HISTORY_WORKFLOW, historyFromEnv } from './history/index.ts';
import { LINEUP_WORKFLOW, lineupFromEnv } from './lineup/index.ts';
import { cardsKind } from './lineup/card.ts';
import { DIGEST_WORKFLOW, digestFromEnv, RETRO_WORKFLOW, retroFromEnv } from './report/index.ts';
import { FINDER_WORKFLOW, finderFromEnv } from './trades/index.ts';
import { TRENDS_WORKFLOW, trendsFromEnv } from './trends/index.ts';
import { WAIVERS_WORKFLOW, waiversFromEnv } from './waivers/index.ts';
import { cardAdapters } from './adapters.ts';
import { sleeperSessionExtensions } from './tools.ts';

const env = ['QUACK_EXA_API_KEY'];
/** A card job built from the environment, judged with the decision model its agent's workflows config names. */
const job = (fromEnv: (env: NodeJS.ProcessEnv, config: never) => Workflow) => ({ build: (config: unknown) => withChat(fromEnv(process.env, config as never)), env });

const SLEEPER_LABELS: Record<string, string> = {
  lineup: 'Lineup ready',
  waivers: 'Waivers ready',
  'trade-finder': 'Trade finder ready',
  trends: 'Scout ready',
  digest: 'Recap ready',
  retro: 'Retro ready',
  history: 'League history ready',
};

function sleeperNotificationLabel({ session }: { session: string }): string {
  const m = /^sleeper:[^:]+:\d+:([a-z-]+)(?::|$)/.exec(session);
  return (m && SLEEPER_LABELS[m[1]!]) || 'Sleeper ready';
}

/** Sleeper contributes workflows and an eval adapter per judged card; an agent binds one through the workflows extension. */
export const manifest: ExtensionManifest = {
  name: 'sleeper',
  optional: ['workflows'],
  settings: settingsProblems,
  app: sleeperApp,
  peers: ['schedules'],
  session: (config) => {
    const deferred = (config as { deferred?: boolean } | undefined)?.deferred;
    return sleeperSessionExtensions({ deferred: deferred ?? true });
  },
  // Keep retired `retro` in the allowlist so POST /jobs/retro/runs answers 404 from PAGE_JOBS rather than 401.
  pages: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/schedule' }, { method: 'POST', path: /^\/jobs\/(lineup|waivers|trends|digest|retro|trade-finder|history)\/runs$/ }],
  evalAdapters: cardAdapters,
  artifactNotifications: [{ kind: cardsKind.kind, label: sleeperNotificationLabel }],
  actions: [runJob],
  workflows: {
    [LINEUP_WORKFLOW]: job(lineupFromEnv),
    [WAIVERS_WORKFLOW]: job(waiversFromEnv),
    [FINDER_WORKFLOW]: job(finderFromEnv),
    [TRENDS_WORKFLOW]: job(trendsFromEnv),
    [HISTORY_WORKFLOW]: job(historyFromEnv),
    [DIGEST_WORKFLOW]: job(digestFromEnv),
    [RETRO_WORKFLOW]: job(retroFromEnv),
  },
};
