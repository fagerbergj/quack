import { useEffect, useState, type FormEvent } from 'react';
import { useLoad } from '../../useLoad.ts';
import { captureCase, createDataset, getDatasetVersions, patchCase, pinDatasetVersion, type Dataset, type DatasetVersion, type EvalCase, type EvalTrack } from './api.ts';
import { BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD, LIST, LIST_ROW, plural, SECTION_HEAD, trackLabel } from './format.ts';
import { BackLink } from './ui.tsx';

const EMPTY_DETAIL: { versions: DatasetVersion[]; drafts: EvalCase[] } = { versions: [], drafts: [] };

export function DatasetDetail({ ds, reload, setError, embedded }: { ds: Dataset; reload: () => void; setError: (m: string) => void; embedded?: boolean }) {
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
    <section aria-label={ds.name} className={embedded ? 'flex flex-col gap-4' : `${CARD} flex flex-col gap-4`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        {!embedded && (
          <div className="min-w-0">
            <h3 className="m-0 text-[15px] font-semibold text-ink">{ds.name}</h3>
            <p className="m-0 mt-0.5 text-xs text-muted tabular-nums">
              {trackLabel(ds.track)} · {ds.latestVersion > 0 ? `v${ds.latestVersion}` : 'No versions'} · {plural(drafts.length, 'draft')}
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Version note" className={FIELD} />
          <button type="button" onClick={onPin} className={BTN_PRIMARY}>Pin v{ds.latestVersion + 1}</button>
        </div>
      </div>

      <form onSubmit={onCapture} className="grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <input value={sessionKey} onChange={(e) => setSessionKey(e.target.value)} placeholder="Capture from session key (e.g. github:owner/repo#123)" className={FIELD} />
        <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} placeholder="Artifact kind (optional)" className={`${FIELD} sm:w-44`} />
        <button type="submit" className={BTN_SECONDARY}>Capture</button>
      </form>

      {drafts.length > 0 && (
        <div>
          <p className={SECTION_HEAD}>Draft cases</p>
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line p-0">
            {drafts.map((c) => (
              <li key={c.hash} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                <span title={c.title} className="min-w-0 flex-1 truncate font-medium text-ink">{c.title}</span>
                <select
                  aria-label={`Label for ${c.title}`}
                  value={ds.track === 'agent' ? String(c.labels.quality ?? '') : c.labels.expectedPassed === undefined ? '' : c.labels.expectedPassed ? 'pass' : 'fail'}
                  onChange={(e) => setQuality(c, e.target.value)}
                  className="h-8 rounded-lg border border-line bg-soft px-2 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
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
          <p className={SECTION_HEAD}>Pinned versions</p>
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line p-0">
            {versions.map((v) => (
              <li key={v.version} className="flex items-center justify-between gap-2 px-3 py-2 text-xs tabular-nums">
                <span className="font-medium text-ink">v{v.version} · {plural(v.caseHashes.length, 'case')}</span>
                <span className="truncate text-muted">{v.note || v.createdAt.slice(0, 10)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function DatasetsTab({ datasets, initialDatasetId, reload, setError, onBack }: {
  datasets: Dataset[]; initialDatasetId?: string; reload: () => void; setError: (m: string) => void; onBack: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [track, setTrack] = useState<EvalTrack>('judge');
  const [description, setDescription] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>(initialDatasetId);

  const selected = datasets.find((d) => d.id === selectedId) ?? datasets[0];

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      const created = await createDataset({ name: name.trim(), track, description });
      setName('');
      setDescription('');
      setCreating(false);
      setSelectedId(created.id);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <BackLink onBack={onBack} />
      <header className="flex items-center justify-between gap-2 px-1">
        <h1 className="m-0 text-[20px] font-bold tracking-[-0.02em] text-ink">Datasets</h1>
        <button type="button" onClick={() => setCreating((v) => !v)} className={creating ? BTN_SECONDARY : BTN_PRIMARY}>
          {creating ? 'Close' : 'New dataset'}
        </button>
      </header>

      {creating && (
        <form onSubmit={onCreate} className={`${CARD} grid gap-3 sm:grid-cols-2`}>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Dataset name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New dataset name" required className={FIELD} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Track
            <select value={track} onChange={(e) => setTrack(e.target.value as EvalTrack)} className={FIELD}>
              <option value="judge">Judge</option>
              <option value="agent">Agent</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2 sm:col-span-2">
            Description
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Short description" className={FIELD} />
          </label>
          <div className="flex justify-end gap-2 sm:col-span-2">
            <button type="button" onClick={() => setCreating(false)} className={BTN_SECONDARY}>Cancel</button>
            <button type="submit" className={BTN_PRIMARY}>Create dataset</button>
          </div>
        </form>
      )}

      {datasets.length === 0 ? (
        <p className="m-0 px-1 text-sm text-muted">No datasets yet.</p>
      ) : (
        <>
          <ul className={LIST}>
            {datasets.map((d) => {
              const isSelected = selected?.id === d.id;
              const version = d.latestVersion > 0 ? `v${d.latestVersion}` : 'No versions';
              const right = [trackLabel(d.track), version, d.draftCount > 0 ? plural(d.draftCount, 'draft') : ''].filter(Boolean).join(' · ');
              return (
                <li key={d.id} className={LIST_ROW}>
                  <button
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setSelectedId(d.id)}
                    className={`flex min-h-13 w-full cursor-pointer items-center justify-between gap-3 border-0 px-4 py-2.5 text-left transition ${LIST_ROW} ${isSelected ? 'bg-soft' : 'bg-transparent hover:bg-soft/60'}`}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span title={d.name} className="truncate text-[14.5px] font-semibold text-ink">{d.name}</span>
                      {d.description && <span title={d.description} className={`truncate text-[12.5px] ${isSelected ? 'text-ink-2' : 'text-muted'}`}>{d.description}</span>}
                    </span>
                    <span className={`flex-none text-xs tabular-nums ${isSelected ? 'text-ink-2' : 'text-muted'}`}>
                      {right}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {selected && <DatasetDetail ds={selected} reload={reload} setError={setError} />}
        </>
      )}
    </div>
  );
}
