import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createMemoryApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { memorySessionExtensions } from './tools.ts';

const MEMORY_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'embedProvider',
    label: 'Embedding provider',
    description: 'Configured model provider ID used to generate search embeddings.',
    kind: 'string',
    section: 'essential',
    default: 'local',
    placeholder: 'local',
    aliases: ['embeddings', 'semantic search', 'vector'],
  },
  {
    key: 'embedModel',
    label: 'Embedding model',
    description: 'Model ID on the embedding provider used to index session chunks.',
    kind: 'string',
    section: 'essential',
    placeholder: 'embedding-model',
    aliases: ['embeddings', 'semantic search', 'model'],
  },
  {
    key: 'agents',
    label: 'Indexed agents',
    description: 'Optional list of agent names eligible for memory indexing (empty uses the default set).',
    kind: 'string_list',
    section: 'advanced',
    aliases: ['memory scope', 'search agents'],
  },
  {
    key: 'maxConcurrency',
    label: 'Indexing concurrency',
    description: 'Maximum concurrent background session indexing workers (1-2).',
    kind: 'number',
    section: 'advanced',
    default: 2,
    placeholder: '2',
    aliases: ['workers', 'indexing speed'],
  },
];

/** Deterministic session & artifact search extension: SQLite L1 index app + 4 read-only agent tools. */
export const manifest: ExtensionManifest = {
  name: 'memory',
  description: 'Long-term facts and semantic search across past sessions',
  listen: ['run.ended'],
  settings: settingsProblems,
  configSchema: MEMORY_CONFIG_SCHEMA,
  pages: [
    { method: 'GET', path: '/stats' },
    { method: 'GET', path: '/sessions' },
    { method: 'GET', path: /^\/sessions\/[^/]+\/chunks$/ },
    { method: 'DELETE', path: /^\/sessions\/[^/]+$/ },
    { method: 'POST', path: /^\/sessions\/[^/]+\/restore$/ },
    { method: 'POST', path: '/search' },
    { method: 'GET', path: '/backfill' },
    { method: 'POST', path: '/backfill' },
  ],
  app: (ctx) => createMemoryApp(ctx),
  session: (config) => memorySessionExtensions({ deferred: deferredFromConfig(config) }),
};
