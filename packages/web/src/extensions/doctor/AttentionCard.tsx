import {
  GROUP_LABELS,
  groupLabelForSignal,
  relativeTime,
  type Action,
  type CheckItem,
  type Diagnosis,
  type EvidenceItem,
  type Signal,
} from './api.ts';

function RefreshIcon({ spin }: { spin?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={spin ? 'animate-spin' : ''}>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
    </svg>
  );
}

function PrimaryActionIcon({ type }: { type: Action['type'] }) {
  if (type === 'open_settings') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01A1.7 1.7 0 0 0 10 2.09V2a2 2 0 1 1 4 0v.09c0 .68.4 1.3 1 1.55.6.25 1.3.14 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01c.25.6.87 1 1.55 1H21a2 2 0 1 1 0 4h-.09c-.68 0-1.3.4-1.51 1Z" />
      </svg>
    );
  }
  if (type === 'cleanup') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6" />
      </svg>
    );
  }
  if (type === 'retest') return <RefreshIcon />;
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6M20 4 11 13M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />
    </svg>
  );
}

const OUTCOME_META: Record<Diagnosis['outcome'], { label: string; tone: string }> = {
  still_failing: { label: 'Still failing', tone: 'text-danger' },
  cleared: { label: 'Cleared', tone: 'text-success' },
  inconclusive: { label: 'Inconclusive', tone: 'text-warning' },
};

