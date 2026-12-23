import { readFileSync } from 'node:fs';
import { checkedSettings, deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createRmClient } from './client.ts';
import { INGEST_WORKFLOW, ingestFromEnv } from './ingest/index.ts';
import { transcriptKind } from './ingest/transcript.ts';
import { createRemarkableService } from './service.ts';
import { DEFAULT_POLL_INTERVAL_MS, settingsProblems, type RemarkableSettings } from './settings.ts';
import { remarkableSessionExtensions } from './tools.ts';

const REMARKABLE_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'url',
    label: 'Cloud server URL',
    description: 'Base URL of the rmfakecloud server synced with your reMarkable tablet.',
    kind: 'url',
    section: 'essential',
    required: true,
    placeholder: 'https://cloud.example.com',
    envVar: 'RMFAKECLOUD_URL',
    envOnly: true,
    aliases: ['rmfakecloud', 'tablet', 'notebooks'],
  },
  {
    key: 'email',
    label: 'Account email',
    description: 'Account email used to sign in to the rmfakecloud server.',
    kind: 'string',
    section: 'essential',
    required: true,
    placeholder: 'you@example.com',
    envVar: 'RMFAKECLOUD_EMAIL',
    envOnly: true,
    aliases: ['rmfakecloud', 'remarkable login'],
  },
  {
    key: 'password',
    label: 'Account password',
    description: 'Account password used to sign in to the rmfakecloud server.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'RMFAKECLOUD_PASSWORD',
    aliases: ['rmfakecloud', 'remarkable password'],
  },
  {
    key: 'pollIntervalMs',
    label: 'Sync interval (ms)',
    description: 'Periodic notebook sync interval in milliseconds (0 disables polling; minimum 10000).',
    kind: 'number',
    section: 'advanced',
    default: DEFAULT_POLL_INTERVAL_MS,
    placeholder: '300000',
    aliases: ['notebook sync', 'polling'],
  },
];

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required by the remarkable app`);
  return value;
}

const CLEF = { provider: 'local', modelId: 'clef', maxInputTokens: 16384 };
const VISION = { provider: 'local', modelId: 'qwen3.8-flash-next' };
const INGEST_PROMPT = readFileSync(new URL('./ingest/prompt.md', import.meta.url), 'utf8');

export const manifest: ExtensionManifest = {
  name: 'remarkable',
  description: 'Syncs and annotates notebooks on reMarkable tablets',
  trust: 'private',
  optional: ['workflows'],
  settings: settingsProblems,
  configSchema: REMARKABLE_CONFIG_SCHEMA,
  listen: ['artifact.sealed'],
  artifactNotifications: [{ kind: transcriptKind.kind, label: 'Transcribed' }],
  workflows: {
    [INGEST_WORKFLOW]: {
      build: (config) => ingestFromEnv(config as Parameters<typeof ingestFromEnv>[0]),
      env: [],
      spec: {
        prompt: INGEST_PROMPT,
        aliases: ['remarkable-ingest'],
        extensions: { workflows: { visionModel: VISION, decisionModel: CLEF }, subagent: {} },
      },
    },
  },
  session: (config) => remarkableSessionExtensions({ deferred: deferredFromConfig(config) }),
  // The rmfakecloud login is read from the environment by name, never the deployment file.
  pages: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/ingest' }, { method: 'POST', path: '/sync' }],
  emits: [
    { type: 'remarkable.document.changed', description: 'reMarkable notebook uploaded or updated', fields: ['id', 'name', 'version', 'state'] },
  ],
  app: (ctx) => {
    const { dbPath, distributorUrl, fetch, env, settings } = ctx;
    const parsed = checkedSettings<RemarkableSettings>('remarkable', settings, settingsProblems) ?? {};
    const pollIntervalMs = parsed.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    return createRemarkableService({
      dbPath,
      distributorUrl,
      fetch,
      workflow: INGEST_WORKFLOW,
      emit: ctx.emit ? (ev) => ctx.emit!(ev) : undefined,
      subscribe: (on) => ctx.subscribe(on),
      pollIntervalMs,
      client: createRmClient({ url: required(env, 'RMFAKECLOUD_URL'), email: required(env, 'RMFAKECLOUD_EMAIL'), password: required(env, 'RMFAKECLOUD_PASSWORD') }),
    });
  },
};
