import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createNewsApp, newsSettingsProblems } from './app.ts';
import { NEWS_REPORT_KIND } from './report.ts';
import { newsSessionExtensions } from './tools.ts';
import { NEWS_PUBLISH_WORKFLOW, newsPublishWorkflow } from './workflow.ts';

const NEWS_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'curatorModel',
    label: 'Curator model',
    description: 'Optional provider/model override for News Report curation runs.',
    kind: 'string',
    section: 'essential',
    placeholder: 'local/qwen4-35b',
    aliases: ['news', 'curator', 'digest', 'model'],
  },
  {
    key: 'githubToken',
    label: 'GitHub token',
    description: 'Optional token for higher GitHub Releases API rate limits.',
    kind: 'secret',
    section: 'advanced',
    envVar: 'QUACK_NEWS_GITHUB_TOKEN',
    envOnly: true,
    aliases: ['github', 'releases', 'rate limit'],
  },
  {
    key: 'hfToken',
    label: 'Hugging Face token',
    description: 'Optional token for higher Hugging Face Hub API rate limits.',
    kind: 'secret',
    section: 'advanced',
    envVar: 'QUACK_NEWS_HF_TOKEN',
    envOnly: true,
    aliases: ['huggingface', 'models', 'hub'],
  },
];

/** News Report extension: public feed & release monitoring, interest-driven curation runs, and immutable versioned digests. */
export const manifest: ExtensionManifest = {
  name: 'news',
  description: 'Monitors public feeds, Hugging Face models, Git releases, and Docker tags into curated News Reports',
  optional: ['automations', 'subagent', 'workflows'],
  settings: newsSettingsProblems,
  configSchema: NEWS_CONFIG_SCHEMA,
  emits: [
    {
      type: 'news.run.completed',
      description: 'A News Report curation run finished (including quiet no-new-items runs).',
      fields: ['runId', 'reportId', 'sourcesChecked', 'keptCount', 'filteredCount', 'completedAt'],
    },
    {
      type: 'news.run.failed',
      description: 'A News Report curation run failed.',
      fields: ['runId', 'errorCode', 'completedAt'],
    },
    {
      type: 'news.report.published',
      description: 'An immutable versioned News Report artifact was published.',
      fields: ['reportId', 'runId', 'artifactId', 'version', 'keptCount', 'unreadCount', 'publishedAt'],
    },
    {
      type: 'news.item.curated',
      description: 'One or more curated items were surfaced by a curation run.',
      fields: ['reportId', 'runId', 'itemIds', 'categoryIds'],
    },
    {
      type: 'news.source.error',
      description: 'A News Report source poll failed or recorded a per-source error.',
      fields: ['sourceId', 'sourceName', 'errorCode', 'runId', 'occurredAt'],
    },
  ],
  triggerActions: [
    {
      name: 'run',
      description: 'Poll due News Report sources and run the curator to publish a digest.',
      params: ['sourceIds', 'forceAllSources', 'note', 'automationId'],
    },
  ],
  artifactNotifications: [
    {
      kind: NEWS_REPORT_KIND,
      label: (a) => `News Report v${a.version}`,
    },
  ],
  pages: [
    { method: 'GET', path: '/v1/summary' },
    { method: 'GET', path: '/v1/sources' },
    { method: 'POST', path: '/v1/sources' },
    { method: 'POST', path: '/v1/sources/test' },
    { method: 'GET', path: /^\/v1\/sources\/[^/]+$/ },
    { method: 'PATCH', path: /^\/v1\/sources\/[^/]+$/ },
    { method: 'DELETE', path: /^\/v1\/sources\/[^/]+$/ },
    { method: 'POST', path: /^\/v1\/sources\/[^/]+\/(pause|resume|test|poll)$/ },
    { method: 'GET', path: '/v1/interest-profile' },
    { method: 'PUT', path: '/v1/interest-profile' },
    { method: 'GET', path: '/v1/runs' },
    { method: 'POST', path: '/v1/runs' },
    { method: 'GET', path: /^\/v1\/runs\/[^/]+$/ },
    { method: 'GET', path: '/v1/reports' },
    { method: 'GET', path: /^\/v1\/reports\/[^/]+$/ },
    { method: 'GET', path: '/v1/items' },
    { method: 'POST', path: '/v1/items/batch-update' },
    { method: 'GET', path: /^\/v1\/items\/[^/]+$/ },
    { method: 'PATCH', path: /^\/v1\/items\/[^/]+$/ },
    { method: 'POST', path: /^\/v1\/items\/[^/]+\/restore$/ },
    { method: 'GET', path: '/v1/filtered-items' },
    { method: 'GET', path: '/v1/mutes' },
    { method: 'POST', path: '/v1/mutes' },
    { method: 'GET', path: /^\/v1\/mutes\/[^/]+$/ },
    { method: 'DELETE', path: /^\/v1\/mutes\/[^/]+$/ },
  ],
  workflows: {
    [NEWS_PUBLISH_WORKFLOW]: {
      build: () => newsPublishWorkflow(),
      env: [],
      spec: {
        description: 'Seals a published News Report digest as a versioned news.report artifact.',
        retention: { idleDays: 30 },
        extensions: { news: { deferred: true } },
      },
    },
  },
  app: (ctx) => createNewsApp(ctx),
  session: (config) => newsSessionExtensions({ deferred: deferredFromConfig(config) }),
};
