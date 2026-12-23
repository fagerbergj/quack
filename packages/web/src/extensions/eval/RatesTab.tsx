import { useState } from 'react';
import { Button, Card, EmptyState, PageHeader } from '../../ui/index.ts';
import { saveModelRate, type DeploymentModelRow } from './api.ts';

const NUM_INPUT = 'focus-ring min-h-9 w-24 rounded-lg border border-line bg-soft px-2.5 py-1 text-right font-mono text-xs tabular-nums text-ink focus:border-accent focus:bg-surface';

function RateRow({ row, reload, setError }: { row: DeploymentModelRow; reload: () => void; setError: (m: string) => void }) {
  const [inRate, setInRate] = useState(String(row.rate?.inputPerMillion ?? 0));
  const [outRate, setOutRate] = useState(String(row.rate?.outputPerMillion ?? 0));
  const [cacheRate, setCacheRate] = useState(String(row.rate?.cacheReadPerMillion ?? 0));
  const [localEq, setLocalEq] = useState(Boolean(row.rate?.localEquivalent));
  const [saved, setSaved] = useState(false);

  const save = async () => {
    try {
      await saveModelRate({
        provider: row.provider, modelId: row.modelId,
        inputPerMillion: Number(inRate) || 0, cacheReadPerMillion: Number(cacheRate) || 0,
        cacheWritePerMillion: row.rate?.cacheWritePerMillion ?? 0,
        outputPerMillion: Number(outRate) || 0,
        reasoningPerMillion: row.rate?.reasoningPerMillion ?? 0,
        localEquivalent: localEq,
      });
      setSaved(true);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <tr>
      <td className="py-2.5 pr-3 font-mono text-[13px] font-medium text-ink whitespace-nowrap">
        {row.provider}/{row.modelId}
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="In $/1M" type="number" step="0.01" value={inRate} onChange={(e) => (setInRate(e.target.value), setSaved(false))} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Cache $/1M" type="number" step="0.01" value={cacheRate} onChange={(e) => (setCacheRate(e.target.value), setSaved(false))} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Out $/1M" type="number" step="0.01" value={outRate} onChange={(e) => (setOutRate(e.target.value), setSaved(false))} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-3 text-center">
        <input type="checkbox" aria-label="Local equivalent" checked={localEq} onChange={(e) => (setLocalEq(e.target.checked), setSaved(false))} className="size-4 cursor-pointer accent-accent" />
      </td>
      <td className="py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          {saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
          <Button size="sm" onClick={save}>Save</Button>
        </div>
      </td>
    </tr>
  );
}

export function RatesTab({ models, reload, setError, onBack }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Model rates" back={{ label: 'Evals', onClick: onBack }} />
      {!models.length ? (
        <EmptyState title="No deployment models configured." />
      ) : (
        <Card padding="none" className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2.5 pr-3 pl-4 font-medium">Model</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">In $/1M</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">Cache $/1M</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">Out $/1M</th>
                <th className="py-2.5 pr-3 text-center font-medium whitespace-nowrap">Local equiv.</th>
                <th className="py-2.5 pr-4 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line [&>tr>td:first-child]:pl-4 [&>tr>td:last-child]:pr-4">
              {models.map((m) => <RateRow key={`${m.provider}/${m.modelId}`} row={m} reload={reload} setError={setError} />)}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
