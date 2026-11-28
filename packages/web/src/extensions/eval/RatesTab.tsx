import { useState } from 'react';
import { saveModelRate, type DeploymentModelRow } from './api.ts';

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
    <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
      <span className="min-w-44 font-mono text-ink">{row.provider}/{row.modelId}</span>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1 text-muted">In $/1M<input type="number" step="0.01" value={inRate} onChange={(e) => (setInRate(e.target.value), setSaved(false))} className="w-20 rounded-md border border-line bg-canvas px-2 py-1 text-ink" /></label>
        <label className="flex items-center gap-1 text-muted">Cache $/1M<input type="number" step="0.01" value={cacheRate} onChange={(e) => (setCacheRate(e.target.value), setSaved(false))} className="w-20 rounded-md border border-line bg-canvas px-2 py-1 text-ink" /></label>
        <label className="flex items-center gap-1 text-muted">Out $/1M<input type="number" step="0.01" value={outRate} onChange={(e) => (setOutRate(e.target.value), setSaved(false))} className="w-20 rounded-md border border-line bg-canvas px-2 py-1 text-ink" /></label>
        <label className="flex items-center gap-1 text-muted"><input type="checkbox" checked={localEq} onChange={(e) => (setLocalEq(e.target.checked), setSaved(false))} />local-eq</label>
        <button type="button" onClick={save} className="cursor-pointer rounded-lg border border-line bg-canvas px-3 py-1 font-medium text-ink hover:bg-soft">Save</button>
        {saved && <span role="status" className="text-accent-ink">Saved</span>}
      </div>
    </li>
  );
}

export function RatesTab({ models, reload, setError }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void }) {
  if (!models.length) return <p className="text-sm text-muted">No deployment models configured.</p>;
  return (
    <ul className="m-0 list-none divide-y divide-line rounded-[18px] border border-line bg-surface p-0 shadow-card">
      {models.map((m) => <RateRow key={`${m.provider}/${m.modelId}`} row={m} reload={reload} setError={setError} />)}
    </ul>
  );
}
