import { useId } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { IconButton, StatusMark, type Mark } from '../../ui/index.ts';
import type { ActiveCheckup, Checkup, Diagnosis } from './api.ts';

export type CheckupDrawerData = {
  title: string;
  sessionKey?: string;
  active?: ActiveCheckup;
  checkup?: Checkup;
  focusDiagnosis?: { subjectName: string; diagnosis: Diagnosis };
};

const OUTCOME_META: Record<Diagnosis['outcome'], { mark: Mark; label: string }> = {
  still_failing: { mark: 'bad', label: 'Still failing' },
  cleared: { mark: 'ok', label: 'Cleared' },
  inconclusive: { mark: 'need', label: 'Inconclusive' },
};

function formatResultSubject(r: NonNullable<Checkup['results']>[number]): string {
  const raw = r.checkId ?? r.signalId;
  if (!raw) return r.subjectType === 'signal' ? 'Signal finding' : 'Check finding';
  const leaf = raw.split(/[.:/]/).filter(Boolean).at(-1) ?? raw;
  const words = leaf.replace(/[_-]+/g, ' ').trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : 'Finding';
}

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
        <h3 id={headingId} className="m-0 min-w-0 font-sans text-[18px] font-semibold text-ink">{data.title}</h3>
        <IconButton label="Close transcript" title="Close" size="sm" data-autofocus onClick={onClose}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </IconButton>
      </div>

      {sessionKey && (
        <div className="mt-2">
          <a
            href={`#/s/${encodeURIComponent(sessionKey)}`}
            onClick={onClose}
            className="focus-ring inline-flex min-h-11 items-center rounded-md text-sm font-semibold text-link no-underline hover:underline sm:min-h-[34px]"
          >
            Open full session transcript →
          </a>
        </div>
      )}

      <ul className="mt-3 mb-0 list-none divide-y divide-line p-0">
        {data.active ? (
          <li className="flex items-start gap-3 py-3">
            <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-accent" aria-hidden="true" />
            <p className="m-0 text-sm leading-relaxed text-ink-2">
              <strong className="text-ink">Checkup in progress.</strong> Investigating open checks and active signals now…
            </p>
          </li>
        ) : data.focusDiagnosis ? (
          <>
            <li className="flex items-start gap-3 py-3">
              <span className="mt-0.5 flex-none">
                <StatusMark
                  mark={OUTCOME_META[data.focusDiagnosis.diagnosis.outcome].mark}
                  label={OUTCOME_META[data.focusDiagnosis.diagnosis.outcome].label}
                />
              </span>
              <p className="m-0 text-sm leading-relaxed text-ink-2">
                <strong className="text-ink">{data.focusDiagnosis.subjectName}.</strong>{' '}
                {data.focusDiagnosis.diagnosis.summary}
              </p>
            </li>
            <li className="py-3">
              <p className="m-0 text-sm leading-relaxed text-ink-2">
                <strong className="text-ink">Recommendation.</strong> {data.focusDiagnosis.diagnosis.recommendation}
              </p>
            </li>
          </>
        ) : results.length > 0 ? (
          results.map((r, i) => {
            const meta = OUTCOME_META[r.diagnosis.outcome];
            return (
              <li key={`${r.checkId ?? r.signalId ?? i}`} className="flex items-start gap-3 py-3">
                <span className="mt-0.5 flex-none">
                  <StatusMark mark={meta.mark} label={meta.label} />
                </span>
                <p className="m-0 text-sm leading-relaxed text-ink-2">
                  <strong className="text-ink">{formatResultSubject(r)}.</strong>{' '}
                  {r.diagnosis.summary} <strong className="text-ink">Recommendation:</strong> {r.diagnosis.recommendation}
                </p>
              </li>
            );
          })
        ) : (
          <li className="py-3 text-sm text-muted">No checkup findings recorded yet.</li>
        )}
      </ul>
    </Dialog>
  );
}
