import { useState } from 'react';
import { saveModelRate, type DeploymentModelRow } from './api.ts';
import { BTN_SECONDARY, FIELD, LIST, LIST_ROW } from './format.ts';
import { BackLink } from './ui.tsx';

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
    <li className={`flex flex-col gap-3 px-4 py-3.5 ${LIST_ROW}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[13.5px] font-semibold text-ink">{row.provider}/{row.modelId}</span>
        <div className="flex items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
            <input type="checkbox" checked={localEq} onChange={(e) => (setLocalEq(e.target.checked), setSaved(false))} />
            Local equiv.
          </label>
          <button type="button" onClick={save} className={BTN_SECONDARY}>Save</button>
          {saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <label className="flex flex-col gap-1 text-xs text-muted">
          In $/1M
          <input type="number" step="0.01" value={inRate} onChange={(e) => (setInRate(e.target.value), setSaved(false))} className={`${FIELD} tabular-nums`} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          Cache $/1M
          <input type="number" step="0.01" value={cacheRate} onChange={(e) => (setCacheRate(e.target.value), setSaved(false))} className={`${FIELD} tabular-nums`} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          Out $/1M
          <input type="number" step="0.01" value={outRate} onChange={(e) => (setOutRate(e.target.value), setSaved(false))} className={`${FIELD} tabular-nums`} />
        </label>
      </div>
    </li>
  );
}

export function RatesTab({ models, reload, setError, onBack }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      <BackLink onBack={onBack} />
      <h1 className="m-0 px-1 text-[20px] font-bold tracking-[-0.02em] text-ink">Model rates</h1>
      {!models.length ? (
        <p className="m-0 px-1 text-sm text-muted">No deployment models configured.</p>
      ) : (
        <ul className={LIST}>
          {models.map((m) => <RateRow key={`${m.provider}/${m.modelId}`} row={m} reload={reload} setError={setError} />)}
        </ul>
      )}
    </div>
  );
}
