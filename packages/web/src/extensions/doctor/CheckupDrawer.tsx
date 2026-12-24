import { useId } from 'react';
import { Dialog } from '../../Dialog.tsx';
import type { ActiveCheckup, Checkup, Diagnosis } from './api.ts';

export type CheckupDrawerData = {
  title: string;
  sessionKey?: string;
  active?: ActiveCheckup;
  checkup?: Checkup;
  focusDiagnosis?: { subjectName: string; diagnosis: Diagnosis };
};

const OUTCOME_LABELS: Record<Diagnosis['outcome'], string> = {
  still_failing: 'Still failing',
  cleared: 'Cleared',
  inconclusive: 'Inconclusive',
};

/** Slide-over drawer presenting checkup transcript progress, recorded diagnoses, and a direct link to the agent session. */
export function CheckupDrawer({ data, onClose }: { data: CheckupDrawerData; onClose: () => void }) {
  const headingId = useId();
  const sessionKey = data.sessionKey ?? data.active?.sessionKey ?? data.checkup?.sessionKey;
  const results = data.checkup?.results ?? [];

  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed top-0 right-0 z-50 h-dvh w-[min(420px,92vw)] overflow-auto border-l border-line bg-surface p-5 shadow-float"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={headingId} className="m-0 font-sans text-[18px] font-semibold text-ink">{data.title}</h3>
          {sessionKey && <p className="mt-1 mb-0 truncate font-mono text-xs text-muted">{sessionKey}</p>}
        </div>
        <button
          type="button"
          data-autofocus
          onClick={onClose}
          aria-label="Close transcript"
          title="Close"
          className="focus-ring inline-flex h-[34px] w-[34px] flex-none cursor-pointer items-center justify-center rounded-[9px] border border-line bg-surface text-ink-2 hover:bg-soft"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>

      {sessionKey && (
        <div className="mt-3">
          <a href={`#/s/${encodeURIComponent(sessionKey)}`} onClick={onClose} className="text-sm font-semibold text-link no-underline hover:underline">
            Open full session transcript →
          </a>
        </div>
      )}

      <ul className="mt-4 mb-0 list-none divide-y divide-line p-0">
        {data.active ? (
          <li className="flex gap-3 py-3">
            <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-accent" aria-hidden="true" />
            <p className="m-0 text-sm leading-relaxed text-ink-2">
              <strong className="text-ink">Checkup in progress.</strong> Investigating open checks and active signals now…
            </p>
          </li>
        ) : data.focusDiagnosis ? (
          <>
            <li className="flex gap-3 py-3">
              <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-success" aria-hidden="true" />
              <p className="m-0 text-sm leading-relaxed text-ink-2">
                <strong className="text-ink">{`${data.focusDiagnosis.subjectName} — ${OUTCOME_LABELS[data.focusDiagnosis.diagnosis.outcome]}.`}</strong>{' '}
                {data.focusDiagnosis.diagnosis.summary}
              </p>
            </li>
            <li className="flex gap-3 py-3">
              <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-accent" aria-hidden="true" />
              <p className="m-0 text-sm leading-relaxed text-ink-2">
                <strong className="text-ink">Recommendation.</strong> {data.focusDiagnosis.diagnosis.recommendation}
              </p>
            </li>
          </>
        ) : results.length > 0 ? (
          results.map((r, i) => (
            <li key={`${r.checkId ?? r.signalId ?? i}`} className="flex gap-3 py-3">
              <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-success" aria-hidden="true" />
              <p className="m-0 text-sm leading-relaxed text-ink-2">
                <strong className="text-ink">{`${r.checkId ?? r.signalId} — ${OUTCOME_LABELS[r.diagnosis.outcome]}.`}</strong>{' '}
                {r.diagnosis.summary} <strong className="text-ink">Recommendation:</strong> {r.diagnosis.recommendation}
              </p>
            </li>
          ))
        ) : (
          <li className="py-3 text-sm text-muted">No checkup findings recorded yet.</li>
        )}
      </ul>
    </Dialog>
  );
}
