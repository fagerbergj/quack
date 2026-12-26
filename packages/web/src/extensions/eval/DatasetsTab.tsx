import { useEffect, useState, type SubmitEvent } from 'react';
import { Button, Card, EmptyState, Field, ListCard, PageHeader, Section, Select } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { captureCase, createDataset, getDatasetVersions, patchCase, pinDatasetVersion, type Dataset, type DatasetVersion, type EvalCase, type EvalTrack } from './api.ts';
import { plural, trackLabel } from './format.ts';

const EMPTY_DETAIL: { versions: DatasetVersion[]; drafts: EvalCase[] } = { versions: [], drafts: [] };

export function DatasetDetail({ ds, reload, setError, embedded }: { ds: Dataset; reload: () => void; setError: (m: string) => void; embedded?: boolean }) {
  const { data: detail, error: loadError, reload: reloadDetail } = useLoad(() => getDatasetVersions(ds.id), [ds.id], EMPTY_DETAIL);
  const [sessionKey, setSessionKey] = useState('');
  const [artifactKind, setArtifactKind] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const { versions, drafts } = detail;

  const onCapture = async (e: SubmitEvent) => {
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

  const body = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        {!embedded && (
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="m-0 text-[15px] font-semibold text-ink">{ds.name}</h3>
              <span className="font-mono text-[11px] text-muted tabular-nums">
                {ds.latestVersion > 0 ? `v${ds.latestVersion}` : 'No versions'}
              </span>
            </div>
            <p
              title={drafts.length > 0 ? plural(drafts.length, 'draft') : undefined}
              className="m-0 mt-0.5 text-xs text-muted"
            >
              {trackLabel(ds.track)}
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Field value={note} onChange={(e) => setNote(e.target.value)} placeholder="Version note" />
          <Button variant="primary" onClick={onPin}>Pin v{ds.latestVersion + 1}</Button>
        </div>
      </div>

      <form onSubmit={onCapture} className="grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <Field value={sessionKey} onChange={(e) => setSessionKey(e.target.value)} placeholder="Capture from session key (e.g. github:owner/repo#123)" />
        <Field value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} placeholder="Artifact kind (optional)" className="sm:w-44" />
        <Button type="submit">Capture</Button>
      </form>

      {drafts.length > 0 && (
        <Section title="Draft cases">
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line p-0">
            {drafts.map((c) => (
              <li key={c.hash} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                <span title={c.title} className="min-w-0 flex-1 truncate font-medium text-ink">{c.title}</span>
                <Select
                  compact
                  aria-label={`Label for ${c.title}`}
                  value={ds.track === 'agent' ? (typeof c.labels.quality === 'string' ? c.labels.quality : '') : c.labels.expectedPassed === undefined ? '' : c.labels.expectedPassed ? 'pass' : 'fail'}
                  onChange={(e) => setQuality(c, e.target.value)}
                >
                  <option value="">Unlabeled</option>
                  {ds.track === 'agent' ? <><option value="good">good</option><option value="bad">bad</option></> : <><option value="pass">expect pass</option><option value="fail">expect fail</option></>}
                </Select>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {versions.length > 0 && (
        <Section title="Pinned versions">
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line p-0">
            {versions.map((v) => (
              <li key={v.version} className="flex items-center justify-between gap-3 px-3 py-2 text-xs tabular-nums">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex-none font-mono font-medium text-ink">v{v.version}</span>
                  <span className="truncate text-muted">{v.note || v.createdAt.slice(0, 10)}</span>
                </div>
                <span className="flex-none text-muted">{plural(v.caseHashes.length, 'case')}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );

  if (embedded) return <section aria-label={ds.name} className="flex flex-col gap-4">{body}</section>;
  return <Card as="section" aria-label={ds.name} className="flex flex-col gap-4">{body}</Card>;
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

  const onCreate = async (e: SubmitEvent) => {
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
      <PageHeader
        title="Datasets"
        back={{ label: 'Evals', onClick: onBack }}
        actions={
          <Button variant={creating ? 'secondary' : 'primary'} onClick={() => setCreating((v) => !v)}>
            {creating ? 'Close' : 'New dataset'}
          </Button>
        }
      />

      {creating && (
        <Card>
          <form onSubmit={onCreate} className="grid gap-3 sm:grid-cols-2">
            <Field label="Dataset name" value={name} onChange={(e) => setName(e.target.value)} placeholder="New dataset name" required />
            <Select label="Track" value={track} onChange={(e) => setTrack(e.target.value as EvalTrack)}>
              <option value="judge">Judge</option>
              <option value="agent">Agent</option>
            </Select>
            <Field label="Description" wrapperClassName="sm:col-span-2" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Short description" />
            <div className="flex justify-end gap-2 sm:col-span-2">
              <Button onClick={() => setCreating(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Create dataset</Button>
            </div>
          </form>
        </Card>
      )}

      {datasets.length === 0 ? (
        <EmptyState title="No datasets yet." />
      ) : (
        <>
          <ListCard>
            {datasets.map((d) => {
              const isSelected = selected?.id === d.id;
              const version = d.latestVersion > 0 ? `v${d.latestVersion}` : 'No versions';
              const metaTitle = [trackLabel(d.track), version, d.draftCount > 0 ? plural(d.draftCount, 'draft') : ''].filter(Boolean).join(', ');
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setSelectedId(d.id)}
                    className={`flex min-h-13 w-full cursor-pointer items-center justify-between gap-3 border-0 px-4 py-2.5 text-left transition ${isSelected ? 'bg-soft' : 'bg-transparent hover:bg-soft/60'}`}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span title={d.name} className="truncate text-[14.5px] font-semibold text-ink">{d.name}</span>
                      <span title={d.description || trackLabel(d.track)} className={`truncate text-[12.5px] ${isSelected ? 'text-ink-2' : 'text-muted'}`}>{d.description || trackLabel(d.track)}</span>
                    </span>
                    <span title={metaTitle} className={`flex-none text-xs tabular-nums ${isSelected ? 'text-ink-2' : 'text-muted'}`}>
                      {version}
                    </span>
                  </button>
                </li>
              );
            })}
          </ListCard>
          {selected && <DatasetDetail ds={selected} reload={reload} setError={setError} />}
        </>
      )}
    </div>
  );
}
