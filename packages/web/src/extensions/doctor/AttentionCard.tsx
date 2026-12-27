import type { ReactNode } from 'react';
import { plural } from '../../format.ts';
import { Button, IconButton } from '../../ui/index.ts';
import { GROUP_LABELS, groupLabelForSignal, relativeTime, type Action, type CheckItem, type Diagnosis, type EvidenceItem, type Signal } from './api.ts';

function RefreshIcon({ spin }: { spin?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={spin ? 'animate-spin' : ''}>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
    </svg>
  );
}

function PrimaryActionIcon({ type }: { type: Action['type'] }) {
  if (type === 'retest') return <RefreshIcon />;
  const path = type === 'open_settings'
    ? 'M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01A1.7 1.7 0 0 0 10 2.09V2a2 2 0 1 1 4 0v.09c0 .68.4 1.3 1 1.55.6.25 1.3.14 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01c.25.6.87 1 1.55 1H21a2 2 0 1 1 0 4h-.09c-.68 0-1.3.4-1.51 1Z'
    : type === 'cleanup'
      ? 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6'
      : 'M14 4h6v6M20 4 11 13M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6';
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {type === 'open_settings' && <circle cx="12" cy="12" r="3" />}
      <path d={path} />
    </svg>
  );
}

const OUTCOME_META: Record<Diagnosis['outcome'], { label: string; tone: string }> = {
  still_failing: { label: 'Still failing', tone: 'text-danger' },
  cleared: { label: 'Cleared', tone: 'text-success' },
  inconclusive: { label: 'Inconclusive', tone: 'text-warning' },
};
const PRIMARY_LINK_CLS = 'focus-ring inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-ink px-3.5 text-[13.5px] font-semibold text-on-ink no-underline transition hover:bg-ink-2 sm:min-h-[34px] sm:text-[13px]';

function PrimaryActionControl({ action, onCleanup, onRetest, onFixPr }: {
  action: Action; onCleanup: (checkId: string) => void; onRetest: (checkId: string) => void; onFixPr: (action: Action) => void;
}) {
  if (action.type === 'open_settings' && action.settingsPath?.startsWith('#/')) {
    return <a href={action.settingsPath} title={action.settingsPath} className={PRIMARY_LINK_CLS}><PrimaryActionIcon type={action.type} /><span>{action.label}</span></a>;
  }
  const onClick = action.type === 'cleanup' ? () => onCleanup(action.checkId ?? 'runtime.disk')
    : action.type === 'retest' && action.checkId ? () => onRetest(action.checkId!)
    : () => onFixPr(action);
  return <Button variant="primary" size="md" onClick={onClick}><PrimaryActionIcon type={action.type} /><span>{action.label}</span></Button>;
}

