import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createHomelabApp } from './app.ts';
import { HOMELAB_DIGEST_KIND } from './digest.ts';
import { homelabSettingsProblems } from './service.ts';
import { homelabSessionExtensions } from './tools.ts';

const HOMELAB_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'komodoUrl',
    label: 'Komodo URL',
    description: 'Base URL of the Komodo Core server managing homelab stacks and containers.',
    kind: 'string',
    section: 'essential',
    envVar: 'KOMODO_URL',
    placeholder: 'http://komodo-core:9120',
    aliases: ['komodo', 'homelab', 'docker'],
  },
  {
    key: 'defaultServer',
    label: 'Default server',
    description: 'Default Komodo server name used when a container request omits a server.',
    kind: 'string',
    section: 'essential',
    placeholder: 'my-server',
    aliases: ['komodo server', 'docker host'],
  },
  {
    key: 'komodoApiKey',
    label: 'Komodo API key',
    description: 'API key for authenticating with Komodo Core.',
    kind: 'secret',
    section: 'essential',
    envVar: 'KOMODO_API_KEY',
    envOnly: true,
    aliases: ['komodo key', 'api key'],
  },
  {
    key: 'komodoApiSecret',
    label: 'Komodo API secret',
    description: 'API secret paired with the Komodo API key.',
    kind: 'secret',
    section: 'essential',
    envVar: 'KOMODO_API_SECRET',
    envOnly: true,
    aliases: ['komodo secret', 'api secret'],
  },
  {
    key: 'webhookSecret',
    label: 'Komodo webhook secret',
    description: 'Shared secret authenticating Komodo Custom Alerter webhooks on /apps/homelab/webhook.',
    kind: 'secret',
    section: 'advanced',
    envVar: 'HOMELAB_WEBHOOK_SECRET',
    envOnly: true,
    aliases: ['komodo webhook', 'alerter secret'],
  },
];

/** Homelab extension: manages Docker Compose stacks, containers, logs, updates, and backups via Komodo Core. */
export const manifest: ExtensionManifest = {
  name: 'homelab',
  description: 'Manages homelab Docker Compose stacks, containers, logs, and updates through Komodo',
  configSchema: HOMELAB_CONFIG_SCHEMA,
  settings: homelabSettingsProblems,
  triggerActions: [
    {
      name: 'check_updates',
      description: 'Dry-check all Komodo stacks for container image updates without triggering deploys',
    },
    {
      name: 'backup_db',
      description: 'Trigger a Komodo Core database backup',
    },
  ],
  emits: [
    {
      type: 'homelab.updates.available',
      description: 'One or more Komodo stack services have container image updates available.',
      fields: ['checked', 'updatesAvailable', 'stacks'],
    },
    {
      type: 'homelab.updates.detected',
      description: 'Komodo reported auto-updated stacks and/or pending container image updates via webhook.',
      fields: ['autoUpdatedCount', 'pendingUpdateCount', 'alertCount', 'autoUpdatedStacks', 'pendingStacks', 'summary', 'autoUpdated', 'pending'],
    },
    {
      type: 'homelab.stack.deployed',
      description: 'A Komodo Docker Compose stack was deployed.',
      fields: ['stack', 'services', 'updateId', 'status', 'success'],
    },
    {
      type: 'homelab.stack.unhealthy',
      description: 'A Komodo stack entered an unhealthy or down state and did not recover during the grace window.',
      fields: ['stackId', 'stack', 'server', 'from', 'to', 'services', 'level'],
    },
    {
      type: 'homelab.server.unreachable',
      description: 'Komodo reported a managed Periphery server as unreachable.',
      fields: ['serverId', 'server', 'region', 'error', 'level'],
    },
  ],
  artifactNotifications: [
    {
      kind: HOMELAB_DIGEST_KIND,
      label: () => 'Homelab Update Digest',
    },
  ],
  pages: [
    { method: 'GET', path: '/overview' },
    { method: 'GET', path: /^\/stacks\/[^/]+$/ },
    { method: 'PATCH', path: /^\/stacks\/[^/]+$/ },
    { method: 'POST', path: /^\/stacks\/[^/]+\/(check-updates|deploy|pull|restart)$/ },
    { method: 'POST', path: '/check-updates' },
    { method: 'GET', path: /^\/containers\/[^/]+\/logs$/ },
    { method: 'POST', path: /^\/containers\/[^/]+\/(start|stop|restart)$/ },
    { method: 'GET', path: '/updates' },
    { method: 'GET', path: /^\/updates\/[^/]+$/ },
    { method: 'POST', path: '/backup' },
    { method: 'POST', path: '/webhook' },
  ],
  app: (ctx) => createHomelabApp(ctx),
  session: (config) => homelabSessionExtensions({ deferred: deferredFromConfig(config) }),
};
