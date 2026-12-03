import { useState } from 'react';
import { Button, Field } from '../../ui/index.ts';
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
    <div role="region" aria-label="Side-by-side A/B diff" className="flex flex-col gap-3 rounded-xl border border-line bg-soft p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="font-semibold text-ink">A/B Diff: {caseTitle}</span>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-2">
            <input type="checkbox" checked={blind} onChange={(e) => (setBlind(e.target.checked), setRevealed(false))} />
            Blind mode
          </label>
        </div>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </div>

      <div className="grid gap-2.5 md:grid-cols-2">
        {([['Output A', left], ['Output B', right]] as const).map(([tag, side]) => (
          <div key={tag} className="rounded-xl border border-line bg-surface p-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-semibold text-ink">{showIdentity ? `${tag} (${side.name})` : tag}</span>
              {showIdentity && <span className="tabular-nums text-[11px] text-muted">{side.rec.turns}t · {side.rec.usage.output} out</span>}
            </div>
            <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-ink">{firstArtifactText(side.rec)}</pre>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Field value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional preference note" className="min-w-44 flex-1 bg-surface text-xs" />
        <Button disabled={saving || Boolean(voted)} onClick={() => vote('A')}>A is better</Button>
        <Button disabled={saving || Boolean(voted)} onClick={() => vote('tie')}>Tie</Button>
        <Button disabled={saving || Boolean(voted)} onClick={() => vote('B')}>B is better</Button>
        {voted && <span role="status" className="font-medium text-accent-ink">{voted}</span>}
      </div>
    </div>
  );
}
