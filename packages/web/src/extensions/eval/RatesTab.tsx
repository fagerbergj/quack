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

type RateDraft = { inRate: string; cacheRate: string; outRate: string; localEq: boolean; saved: boolean };
type RateItemProps = { row: DeploymentModelRow; draft: RateDraft; onChange: (patch: Partial<RateDraft>) => void; onSave: () => void };

const initialDraft = (row: DeploymentModelRow): RateDraft => ({
  inRate: String(row.rate?.inputPerMillion ?? 0),
  cacheRate: String(row.rate?.cacheReadPerMillion ?? 0),
  outRate: String(row.rate?.outputPerMillion ?? 0),
  localEq: Boolean(row.rate?.localEquivalent),
  saved: false,
});

function estimateSampleCost(draft: RateDraft): number {
  const clean = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return (clean(draft.inRate) * SAMPLE_IN + clean(draft.cacheRate) * SAMPLE_CACHE + clean(draft.outRate) * SAMPLE_OUT) / 1_000_000;
}

function RateRow({ row, draft, onChange, onSave }: RateItemProps) {
  const est = fmtCost(estimateSampleCost(draft));
  return (
    <tr>
      <td className="py-2.5 pr-3 font-mono text-[13px] font-medium text-ink whitespace-nowrap">
        {row.provider}/{row.modelId}
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="In $/1M" type="number" step="0.01" value={draft.inRate} onChange={(e) => onChange({ inRate: e.target.value })} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Cache $/1M" type="number" step="0.01" value={draft.cacheRate} onChange={(e) => onChange({ cacheRate: e.target.value })} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-2">
        <input aria-label="Out $/1M" type="number" step="0.01" value={draft.outRate} onChange={(e) => onChange({ outRate: e.target.value })} className={NUM_INPUT} />
      </td>
      <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-ink-2 whitespace-nowrap" title={SAMPLE_LABEL}>
        {est}
      </td>
      <td className="py-2.5 pr-3 text-center">
        <input type="checkbox" aria-label="Local equivalent" checked={draft.localEq} onChange={(e) => onChange({ localEq: e.target.checked })} className="size-4 cursor-pointer accent-accent" />
      </td>
      <td className="py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          {draft.saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
          <Button size="sm" onClick={onSave}>Save</Button>
        </div>
      </td>
    </tr>
  );
}

function RateCard({ row, draft, onChange, onSave }: RateItemProps) {
  const est = fmtCost(estimateSampleCost(draft));
  const name = `${row.provider}/${row.modelId}`;
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-[13.5px] font-semibold text-ink [overflow-wrap:anywhere]">{name}</span>
        <span className="font-mono text-xs tabular-nums text-ink-2">{SAMPLE_LABEL}: <strong className="text-ink">{est}</strong></span>
      </div>
      <div className="grid grid-cols-1 gap-2.5">
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          In $/1M
          <input type="number" step="0.01" value={draft.inRate} onChange={(e) => onChange({ inRate: e.target.value })} className={CARD_INPUT} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          Cache $/1M
          <input type="number" step="0.01" value={draft.cacheRate} onChange={(e) => onChange({ cacheRate: e.target.value })} className={CARD_INPUT} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          Out $/1M
          <input type="number" step="0.01" value={draft.outRate} onChange={(e) => onChange({ outRate: e.target.value })} className={CARD_INPUT} />
        </label>
      </div>
      <div className="flex items-center justify-between gap-2 pt-1">
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-ink-2">
          <input type="checkbox" checked={draft.localEq} onChange={(e) => onChange({ localEq: e.target.checked })} className="size-4 cursor-pointer accent-accent" />
          Local equivalent
        </label>
        <div className="inline-flex items-center gap-2">
          {draft.saved && <span role="status" className="text-xs font-medium text-accent-ink">Saved</span>}
          <Button size="sm" onClick={onSave}>Save</Button>
        </div>
      </div>
    </Card>
  );
}

// Lifted above the viewport branch so resizing across 640px preserves unsaved rate edits.
function useRatesDrafts(reload: () => void, setError: (m: string) => void) {
  const [drafts, setDrafts] = useState<Record<string, RateDraft>>({});
  const keyOf = (row: DeploymentModelRow) => `${row.provider}/${row.modelId}`;
  const draftOf = (row: DeploymentModelRow) => drafts[keyOf(row)] ?? initialDraft(row);
  const update = (row: DeploymentModelRow, patch: Partial<RateDraft>) => {
    const key = keyOf(row);
    setDrafts((prev) => ({ ...prev, [key]: { ...(prev[key] ?? initialDraft(row)), ...patch, saved: false } }));
  };
  const save = async (row: DeploymentModelRow) => {
    const d = draftOf(row);
    const key = keyOf(row);
    try {
      await saveModelRate({
        provider: row.provider, modelId: row.modelId,
        inputPerMillion: Number(d.inRate) || 0, cacheReadPerMillion: Number(d.cacheRate) || 0,
        cacheWritePerMillion: row.rate?.cacheWritePerMillion ?? 0,
        outputPerMillion: Number(d.outRate) || 0,
        reasoningPerMillion: row.rate?.reasoningPerMillion ?? 0,
        localEquivalent: d.localEq,
      });
      setDrafts((prev) => ({ ...prev, [key]: { ...(prev[key] ?? initialDraft(row)), saved: true } }));
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return { keyOf, draftOf, update, save };
}

export function RatesTab({ models, reload, setError, onBack }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void }) {
  const isSm = useMedia('(min-width: 640px)');
  const { keyOf, draftOf, update, save } = useRatesDrafts(reload, setError);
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
              {models.map((m) => <RateRow key={keyOf(m)} row={m} draft={draftOf(m)} onChange={(p) => update(m, p)} onSave={() => void save(m)} />)}
            </tbody>
          </table>
        </Card>
      ) : (
        <div className="flex flex-col gap-3 sm:hidden">
          {models.map((m) => <RateCard key={keyOf(m)} row={m} draft={draftOf(m)} onChange={(p) => update(m, p)} onSave={() => void save(m)} />)}
        </div>
      )}
    </div>
  );
}
