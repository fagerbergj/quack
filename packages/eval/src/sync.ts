import { blobRefsInBody, type BlobStore } from './blobs.ts';
import type { EvalStore } from './store.ts';
import type { Dataset, DatasetVersion, EvalCase, EvalRun, EvalTrial } from './types.ts';

export type SyncRequest = {
  upstreamUrl: string;
  token?: string;
  datasetIdOrName: string;
  version?: number;
  baselineRunId?: string;
};

export type SyncResult = {
  datasetId: string;
  version: number;
  casesImported: number;
  blobsFetched: number;
  baselineRunId?: string;
};

const blobRefsOf = (cases: EvalCase[]): string[] => [...new Set(cases.flatMap((c) => blobRefsInBody(c.body as unknown as Record<string, unknown>)))];

/** Pulls a pinned dataset version, its content-addressed blobs, and an optional stored baseline from an upstream Quack server. */
export async function syncFromUpstream(req: SyncRequest, store: EvalStore, blobs: BlobStore, fetchImpl: typeof fetch = fetch): Promise<SyncResult> {
  const base = req.upstreamUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = req.token ? { authorization: `Bearer ${req.token}` } : {};
  const getJson = async <T>(path: string): Promise<T> => {
    const res = await fetchImpl(`${base}${path}`, { headers });
    if (!res.ok) throw new Error(`upstream GET ${path}: HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };

  const ds = await getJson<Dataset>(`/datasets/${encodeURIComponent(req.datasetIdOrName)}`);
  const targetVersion = req.version ?? ds.latestVersion;
  if (targetVersion < 1) throw new Error(`upstream dataset ${ds.name} has no pinned versions`);
  const verPayload = await getJson<{ version: DatasetVersion; cases: EvalCase[] }>(`/datasets/${encodeURIComponent(ds.id)}/versions/${targetVersion}`);
  let blobsFetched = 0;
  for (const hash of blobRefsOf(verPayload.cases)) {
    if (blobs.has(hash)) continue;
    const res = await fetchImpl(`${base}/blobs/${hash}`, { headers });
    if (!res.ok) throw new Error(`upstream blob ${hash}: HTTP ${res.status}`);
    const actual = blobs.put(Buffer.from(await res.arrayBuffer()));
    if (actual !== hash) throw new Error(`upstream blob ${hash} hash mismatch: got ${actual}`);
    blobsFetched++;
  }
  store.importDatasetVersion(ds, verPayload.version, verPayload.cases);
  let baselineRunId: string | undefined;
  if (req.baselineRunId) {
    const run = await getJson<EvalRun>(`/runs/${encodeURIComponent(req.baselineRunId)}`);
    const { trials } = await getJson<{ trials: EvalTrial[] }>(`/runs/${encodeURIComponent(req.baselineRunId)}/trials`);
    store.importRun(run, trials);
    baselineRunId = run.id;
  }
  return { datasetId: ds.id, version: targetVersion, casesImported: verPayload.cases.length, blobsFetched, ...(baselineRunId && { baselineRunId }) };
}
