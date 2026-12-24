import { readFileSync } from 'node:fs';
import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import type { Workflow } from '@quack/workflows';
import { sleeperApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { runJob } from './action.ts';
import { withChat } from './chat.ts';
import { HISTORY_WORKFLOW, historyFromEnv } from './history/index.ts';
import { LINEUP_WORKFLOW, lineupFromEnv } from './lineup/index.ts';
import { cardsKind } from './cards.ts';
import { DIGEST_WORKFLOW, digestFromEnv, RETRO_WORKFLOW, retroFromEnv } from './report/index.ts';
import { FINDER_WORKFLOW, finderFromEnv } from './trades/index.ts';
import { TRENDS_WORKFLOW, trendsFromEnv } from './trends/index.ts';
import { WAIVERS_WORKFLOW, waiversFromEnv } from './waivers/index.ts';
import { cardAdapters } from './adapters.ts';
import { sleeperSessionExtensions } from './tools.ts';
import { SLEEPER_EMITS } from './watch.ts';

const env = ['QUACK_EXA_API_KEY'];
const CLEF = { provider: 'local', modelId: 'clef', maxInputTokens: 16384 };
const readPrompt = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** A card job built from the environment, judged with the decision model its workflow spec names. */
const job = (fromEnv: (env: NodeJS.ProcessEnv, config: never) => Workflow, promptRel: string, alias: string, memory = true) => ({
  build: (config: unknown) => withChat(fromEnv(process.env, config as never)),
  env,
  spec: {
    prompt: readPrompt(promptRel),
    aliases: [alias],
    retention: { idleDays: 30 },
    extensions: {
      judge: { maxRevisions: 1, decisionModel: CLEF },
      workflows: { decisionModel: CLEF },
      subagent: {},
      ...(memory && { memory: {} }),
    },
  },
});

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

const SLEEPER_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'league',
    label: 'League ID',
    description: 'Sleeper fantasy football league identifier.',
    kind: 'string',
    section: 'essential',
    required: true,
    placeholder: '123456789012345678',
    aliases: ['fantasy', 'football', 'sleeper league'],
  },
  {
    key: 'owner',
    label: 'Owner username',
    description: 'Sleeper username or owner ID used to schedule weekly lineup, waiver, and trade jobs.',
    kind: 'string',
    section: 'essential',
    placeholder: 'username',
    aliases: ['roster', 'manager', 'lineup'],
  },
  {
    key: 'pollIntervalMs',
    label: 'Polling interval (ms)',
    description: 'Interval in milliseconds for polling league updates and emitting events (0 disables polling).',
    kind: 'number',
    section: 'advanced',
    default: 0,
    placeholder: '300000',
    aliases: ['league sync', 'polling'],
  },
];

/** Sleeper contributes workflows and an eval adapter per judged card; an agent binds one through the workflows extension. */
export const manifest: ExtensionManifest = {
  name: 'sleeper',
  description: 'Sleeper fantasy football rosters, matchups, and lineup briefs',
  optional: ['workflows'],
  settings: settingsProblems,
  configSchema: SLEEPER_CONFIG_SCHEMA,
  app: sleeperApp,
  peers: ['automations'],
  session: (config) => sleeperSessionExtensions({ deferred: deferredFromConfig(config) }),
  // Keep retired `retro` in the allowlist so POST /jobs/retro/runs answers 404 from PAGE_JOBS rather than 401.
  pages: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/schedule' }, { method: 'POST', path: '/sync' }, { method: 'POST', path: /^\/jobs\/(lineup|waivers|trends|digest|retro|trade-finder|history)\/runs$/ }],
  emits: SLEEPER_EMITS,
  evalAdapters: cardAdapters,
  artifactNotifications: [{ kind: cardsKind.kind, label: sleeperNotificationLabel }],
  actions: [runJob],
  workflows: {
    [LINEUP_WORKFLOW]: job(lineupFromEnv, './lineup/prompt.md', 'sleeper-lineup'),
    [WAIVERS_WORKFLOW]: job(waiversFromEnv, './waivers/prompt.md', 'sleeper-waivers'),
    [FINDER_WORKFLOW]: job(finderFromEnv, './trades/prompt.md', 'sleeper-trade-finder'),
    [TRENDS_WORKFLOW]: job(trendsFromEnv, './trends/prompt.md', 'sleeper-trends'),
    [HISTORY_WORKFLOW]: job(historyFromEnv, './history/prompt.md', 'sleeper-history'),
    [DIGEST_WORKFLOW]: job(digestFromEnv, './report/digest-prompt.md', 'sleeper-digest'),
    [RETRO_WORKFLOW]: job(retroFromEnv, './report/retro-prompt.md', 'sleeper-retro', false),
  },
};
