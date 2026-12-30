import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createDoctorApp, doctorSettingsProblems } from './app.ts';
import { DOCTOR_REPORT_KIND, doctorReportKind } from './report.ts';
import { doctorSessionExtensions } from './tools.ts';

const DOCTOR_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'diskWarnGb',
    label: 'Disk warning threshold (GB)',
    description: 'Warn when /data usage or reclaimable bloat exceeds this size in GB (1-1000).',
    kind: 'number',
    section: 'essential',
    default: 20,
    placeholder: '20',
    aliases: ['storage', 'disk', 'bloat', 'cleanup'],
  },
  {
    key: 'diskFailGb',
    label: 'Disk critical threshold (GB)',
    description: 'Mark disk usage failing above this size in GB (1-2000).',
    kind: 'number',
    section: 'advanced',
    default: 60,
    placeholder: '60',
    aliases: ['storage', 'disk', 'critical'],
  },
  {
    key: 'staleWorkdirDays',
    label: 'Stale workdir age (days)',
    description: 'Age in days before inactive session workdirs become eligible for cleanup preview (1-365).',
    kind: 'number',
    section: 'advanced',
    default: 7,
    placeholder: '7',
    aliases: ['cleanup', 'retention', 'workdir'],
  },
  {
    key: 'signalExpireDays',
    label: 'Signal quiet expiry (days)',
    description: 'Auto-resolve transient runtime signals after this many quiet days without recurrence (1-90).',
    kind: 'number',
    section: 'advanced',
    default: 7,
    placeholder: '7',
    aliases: ['signals', 'expiry', 'quiet'],
  },
];

/** Deterministic health checks, structured runtime signals, safe storage cleanup, and agent checkups. */
export const manifest: ExtensionManifest = {
  name: 'doctor',
  description: 'Deterministic health checks, structured runtime signals, safe storage cleanup, and agent checkups',
  optional: ['memory', 'browser'],
  listen: ['doctor.signal', 'provider.*', 'webhook.*', 'extension.*', 'container.*', 'runtime.*', 'run.ended'],
  settings: doctorSettingsProblems,
  configSchema: DOCTOR_CONFIG_SCHEMA,
  emits: [
    {
      type: 'doctor.signal',
      description: 'Fired when a new or revived critical structured runtime signal is recorded.',
      fields: ['signalId', 'fingerprint', 'kind', 'severity', 'title', 'source', 'occurrenceCount'],
    },
  ],
  triggerActions: [
    { name: 'run_checks', description: 'Start a scheduled full run of all deterministic Doctor health checks' },
    { name: 'run_checkup', description: 'Start a scheduled Doctor agent checkup of open issues' },
  ],
  artifactNotifications: [
    {
      kind: DOCTOR_REPORT_KIND,
      label: (a) => (doctorReportKind.outcome?.(a.content ?? '') === 'healthy' ? 'Doctor: all healthy' : 'Doctor found issues'),
    },
  ],
  pages: [
    { method: 'GET', path: '/status' },
    { method: 'POST', path: '/runs' },
    { method: 'GET', path: /^\/runs\/[^/]+$/ },
    { method: 'POST', path: /^\/checks\/[^/]+\/retest$/ },
    { method: 'GET', path: '/signals' },
    { method: 'GET', path: /^\/signals\/[^/]+$/ },
    { method: 'POST', path: /^\/signals\/[^/]+\/dismiss$/ },
    { method: 'POST', path: '/cleanups/preview' },
    { method: 'POST', path: /^\/cleanups\/[^/]+\/confirm$/ },
    { method: 'POST', path: '/checkups' },
    { method: 'GET', path: /^\/checkups\/[^/]+$/ },
  ],
  app: (ctx) => createDoctorApp(ctx),
  session: (config) => doctorSessionExtensions({ deferred: deferredFromConfig(config) }),
};
