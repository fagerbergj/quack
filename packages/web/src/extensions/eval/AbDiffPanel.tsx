import { useState } from 'react';
import { savePreference, type AbWinner, type EvalSessionRecord } from './api.ts';

function firstArtifactText(s: EvalSessionRecord): string {
  for (const [kind, vs] of Object.entries(s.artifacts)) {
    const last = vs.at(-1);
    if (last) return `[${kind} v${last.version}]\n${last.content}`;
  }
  return '(no sealed artifacts)';
}

export function AbDiffPanel({
  datasetId, caseId, caseTitle, baseRunId, candRunId, baseName, candName, baseSession, candSession, onClose, onError,
}: {
  datasetId: string; caseId: string; caseTitle: string;
  baseRunId: string; candRunId: string; baseName: string; candName: string;
  baseSession: EvalSessionRecord; candSession: EvalSessionRecord;
  onClose: () => void; onError: (m: string) => void;
}) {
  const [blind, setBlind] = useState(true);
  const [coin] = useState(() => Math.random() < 0.5);
  const [revealed, setRevealed] = useState(false);
  const [note, setNote] = useState('');
  const [voted, setVoted] = useState('');
  const [saving, setSaving] = useState(false);

  const swapped = blind && coin;
  const left = swapped ? { runId: candRunId, name: candName, rec: candSession } : { runId: baseRunId, name: baseName, rec: baseSession };
  const right = swapped ? { runId: baseRunId, name: baseName, rec: baseSession } : { runId: candRunId, name: candName, rec: candSession };
  const showIdentity = !blind || revealed;

  const vote = async (choice: 'A' | 'B' | 'tie') => {
    const winner: AbWinner = choice === 'tie' ? 'tie' : choice === 'A' ? 'left' : 'right';
    setSaving(true);
    try {
      await savePreference({ datasetId, caseId, leftRunId: left.runId, rightRunId: right.runId, winner, note: note || undefined, blind });
      setVoted(choice === 'tie' ? 'Recorded tie' : `Recorded preference: ${choice === 'A' ? left.name : right.name}`);
      setRevealed(true);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div role="region" aria-label="Side-by-side A/B diff" className="mb-4 rounded-xl border border-line bg-canvas p-3 text-xs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="font-semibold text-ink">A/B Diff: {caseTitle}</span>
          <label className="flex items-center gap-1 text-muted">
            <input type="checkbox" checked={blind} onChange={(e) => (setBlind(e.target.checked), setRevealed(false))} />
            Blind mode
          </label>
        </div>
        <button type="button" onClick={onClose} className="cursor-pointer border-0 bg-transparent text-muted hover:text-ink">Close</button>
      </div>

      <div className="mb-3 grid gap-2 md:grid-cols-2">
        {([['Output A', left], ['Output B', right]] as const).map(([tag, side]) => (
          <div key={tag} className="rounded-lg border border-line bg-surface p-2.5">
            <div className="mb-1 flex items-center justify-between">
              <span className="font-semibold text-ink">{showIdentity ? `${tag} (${side.name})` : tag}</span>
              {showIdentity && <span className="tabular-nums text-[11px] text-muted">{side.rec.turns}t · {side.rec.usage.output} out</span>}
            </div>
            <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-ink">{firstArtifactText(side.rec)}</pre>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional preference note" className="min-w-44 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink" />
        <button type="button" disabled={saving || Boolean(voted)} onClick={() => vote('A')} className="cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1 font-medium text-ink hover:bg-soft disabled:opacity-50">A is better</button>
        <button type="button" disabled={saving || Boolean(voted)} onClick={() => vote('tie')} className="cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1 font-medium text-muted hover:bg-soft hover:text-ink disabled:opacity-50">Tie</button>
        <button type="button" disabled={saving || Boolean(voted)} onClick={() => vote('B')} className="cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1 font-medium text-ink hover:bg-soft disabled:opacity-50">B is better</button>
        {voted && <span role="status" className="text-accent-ink">{voted}</span>}
      </div>
    </div>
  );
}
