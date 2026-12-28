import { useState } from 'react';
import { errMsg } from '../../format.ts';
import { Button, Card, EmptyState, Field, PageHeader, Switch } from '../../ui/index.ts';
import { useMedia } from '../../useDesktop.ts';
import { saveModelRate, type DeploymentModelRow } from './api.ts';
import { fmtCost } from './format.ts';

const SAMPLE_FORMULA = 'Estimated cost for 100k input + 100k cache read + 20k output tokens';
const RATE_FIELDS = [['inRate', 'In $/1M'], ['cacheRate', 'Cache $/1M'], ['outRate', 'Out $/1M']] as const;

type RateDraft = { inRate: string; cacheRate: string; outRate: string; localEq: boolean; saved: boolean };
type RateItemProps = { row: DeploymentModelRow; draft: RateDraft; onChange: (patch: Partial<RateDraft>) => void; onSave: () => void };

const initialDraft = (row: DeploymentModelRow): RateDraft => ({
  inRate: String(row.rate?.inputPerMillion ?? 0),
  cacheRate: String(row.rate?.cacheReadPerMillion ?? 0),
  outRate: String(row.rate?.outputPerMillion ?? 0),
  localEq: Boolean(row.rate?.localEquivalent),
  saved: false,
});

function estimateSampleCost(d: RateDraft): number {
  const pos = (v: string) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  return (pos(d.inRate) * 100_000 + pos(d.cacheRate) * 100_000 + pos(d.outRate) * 20_000) / 1_000_000;
}

function RateRow({ row, draft, onChange, onSave }: RateItemProps) {
  return (
    <tr>
      <td className="py-2.5 pr-3 font-mono text-[13px] font-medium text-ink whitespace-nowrap">{row.provider}/{row.modelId}</td>
      {RATE_FIELDS.map(([key, label]) => (
        <td key={key} className="py-2.5 pr-2">
          <Field aria-label={label} type="number" step="0.01" value={draft[key]} onChange={(e) => onChange({ [key]: e.target.value })} className="w-24 text-right font-mono text-xs tabular-nums" />
        </td>
      ))}
      <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-ink-2 whitespace-nowrap" title={SAMPLE_FORMULA}>{fmtCost(estimateSampleCost(draft))}</td>
      <td className="py-2.5 pr-3 text-center">
        <Switch label="Local equivalent" checked={draft.localEq} onChange={(localEq) => onChange({ localEq })} />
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
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-[13.5px] font-semibold text-ink [overflow-wrap:anywhere]">{row.provider}/{row.modelId}</span>
        <span title={SAMPLE_FORMULA} className="font-mono text-xs tabular-nums text-ink-2">Est. sample: <strong className="text-ink">{fmtCost(estimateSampleCost(draft))}</strong></span>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {RATE_FIELDS.map(([key, label]) => (
          <Field key={key} label={label} type="number" step="0.01" value={draft[key]} onChange={(e) => onChange({ [key]: e.target.value })} className="w-full text-right font-mono text-sm tabular-nums" />
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="inline-flex min-h-11 items-center gap-2 text-xs font-medium text-ink-2">
          <Switch label="Local equivalent" checked={draft.localEq} onChange={(localEq) => onChange({ localEq })} />
          <span aria-hidden="true">Local equivalent</span>
        </span>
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
    const [d, key] = [draftOf(row), keyOf(row)];
    try {
      await saveModelRate({
        provider: row.provider, modelId: row.modelId,
        inputPerMillion: Number(d.inRate) || 0, cacheReadPerMillion: Number(d.cacheRate) || 0,
        cacheWritePerMillion: row.rate?.cacheWritePerMillion ?? 0, outputPerMillion: Number(d.outRate) || 0,
        reasoningPerMillion: row.rate?.reasoningPerMillion ?? 0, localEquivalent: d.localEq,
      });
      setDrafts((prev) => ({ ...prev, [key]: { ...(prev[key] ?? initialDraft(row)), saved: true } }));
      reload();
    } catch (err) { setError(errMsg(err)); }
  };
  return { keyOf, draftOf, update, save };
}

export function RatesTab({ models, reload, setError, onBack }: { models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void }) {
  const isSm = useMedia('(min-width: 640px)');
  const { keyOf, draftOf, update, save } = useRatesDrafts(reload, setError);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Model rates" back={{ label: 'Evals', onClick: onBack }} />
      {!models.length ? <EmptyState title="No deployment models configured." /> : isSm ? (
        <Card padding="none" className="overflow-x-auto">
          <table className="hidden w-full border-collapse text-left text-xs sm:table">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2.5 pr-3 pl-4 font-medium">Model</th>
                {RATE_FIELDS.map(([, label]) => <th key={label} className="py-2.5 pr-2 text-right font-medium whitespace-nowrap">{label}</th>)}
                <th className="py-2.5 pr-3 text-right font-medium whitespace-nowrap" title={SAMPLE_FORMULA}>
                  Est. sample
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
