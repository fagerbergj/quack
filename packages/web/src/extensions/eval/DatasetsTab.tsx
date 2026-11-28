import { useEffect, useState, type FormEvent } from 'react';
import { useLoad } from '../../useLoad.ts';
import { captureCase, createDataset, getDatasetVersions, patchCase, pinDatasetVersion, type Dataset, type DatasetVersion, type EvalCase, type EvalTrack } from './api.ts';

const EMPTY_DETAIL: { versions: DatasetVersion[]; drafts: EvalCase[] } = { versions: [], drafts: [] };

function DatasetDetail({ ds, reload, setError }: { ds: Dataset; reload: () => void; setError: (m: string) => void }) {
  const { data: detail, error: loadError, reload: reloadDetail } = useLoad(() => getDatasetVersions(ds.id), [ds.id], EMPTY_DETAIL);
  const [sessionKey, setSessionKey] = useState('');
  const [artifactKind, setArtifactKind] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const { versions, drafts } = detail;

  const onCapture = async (e: FormEvent) => {
    e.preventDefault();
    if (!sessionKey.trim()) return;
    try {
      await captureCase({ datasetId: ds.id, sessionKey: sessionKey.trim(), ...(artifactKind.trim() && { artifactKind: artifactKind.trim() }) });
      setSessionKey('');
      setArtifactKind('');
      reloadDetail();
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const onPin = async () => {
    try {
      await pinDatasetVersion(ds.id, note);
      setNote('');
      reloadDetail();
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const setQuality = async (c: EvalCase, value: string) => {
    try {
      const labels = ds.track === 'agent'
        ? { ...c.labels, quality: value || undefined }
        : { ...c.labels, expectedPassed: value === '' ? undefined : value === 'pass' };
      await patchCase(c.hash, { labels });
      reloadDetail();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="mt-3 rounded-[18px] border border-line bg-surface p-4 shadow-card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="m-0 text-[14.5px] font-semibold text-ink">{ds.name}</h3>
          <p className="m-0 text-xs text-muted">{ds.track} · latest v{ds.latestVersion} · {drafts.length} drafts</p>
        </div>
        <div className="flex items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Version note" className="rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-ink" />
          <button type="button" onClick={onPin} className="cursor-pointer rounded-lg border-0 bg-ink px-3 py-1.5 text-xs font-semibold text-canvas">Pin v{ds.latestVersion + 1}</button>
        </div>
      </div>

      <form onSubmit={onCapture} className="mb-3 flex flex-wrap gap-2">
        <input value={sessionKey} onChange={(e) => setSessionKey(e.target.value)} placeholder="Capture from session key (e.g. github:owner/repo#123)" className="min-w-48 flex-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs text-ink" />
        <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} placeholder="Artifact kind (optional)" className="w-40 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs text-ink" />
        <button type="submit" className="cursor-pointer rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-soft">Capture</button>
      </form>

      {drafts.length > 0 && (
        <div className="mb-3">
          <p className="m-0 mb-1.5 text-[11px] font-semibold tracking-wide text-muted uppercase">Draft cases</p>
          <ul className="m-0 list-none divide-y divide-line rounded-xl border border-line p-0">
            {drafts.map((c) => (
              <li key={c.hash} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                <span className="truncate font-medium text-ink">{c.title}</span>
                <select
                  aria-label={`Label for ${c.title}`}
                  value={ds.track === 'agent' ? String(c.labels.quality ?? '') : c.labels.expectedPassed === undefined ? '' : c.labels.expectedPassed ? 'pass' : 'fail'}
                  onChange={(e) => setQuality(c, e.target.value)}
                  className="rounded-md border border-line bg-canvas px-2 py-1 text-xs text-ink"
                >
                  <option value="">Unlabeled</option>
                  {ds.track === 'agent' ? <><option value="good">good</option><option value="bad">bad</option></> : <><option value="pass">expect pass</option><option value="fail">expect fail</option></>}
                </select>
              </li>
            ))}
          </ul>
        </div>
      )}

      {versions.length > 0 && (
        <div>
          <p className="m-0 mb-1.5 text-[11px] font-semibold tracking-wide text-muted uppercase">Pinned versions</p>
          <ul className="m-0 list-none divide-y divide-line rounded-xl border border-line p-0">
            {versions.map((v) => (
              <li key={v.version} className="flex items-center justify-between px-3 py-2 text-xs">
                <span className="font-medium text-ink">v{v.version} · {v.caseHashes.length} cases</span>
                <span className="text-muted">{v.note || v.createdAt.slice(0, 10)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function DatasetsTab({ datasets, reload, setError }: { datasets: Dataset[]; reload: () => void; setError: (m: string) => void }) {
  const [name, setName] = useState('');
  const [track, setTrack] = useState<EvalTrack>('judge');
  const [description, setDescription] = useState('');
  const [selectedId, setSelectedId] = useState<string>();

  const selected = datasets.find((d) => d.id === selectedId) ?? datasets[0];

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      const created = await createDataset({ name: name.trim(), track, description });
      setName('');
      setDescription('');
      setSelectedId(created.id);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div>
      <form onSubmit={onCreate} className="mb-4 flex flex-wrap gap-2 rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New dataset name" className="min-w-40 flex-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs text-ink" />
        <select value={track} onChange={(e) => setTrack(e.target.value as EvalTrack)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs text-ink">
          <option value="judge">Judge</option>
          <option value="agent">Agent</option>
        </select>
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Description" className="min-w-40 flex-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs text-ink" />
        <button type="submit" className="cursor-pointer rounded-lg border-0 bg-ink px-3.5 py-1.5 text-xs font-semibold text-canvas">Create dataset</button>
      </form>

      {datasets.length === 0 ? (
        <p className="text-sm text-muted">No datasets yet.</p>
      ) : (
        <>
          <ul className="m-0 list-none divide-y divide-line rounded-[18px] border border-line bg-surface p-0 shadow-card">
            {datasets.map((d) => (
              <li key={d.id}>
                <button type="button" onClick={() => setSelectedId(d.id)} className={`flex w-full cursor-pointer items-center justify-between border-0 px-4 py-3 text-left ${selected?.id === d.id ? 'bg-soft' : 'bg-transparent hover:bg-soft/60'}`}>
                  <span className="flex items-center gap-2">
                    <span className="text-[14px] font-semibold text-ink">{d.name}</span>
                    <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] text-muted">{d.track}</span>
                  </span>
                  <span className="text-xs tabular-nums text-muted">v{d.latestVersion} · {d.draftCount} drafts</span>
                </button>
              </li>
            ))}
          </ul>
          {selected && <DatasetDetail ds={selected} reload={reload} setError={setError} />}
        </>
      )}
    </div>
  );
}
