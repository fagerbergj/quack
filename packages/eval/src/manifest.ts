import type { ConfigFieldDef, ExtensionManifest, PageRoute } from '@quack/sdk';
import { createEvalApp } from './app.ts';
import { settingsProblems } from './settings.ts';

const EVAL_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'maxConcurrency',
    label: 'Max concurrent replays',
    description: 'Maximum evaluation sessions replayed in parallel.',
    kind: 'number',
    section: 'essential',
    default: 2,
    aliases: ['concurrency', 'parallel', 'slots'],
  },
];

// Operator routes behind Authentik/tailnet, matching automations and contracts.
const EVAL_PAGES: PageRoute[] = [
  { method: 'GET', path: '/datasets' },
  { method: 'POST', path: '/datasets' },
  { method: 'GET', path: /^\/datasets\/.+$/ },
  { method: 'POST', path: /^\/datasets\/.+$/ },
  { method: 'POST', path: '/cases/capture' },
  { method: 'GET', path: /^\/cases\/.+$/ },
  { method: 'PATCH', path: /^\/cases\/.+$/ },
  { method: 'GET', path: /^\/blobs\/[0-9a-f]{64}$/ },
  { method: 'POST', path: '/sync' },
  { method: 'GET', path: '/suites' },
  { method: 'POST', path: '/suites' },
  { method: 'GET', path: /^\/suites\/.+$/ },
  { method: 'DELETE', path: /^\/suites\/.+$/ },
  { method: 'POST', path: /^\/suites\/.+\/run$/ },
  { method: 'GET', path: '/runs' },
  { method: 'POST', path: '/runs' },
  { method: 'GET', path: /^\/runs\/.+$/ },
  { method: 'POST', path: /^\/runs\/.+$/ },
  { method: 'GET', path: /^\/sessions\/.+$/ },
  { method: 'GET', path: '/comparisons' },
  { method: 'POST', path: '/comparisons' },
  { method: 'GET', path: /^\/comparisons\/.+$/ },
  { method: 'GET', path: '/agreement' },
  { method: 'GET', path: '/dashboard' },
  { method: 'GET', path: '/leaderboard' },
  { method: 'POST', path: '/matrix' },
  { method: 'GET', path: '/matrices' },
  { method: 'GET', path: /^\/matrices\/.+$/ },
  { method: 'POST', path: /^\/matrices\/.+$/ },
  { method: 'GET', path: '/preferences' },
  { method: 'POST', path: '/preferences' },
  { method: 'GET', path: '/ab' },
  { method: 'POST', path: '/ab' },
  { method: 'GET', path: /^\/ab\/jobs\/.+$/ },
  { method: 'POST', path: '/ab/blind-pair' },
  { method: 'POST', path: '/ab/blind-vote' },
  { method: 'GET', path: '/models' },
  { method: 'GET', path: '/rates' },
  { method: 'GET', path: /^\/rates\/.+$/ },
  { method: 'PUT', path: /^\/rates\/.+$/ },
  { method: 'POST', path: '/retention/sweep' },
];

/** First-class Quack Eval extension manifest mounted at `/apps/eval`. */
export const manifest: ExtensionManifest = {
  name: 'eval',
  description: 'Replays recorded sessions to benchmark models and prompts',
  settings: settingsProblems,
  configSchema: EVAL_CONFIG_SCHEMA,
  pages: EVAL_PAGES,
  emits: [
    { type: 'eval.run.completed', description: 'Evaluation run completed or failed', fields: ['runId', 'suiteId', 'name', 'track', 'status', 'total', 'completed', 'failed', 'passed', 'passRate'] },
  ],
  app: (ctx) => createEvalApp(ctx),
};
