import { createElement, lazy, Suspense } from 'react';
import { lazyPick, plain, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getDoctorSummary, parseDoctorReport } from './api.ts';

const DoctorPage = lazy(() => import('./DoctorPage.tsx').then((m) => ({ default: m.DoctorPage })));
const DoctorCard = lazyPick(() => import('./DoctorCard.tsx'), 'DoctorCard');

const ICON = 'M4.5 12h3l2-6 4 12 2-6h4';

function useDoctorStatus() {
  const { data } = useLoad(getDoctorSummary, [], undefined);
  if (!data) return undefined;
  if (data.openCritical > 0) return { text: `${data.openCritical} critical issue${data.openCritical === 1 ? '' : 's'}`, warn: true };
  if (data.openWarn > 0) return { text: `${data.openWarn} warning${data.openWarn === 1 ? '' : 's'}`, warn: false };
  return undefined;
}

export const doctorExtension: Extension = {
  artifact: (a) => (a.kind === 'doctor.report' ? { name: 'Healthcheck' } : undefined),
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
    words: () => ({ run: 'Running healthcheck', done: 'Healthcheck ready', none: 'No checkup yet' }),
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
    doctor_summary: () => 'Checking open doctor incidents',
    doctor_evidence: () => 'Inspecting session error evidence',
    doctor_probe: () => 'Probing integration connections',
    doctor_scan: () => 'Scanning recent sessions for errors',
    doctor_ack: () => 'Updating incident status',
  },
};
