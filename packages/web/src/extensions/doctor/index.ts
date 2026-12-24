import { createElement, lazy, Suspense } from 'react';
import { lazyPick, plain, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getDoctorStatus, parseDoctorReport } from './api.ts';

const DoctorPage = lazy(() => import('./DoctorPage.tsx').then((m) => ({ default: m.DoctorPage })));
const DoctorCard = lazyPick(() => import('./DoctorCard.tsx'), 'DoctorCard');

const ICON = 'M4.5 12h3l2-6 4 12 2-6h4';

function useDoctorStatus() {
  const { data } = useLoad(getDoctorStatus, [], undefined);
  if (!data || data.state !== 'ok') return undefined;
  const c = data.snapshot?.counts;
  if (!c) return undefined;
  const critical = c.failing + c.criticalSignals;
  if (critical > 0) return { text: `${critical} critical issue${critical === 1 ? '' : 's'}`, warn: true };
  const warnings = c.warning + c.warningSignals;
  if (warnings > 0) return { text: `${warnings} warning${warnings === 1 ? '' : 's'}`, warn: false };
  return undefined;
}

export const doctorExtension: Extension = {
  artifact: (a) => (a.kind === 'doctor.report' ? { name: 'Checkup' } : undefined),
  card: (a) => {
    if (a.kind !== 'doctor.report') return undefined;
    const report = parseDoctorReport(a.content);
    return report && createElement(Suspense, { key: a.hash, fallback: null }, createElement(DoctorCard, { a, report }));
  },
  session: {
    label: 'doctor',
    match: (r) => r.key.startsWith('doctor:'),
    icon: ICON,
    tint: 'bg-warning-bg text-warning',
    name: (r) => plain(r.title ?? r.key),
    words: () => ({ run: 'Running checkup', done: 'Checkup ready', none: 'No checkup yet' }),
  },
  nav: {
    route: 'doctor',
    label: 'Doctor',
    icon: ICON,
    tint: 'bg-soft text-ink-2',
    page: DoctorPage,
    status: useDoctorStatus,
  },
  steps: {
    doctor_status: () => 'Reading health snapshot',
    doctor_run_checks: () => 'Running Doctor health checks',
    doctor_signals: () => 'Checking runtime reliability signals',
    doctor_dismiss_signal: () => 'Dismissing runtime signal',
    doctor_record_diagnosis: () => 'Recording checkup diagnosis',
  },
};
