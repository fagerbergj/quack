import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { createDoctorApp, doctorSettingsProblems } from './app.ts';
import { DOCTOR_REPORT_KIND, doctorReportKind } from './report.ts';
import { doctorSessionExtensions } from './tools.ts';

/** Session diagnostics and integration healthcheck extension: passive error collector, live probes, and `doctor.report` artifacts. */
export const manifest: ExtensionManifest = {
  name: 'doctor',
  description: 'Scans sessions for tool and connection failures and runs health probes',
  requires: ['memory'],
  listen: ['run.ended'],
  settings: doctorSettingsProblems,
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
    { method: 'POST', path: '/probe' },
    { method: 'POST', path: '/scan' },
    { method: 'POST', path: '/investigate' },
  ],
  app: (ctx) => createDoctorApp(ctx),
  session: (config) => doctorSessionExtensions({ deferred: deferredFromConfig(config) }),
};