function AttentionCardShell({ eyebrow, eyebrowTitle, severe, severityLabel, title, body, subline, evidence, diagnosis, subjectName, onViewCheckup, primaryAction, trailingAction }: {
  eyebrow: string; eyebrowTitle: string; severe: boolean; severityLabel: string; title: string; body?: string; subline?: ReactNode;
  evidence?: EvidenceItem[]; diagnosis?: Diagnosis; subjectName: string; onViewCheckup: (d: Diagnosis, name: string) => void;
  primaryAction?: ReactNode; trailingAction: ReactNode;
}) {
  const meta = diagnosis ? OUTCOME_META[diagnosis.outcome] : undefined;
  return (
    <article className="rounded-[22px] border border-line bg-surface p-4 shadow-card sm:px-4.5">
      <div className="flex items-center justify-between gap-2">
        <span title={eyebrowTitle} className="truncate text-xs font-medium text-muted">{eyebrow}</span>
        <span className={`inline-flex flex-none items-center gap-1.5 text-xs font-semibold ${severe ? 'text-danger' : 'text-warning'}`}>
          <span className={`h-2 w-2 rounded-full ${severe ? 'bg-danger' : 'bg-warning'}`} aria-hidden="true" />
          {severityLabel}
        </span>
      </div>
      <h3 className="mt-1.5 mb-1 font-sans text-[16px] font-semibold leading-snug text-ink">{title}</h3>
      {body && <p className="m-0 text-[13.5px] leading-relaxed text-ink-2">{body}</p>}
      {subline}
      {evidence && evidence.length > 0 && (
        <dl aria-label="Evidence" className="mt-3 mb-0 divide-y divide-line rounded-xl border border-line bg-soft/45 px-3">
          {evidence.map((e, i) => (
            <div key={`${e.label}-${i}`} className="flex items-baseline justify-between gap-3 py-1.5 text-xs">
              <dt className="min-w-0 truncate text-muted">{e.label}</dt>
              <dd className="m-0 flex-none font-medium tabular-nums text-ink">{e.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {diagnosis && meta && (
        <div className="mt-3.5 rounded-[10px] border border-line bg-soft p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-full border border-line-strong px-2.5 py-0.5 text-xs font-bold ${meta.tone}`}>{meta.label}</span>
            <span className="text-[11px] font-bold tracking-[0.06em] text-muted uppercase">Doctor checkup</span>
          </div>
          <p className="mt-2 mb-0 text-[13.5px] leading-relaxed text-ink-2">{diagnosis.summary}</p>
          <p className="mt-1.5 mb-0 text-[13.5px] leading-relaxed text-ink"><strong>Recommendation:</strong> {diagnosis.recommendation}</p>
          <button type="button" onClick={() => onViewCheckup(diagnosis, subjectName)} className="focus-ring mt-2 cursor-pointer border-0 bg-transparent p-0 text-[13.5px] font-semibold text-link hover:underline">View checkup</button>
        </div>
      )}
      <div className="mt-3.5 flex items-center gap-2">
        {primaryAction}
        <span className="flex-1" />
        {trailingAction}
      </div>
    </article>
  );
}

/** Attention card for one warning/failing deterministic check. */
export function CheckAttentionCard({ check, busy, onRetest, onCleanup, onFixPr, onViewCheckup }: {
  check: CheckItem; busy: boolean; onRetest: (checkId: string) => void; onCleanup: (checkId: string) => void;
  onFixPr: (action: Action) => void; onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  return (
    <AttentionCardShell
      eyebrow={check.name} eyebrowTitle={GROUP_LABELS[check.group]}
      severe={check.status === 'failing'} severityLabel={check.status === 'failing' ? 'Failing' : 'Warning'}
      title={check.title} body={check.whyItMatters} evidence={check.evidence} diagnosis={check.diagnosis}
      subjectName={check.name} onViewCheckup={onViewCheckup}
      primaryAction={check.actions[0] && <PrimaryActionControl action={check.actions[0]} onCleanup={onCleanup} onRetest={onRetest} onFixPr={onFixPr} />}
      trailingAction={<IconButton label={`Retest ${check.name}`} title="Retest" size="sm" disabled={busy} onClick={() => onRetest(check.id)}><RefreshIcon spin={busy} /></IconButton>}
    />
  );
}

/** Attention card for one active structured runtime reliability signal. */
export function SignalAttentionCard({ signal, busy, onDismiss, onFixPr, onViewCheckup }: {
  signal: Signal; busy: boolean; onDismiss: (signal: Signal) => void; onFixPr: (action: Action) => void;
  onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  const primary = signal.actions.find((a) => a.type !== 'dismiss');
  return (
    <AttentionCardShell
      eyebrow={signal.source} eyebrowTitle={groupLabelForSignal(signal)}
      severe={signal.severity === 'critical'} severityLabel={signal.severity === 'critical' ? 'Critical signal' : 'Warning signal'}
      title={signal.title} body={signal.whyItMatters}
      subline={<p title={`Seen ${plural(signal.occurrenceCount, 'time')}`} className="mt-1.5 mb-0 text-xs tabular-nums text-muted">Last seen {relativeTime(signal.lastSeenAt)}</p>}
      evidence={signal.evidence} diagnosis={signal.diagnosis} subjectName={signal.title} onViewCheckup={onViewCheckup}
      primaryAction={primary && <PrimaryActionControl action={primary} onCleanup={() => {}} onRetest={() => {}} onFixPr={onFixPr} />}
      trailingAction={
        <IconButton label={`Dismiss signal: ${signal.title}`} title="Dismiss" size="sm" disabled={busy} onClick={() => onDismiss(signal)}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </IconButton>
      }
    />
  );
}
