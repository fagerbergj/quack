import { readFileSync } from 'node:fs';
import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { createRmClient } from './client.ts';
import { INGEST_WORKFLOW, ingestFromEnv } from './ingest/index.ts';
import { transcriptKind } from './ingest/transcript.ts';
import { createRemarkableService } from './service.ts';
import { remarkableSessionExtensions } from './tools.ts';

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
  pages: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/ingest' }],
  app: ({ dbPath, distributorUrl, fetch, env }) => createRemarkableService({
    dbPath,
    distributorUrl,
    fetch,
    workflow: INGEST_WORKFLOW,
    client: createRmClient({ url: required(env, 'RMFAKECLOUD_URL'), email: required(env, 'RMFAKECLOUD_EMAIL'), password: required(env, 'RMFAKECLOUD_PASSWORD') }),
  }),
};
