import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createSentryApp } from './app.ts';
import { sentrySettingsProblems } from './service.ts';
import { sentrySessionExtensions } from './tools.ts';

const SENTRY_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'url',
    label: 'Sentry / GlitchTip URL',
    description: 'Base URL of the GlitchTip or Sentry instance used for `/api/0/` API calls.',
    kind: 'url',
    section: 'essential',
    envVar: 'SENTRY_URL',
    placeholder: 'http://glitchtip:8000',
    aliases: ['sentry', 'glitchtip'],
  },
  {
    key: 'org',
    label: 'Organization slug',
    description: 'Sentry or GlitchTip organization slug.',
    kind: 'string',
    section: 'essential',
    envVar: 'SENTRY_ORG',
    placeholder: 'jason',
    aliases: ['organization'],
  },
  {
    key: 'publicUrl',
    label: 'Public URL',
    description: 'Browser-reachable base URL for issue permalinks (defaults to url).',
    kind: 'url',
    section: 'essential',
    envVar: 'SENTRY_PUBLIC_URL',
    placeholder: 'http://jason-server:3009',
  },
  {
    key: 'projectRepos',
    label: 'Project repositories',
    description: 'Optional project-to-repo mappings, one per line or comma-separated as `project-slug=owner/repo` (e.g. `quack-backend=fagerbergj/quack, quack-web=fagerbergj/quack`).',
    kind: 'string',
    section: 'essential',
    placeholder: 'quack-backend=fagerbergj/quack, quack-web=fagerbergj/quack',
  },
  {
    key: 'apiToken',
    label: 'API token',
    description: 'Bearer auth token for the Sentry / GlitchTip `/api/0/` REST API.',
    kind: 'secret',
    section: 'essential',
    envVar: 'SENTRY_API_TOKEN',
    envOnly: true,
  },
  {
    key: 'webhookSecret',
    label: 'Webhook secret',
    description: 'Shared token or Sentry client secret authenticating POST /apps/sentry/webhook.',
    kind: 'secret',
    section: 'advanced',
    envVar: 'SENTRY_WEBHOOK_SECRET',
    envOnly: true,
  },
];

/** Sentry extension: connects GlitchTip and Sentry for error tracking, triage, and alert webhooks. */
export const manifest: ExtensionManifest = {
  name: 'sentry',
  description: 'Error tracking, issue triage, and alert webhooks for GlitchTip and Sentry',
  configSchema: SENTRY_CONFIG_SCHEMA,
  settings: sentrySettingsProblems,
  emits: [
    {
      type: 'sentry.issue.alert',
      description: 'GlitchTip or Sentry delivered an error alert webhook for an issue.',
      fields: [
        'issueId',
        'shortId',
        'project',
        'projectName',
        'repo',
        'title',
        'culprit',
        'level',
        'status',
        'count',
        'environment',
        'release',
        'permalink',
        'summary',
        'stacktrace',
      ],
    },
  ],
  pages: [
    { method: 'GET', path: '/overview' },
    { method: 'GET', path: '/issues' },
    { method: 'GET', path: /^\/issues\/[^/]+$/ },
    { method: 'PATCH', path: /^\/issues\/[^/]+$/ },
    { method: 'POST', path: /^\/issues\/[^/]+\/triage$/ },
    { method: 'POST', path: '/webhook' },
  ],
  app: (ctx) => createSentryApp(ctx),
  session: (config) => sentrySessionExtensions({ deferred: deferredFromConfig(config) }),
};
