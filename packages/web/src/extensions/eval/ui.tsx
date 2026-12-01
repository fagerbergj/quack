import type { Dataset, EvalTrack } from './api.ts';
import { FIELD, SEG_BTN, SEG_WRAP } from './format.ts';

export const ICON_BTN = 'relative z-10 grid h-11 w-10 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-link';
export const MENU_ITEM = 'flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13.5px] hover:bg-soft focus-visible:bg-soft focus-visible:outline-none';

export function BackLink({ label = 'Evals', onBack }: { label?: string; onBack: () => void }) {
  return (
    <button type="button" onClick={onBack} className="inline-flex min-h-11 cursor-pointer items-center self-start border-0 bg-transparent p-0 text-[14px] font-medium text-link hover:underline">
      ‹ {label}
    </button>
  );
}

export function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className={SEG_WRAP}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)} className={SEG_BTN(value === v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export function ToggleChip({ active, onToggle, children }: { active: boolean; onToggle: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onToggle}
      className={`min-h-10 cursor-pointer rounded-[10px] border px-3 text-[13px] font-medium transition sm:min-h-[34px] ${active ? 'border-accent bg-soft font-semibold text-accent-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink'}`}
    >
      {children}
    </button>
  );
}

export function pickPinnedDataset(datasets: Dataset[], track: EvalTrack, datasetId: string) {
  const matching = datasets.filter((d) => d.track === track && d.latestVersion > 0);
  const chosenId = datasetId && matching.some((d) => d.id === datasetId) ? datasetId : (matching[0]?.id ?? '');
  return { matching, chosenId };
}

export function TrackDatasetFields({ track, onTrack, datasetId, onDataset, matching }: {
  track: EvalTrack; onTrack: (t: EvalTrack) => void; datasetId: string; onDataset: (id: string) => void; matching: Dataset[];
}) {
  return (
    <>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Track
        <select value={track} onChange={(e) => onTrack(e.target.value as EvalTrack)} className={FIELD}>
          <option value="judge">Judge</option>
          <option value="agent">Agent</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Dataset
        <select value={datasetId} onChange={(e) => onDataset(e.target.value)} className={FIELD}>
          {matching.length === 0 && <option value="">No pinned datasets</option>}
          {matching.map((d) => <option key={d.id} value={d.id}>{d.name} (v{d.latestVersion})</option>)}
        </select>
      </label>
    </>
  );
}
