import { Select } from '../../ui/index.ts';
import type { Dataset, EvalTrack } from './api.ts';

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
      <Select label="Track" value={track} onChange={(e) => onTrack(e.target.value as EvalTrack)}>
        <option value="judge">Judge</option>
        <option value="agent">Agent</option>
      </Select>
      <Select label="Dataset" value={datasetId} onChange={(e) => onDataset(e.target.value)}>
        {matching.length === 0 && <option value="">No pinned datasets</option>}
        {matching.map((d) => <option key={d.id} value={d.id}>{d.name} (v{d.latestVersion})</option>)}
      </Select>
    </>
  );
}
