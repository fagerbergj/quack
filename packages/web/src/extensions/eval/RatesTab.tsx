import { useState } from 'react';
import { Button, Card, EmptyState, PageHeader } from '../../ui/index.ts';
import { useMedia } from '../../useDesktop.ts';
import { saveModelRate, type DeploymentModelRow } from './api.ts';
import { fmtCost } from './format.ts';

const NUM_INPUT = 'focus-ring min-h-9 w-24 rounded-lg border border-line bg-soft px-2.5 py-1 text-right font-mono text-xs tabular-nums text-ink focus:border-accent focus:bg-surface';
const CARD_INPUT = 'focus-ring min-h-11 w-full rounded-lg border border-line bg-soft px-3 py-2 text-right font-mono text-sm tabular-nums text-ink focus:border-accent focus:bg-surface';

const SAMPLE_IN = 100_000;
const SAMPLE_CACHE = 100_000;
const SAMPLE_OUT = 20_000;
const SAMPLE_LABEL = 'Est. /100k in + 100k cache + 20k out';

function estimateSampleCost(inRate: string, cacheRate: string, outRate: string): number {
  const clean = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return (clean(inRate) * SAMPLE_IN + clean(cacheRate) * SAMPLE_CACHE + clean(outRate) * SAMPLE_OUT) / 1_000_000;
}

function useRateEditor(row: DeploymentModelRow, reload: () => void, setError: (m: string) => void) {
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

  const est = fmtCost(estimateSampleCost(inRate, cacheRate, outRate));
  return {
    inRate, outRate, cacheRate, localEq, saved, est, save,
    setIn: (v: string) => (setInRate(v), setSaved(false)),
    setCache: (v: string) => (setCacheRate(v), setSaved(false)),
    setOut: (v: string) => (setOutRate(v), setSaved(false)),
    setLocal: (v: boolean) => (setLocalEq(v), setSaved(false)),
  };
}

function RateRow({ row, reload, setError }: { row: DeploymentModelRow; reload: () => void; setError: (m: string) => void }) {
  const ed = useRateEditor(row, reload, setError);
  return (
    <tr>
      <td className="py-2.5 pr-3 font-mono text-[13px] font-medium text-ink whitespace-nowrap">
        {row.provider}/{row.modelId}
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="In $/1M" type="number" step="0.01" value={ed.inRate} onChange={(e) => ed.setIn(e.target.value)} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Cache $/1M" type="number" step="0.01" value={ed.cacheRate} onChange={(e) => ed.setCache(e.target.value)} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Out $/1M" type="number" step="0.01" value={ed.outRate} onChange={(e) => ed.setOut(e.target.value)} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-ink-2 whitespace-nowrap" title={SAMPLE_LABEL}>
        {ed.est}
      </td>
      <td className="py-2.5 pr-3 text-center">
        <input type="checkbox" aria-label="Local equivalent" checked={ed.localEq} onChange={(e) => ed.setLocal(e.target.checked)} className="size-4 cursor-pointer accent-accent" />
      </td>
      <td className="py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          {ed.saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
          <Button size="sm" onClick={ed.save}>Save</Button>
        </div>
      </td>
    </tr>
  );
}

function RateCard({ row, reload, setError }: { row: DeploymentModelRow; reload: () => void; setError: (m: string) => void }) {
  const ed = useRateEditor(row, reload, setError);
  const name = `${row.provider}/${row.modelId}`;
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-[13.5px] font-semibold text-ink [overflow-wrap:anywhere]">{name}</span>
        <span className="font-mono text-xs tabular-nums text-ink-2">{SAMPLE_LABEL}: <strong className="text-ink">{ed.est}</strong></span>
      </div>
      <div className="grid grid-cols-1 gap-2.5">
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          In $/1M
          <input type="number" step="0.01" value={ed.inRate} onChange={(e) => ed.setIn(e.target.value)} className={CARD_INPUT} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          Cache $/1M
          <input type="number" step="0.01" value={ed.cacheRate} onChange={(e) => ed.setCache(e.target.value)} className={CARD_INPUT} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          Out $/1M
          <input type="number" step="0.01" value={ed.outRate} onChange={(e) => ed.setOut(e.target.value)} className={CARD_INPUT} />
        </label>
      </div>
      <div className="flex items-center justify-between gap-2 pt-1">
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-ink-2">
          <input type="checkbox" checked={ed.localEq} onChange={(e) => ed.setLocal(e.target.checked)} className="size-4 cursor-pointer accent-accent" />
          Local equivalent
        </label>
        <div className="inline-flex items-center gap-2">
          {ed.saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
          <Button size="sm" onClick={ed.save}>Save</Button>
        </div>
      </div>
    </Card>
  );
}

export function RatesTab({ models, reload, setError, onBack }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void }) {
  const isSm = useMedia('(min-width: 640px)');
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Model rates" back={{ label: 'Evals', onClick: onBack }} />
      {!models.length ? (
        <EmptyState title="No deployment models configured." />
      ) : isSm ? (
        <Card padding="none" className="overflow-x-auto">
          <table className="hidden w-full border-collapse text-left text-xs sm:table">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2.5 pr-3 pl-4 font-medium">Model</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">In $/1M</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">Cache $/1M</th>
                <th className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">Out $/1M</th>
                <th className="py-2.5 pr-3 text-right font-medium whitespace-nowrap" title={SAMPLE_LABEL}>
                  Est. sample
                  <span className="block text-[10px] font-normal">100k in + 100k cache + 20k out</span>
                </th>
                <th className="py-2.5 pr-3 text-center font-medium whitespace-nowrap">Local equiv.</th>
                <th className="py-2.5 pr-4 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line [&>tr>td:first-child]:pl-4 [&>tr>td:last-child]:pr-4">
              {models.map((m) => <RateRow key={`${m.provider}/${m.modelId}`} row={m} reload={reload} setError={setError} />)}
            </tbody>
          </table>
        </Card>
      ) : (
        <div className="flex flex-col gap-3 sm:hidden">
          {models.map((m) => <RateCard key={`${m.provider}/${m.modelId}`} row={m} reload={reload} setError={setError} />)}
        </div>
      )}
    </div>
  );
}