function DiagnosisCallout({ diagnosis, subjectName, onViewCheckup }: {
  diagnosis: Diagnosis;
  subjectName: string;
  onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  const meta = OUTCOME_META[diagnosis.outcome];
  return (
    <div className="mt-3.5 rounded-[10px] border border-line bg-soft p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full border border-line-strong px-2.5 py-0.5 text-xs font-bold ${meta.tone}`}>
          {meta.label}
        </span>
        <span className="text-[11px] font-bold tracking-[0.06em] text-muted uppercase">Doctor checkup</span>
      </div>
      <p className="mt-2 mb-0 text-[13.5px] leading-relaxed text-ink-2">{diagnosis.summary}</p>
      <p className="mt-1.5 mb-0 text-[13.5px] leading-relaxed text-ink">
        <strong>Recommendation:</strong> {diagnosis.recommendation}
      </p>
      <button
        type="button"
        onClick={() => onViewCheckup(diagnosis, subjectName)}
        className="focus-ring mt-2 cursor-pointer border-0 bg-transparent p-0 text-[13.5px] font-semibold text-link hover:underline"
      >
        View checkup
      </button>
    </div>
  );
}

function EvidenceChips({ items }: { items?: EvidenceItem[] }) {
  if (!items || items.length === 0) return null;
  return (
    <div aria-label="Evidence" className="mt-2.5 flex flex-wrap gap-1.5">
      {items.map((e, i) => (
        <span
          key={`${e.label}-${i}`}
          className="rounded-full border border-line bg-soft px-2.5 py-0.5 text-xs tabular-nums text-ink-2"
        >
          {`${e.label}: ${e.value}`}
        </span>
      ))}
    </div>
  );
}

function PrimaryActionControl({ action, onCleanup, onRetest, onFixPr }: {
  action: Action;
  onCleanup: (checkId: string) => void;
  onRetest: (checkId: string) => void;
  onFixPr: (action: Action) => void;
}) {
  const cls = 'focus-ring inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-[9px] bg-accent px-3.5 py-2 text-[13.5px] font-semibold text-on-ink no-underline transition hover:brightness-105';
  if (action.type === 'open_settings' && action.settingsPath?.startsWith('#/')) {
    return (
      <a href={action.settingsPath} title={action.settingsPath} className={cls}>
        <PrimaryActionIcon type={action.type} />
        <span>{action.label}</span>
      </a>
    );
  }
  if (action.type === 'cleanup') {
    return (
      <button type="button" onClick={() => onCleanup(action.checkId ?? 'runtime.disk')} className={cls}>
        <PrimaryActionIcon type="cleanup" />
        <span>{action.label}</span>
      </button>
    );
  }
  if (action.type === 'retest' && action.checkId) {
    return (
      <button type="button" onClick={() => onRetest(action.checkId!)} className={cls}>
        <PrimaryActionIcon type="retest" />
        <span>{action.label}</span>
      </button>
    );
  }
  return (
    <button type="button" onClick={() => onFixPr(action)} className={cls}>
      <PrimaryActionIcon type={action.type} />
      <span>{action.label}</span>
    </button>
  );
}

/** Attention card for one warning/failing deterministic check. */
export function CheckAttentionCard({ check, busy, onRetest, onCleanup, onFixPr, onViewCheckup }: {
  check: CheckItem;
  busy: boolean;
  onRetest: (checkId: string) => void;
  onCleanup: (checkId: string) => void;
  onFixPr: (action: Action) => void;
  onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  const isFailing = check.status === 'failing';
  const primary = check.actions[0];
  return (
    <article className="rounded-[22px] border border-line bg-surface p-4 shadow-card sm:px-4.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="m-0 text-[11.5px] font-bold tracking-[0.07em] text-muted uppercase">
            {check.name}
          </p>
          <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">
            {GROUP_LABELS[check.group]}
          </span>
        </div>
        <span className={`inline-flex items-center gap-1.5 text-[13px] font-semibold ${isFailing ? 'text-danger' : 'text-warning'}`}>
          <span className={`h-2 w-2 rounded-full ${isFailing ? 'bg-danger' : 'bg-warning'}`} aria-hidden="true" />
          {isFailing ? 'Failing' : 'Warning'}
        </span>
      </div>
      <h3 className="mt-2 mb-1 font-sans text-[16.5px] font-semibold leading-snug text-ink">{check.title}</h3>
      {check.whyItMatters && <p className="m-0 text-[14px] leading-relaxed text-ink-2">{check.whyItMatters}</p>}
      <EvidenceChips items={check.evidence} />
      {check.diagnosis && <DiagnosisCallout diagnosis={check.diagnosis} subjectName={check.name} onViewCheckup={onViewCheckup} />}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {primary && <PrimaryActionControl action={primary} onCleanup={onCleanup} onRetest={onRetest} onFixPr={onFixPr} />}
        <span className="flex-1" />
        <button
          type="button"
          disabled={busy}
          onClick={() => onRetest(check.id)}
          aria-label={`Retest ${check.name}`}
          title="Retest"
          className="focus-ring inline-flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-[9px] border border-line bg-surface text-ink-2 transition hover:bg-soft disabled:cursor-default disabled:opacity-55"
        >
          <RefreshIcon spin={busy} />
        </button>
      </div>
    </article>
  );
}

/** Attention card for one active structured runtime reliability signal. */
export function SignalAttentionCard({ signal, busy, onDismiss, onFixPr, onViewCheckup }: {
  signal: Signal;
  busy: boolean;
  onDismiss: (signal: Signal) => void;
  onFixPr: (action: Action) => void;
  onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  const isCritical = signal.severity === 'critical';
  const primary = signal.actions.find((a) => a.type !== 'dismiss');
  const seenCount = `Seen ${signal.occurrenceCount} time${signal.occurrenceCount === 1 ? '' : 's'}`;
  const lastSeen = `Last seen ${relativeTime(signal.lastSeenAt)}`;
  return (
    <article className="rounded-[22px] border border-line bg-surface p-4 shadow-card sm:px-4.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="m-0 text-[11.5px] font-bold tracking-[0.07em] text-muted uppercase">
            {signal.source}
          </p>
          <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">
            {groupLabelForSignal(signal)}
          </span>
        </div>
        <span className={`inline-flex items-center gap-1.5 text-[13px] font-semibold ${isCritical ? 'text-danger' : 'text-warning'}`}>
          <span className={`h-2 w-2 rounded-full ${isCritical ? 'bg-danger' : 'bg-warning'}`} aria-hidden="true" />
          {isCritical ? 'Critical signal' : 'Warning signal'}
        </span>
      </div>
      <h3 className="mt-2 mb-1 font-sans text-[16.5px] font-semibold leading-snug text-ink">{signal.title}</h3>
      <p className="m-0 text-[14px] leading-relaxed text-ink-2">{signal.whyItMatters}</p>
      <p title={seenCount} className="mt-2 mb-0 text-[13px] tabular-nums text-muted">{lastSeen}</p>
      <EvidenceChips items={signal.evidence} />
      {signal.diagnosis && <DiagnosisCallout diagnosis={signal.diagnosis} subjectName={signal.title} onViewCheckup={onViewCheckup} />}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {primary && <PrimaryActionControl action={primary} onCleanup={() => {}} onRetest={() => {}} onFixPr={onFixPr} />}
        <span className="flex-1" />
        <button
          type="button"
          disabled={busy}
          onClick={() => onDismiss(signal)}
          aria-label={`Dismiss signal: ${signal.title}`}
          title="Dismiss"
          className="focus-ring inline-flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-[9px] border border-line bg-surface text-ink-2 transition hover:bg-soft disabled:cursor-default disabled:opacity-55"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    </article>
  );
}
