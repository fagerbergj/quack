import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createDoctorApp, doctorSettingsProblems } from './app.ts';
import { DOCTOR_REPORT_KIND, doctorReportKind } from './report.ts';
import { doctorSessionExtensions } from './tools.ts';

const DOCTOR_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'windowHours',
    label: 'Summary window (hours)',
    description: 'Default lookback window in hours for doctor summaries and incident lists (1-720).',
    kind: 'number',
    section: 'essential',
    default: 168,
    placeholder: '168',
    aliases: ['diagnostics', 'healthcheck', 'lookback'],
  },
  {
    key: 'maxConcurrency',
    label: 'Scanner concurrency',
    description: 'Maximum concurrent background session scan workers (1-4).',
    kind: 'number',
    section: 'advanced',
    default: 2,
    placeholder: '2',
    aliases: ['workers', 'scan speed'],
  },
];

/** Session diagnostics and integration healthcheck extension: passive error collector, live probes, and `doctor.report` artifacts. */
export const manifest: ExtensionManifest = {
  name: 'doctor',
  description: 'Scans sessions for tool and connection failures and runs health probes',
  requires: ['memory'],
  listen: ['run.ended'],
  settings: doctorSettingsProblems,
  configSchema: DOCTOR_CONFIG_SCHEMA,
  emits: [
    {
      type: 'doctor.incident',
      description: 'Fired when a new or reopened critical tool, auth, quota, or model error fingerprint is detected in a completed session.',
      fields: ['fingerprint', 'category', 'severity', 'tool', 'title', 'occurrences', 'sessions', 'excerpt'],
    },
  ],
  artifactNotifications: [
    {
      kind: DOCTOR_REPORT_KIND,
      label: (a) => (doctorReportKind.outcome?.(a.content ?? '') === 'healthy' ? 'Doctor: all healthy' : 'Doctor found issues'),
    },
  ],
  pages: [
    { method: 'GET', path: '/summary' },
    { method: 'GET', path: '/incidents' },
    { method: 'GET', path: /^\/incidents\/[^/]+$/ },
    { method: 'POST', path: /^\/incidents\/[^/]+\/ack$/ },
    { method: 'POST', path: /^\/incidents\/[^/]+\/fix-pr$/ },
    { method: 'POST', path: /^\/incidents\/[^/]+\/fix-pr\/cancel$/ },
    { method: 'POST', path: '/probe' },
    { method: 'POST', path: '/scan' },
    { method: 'POST', path: '/investigate' },
    { method: 'GET', path: /^\/jobs\/[^/]+$/ },
  ],
  app: (ctx) => createDoctorApp(ctx),
  session: (config) => doctorSessionExtensions({ deferred: deferredFromConfig(config) }),
};
