import { readFileSync } from 'node:fs';
import { checkedSettings, deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { createRmClient } from './client.ts';
import { INGEST_WORKFLOW, ingestFromEnv } from './ingest/index.ts';
import { transcriptKind } from './ingest/transcript.ts';
import { createRemarkableService } from './service.ts';
import { remarkableSessionExtensions } from './tools.ts';

type RemarkableSettings = { pollIntervalMs?: number };

const settingsProblems = (raw: unknown): string[] => {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['remarkable settings must be an object'];
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => k !== 'pollIntervalMs').map((k) => `${k} is not a remarkable setting`);
  const poll = o.pollIntervalMs;
  const badPoll = poll !== undefined && (typeof poll !== 'number' || !Number.isInteger(poll) || poll < 10_000);
  return [...unknown, ...(badPoll ? ['pollIntervalMs must be an integer >= 10000'] : [])];
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required by the remarkable app`);
  return value;
}

const CLEF = { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 };
const VISION = { provider: 'local', modelId: 'qwen3.8-flash-next' };
const INGEST_PROMPT = readFileSync(new URL('./ingest/prompt.md', import.meta.url), 'utf8');

export const manifest: ExtensionManifest = {
  name: 'remarkable',
  optional: ['workflows'],
  settings: settingsProblems,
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
  app: (ctx) => {
    const { dbPath, distributorUrl, fetch, env, settings } = ctx;
    const { pollIntervalMs } = checkedSettings<RemarkableSettings>('remarkable', settings, settingsProblems) ?? {};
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
