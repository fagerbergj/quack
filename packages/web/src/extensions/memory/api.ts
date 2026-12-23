import { apiFetch, json } from '../../api.ts';

export type SourceKind = 'session' | 'artifact' | 'tool_result';
export type SearchMode = 'rrf' | 'fts' | 'vector';

export type BackfillStatus = {
  running: boolean;
  scanned: number;
  indexed: number;
  skipped: number;
  errors: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastError: string | null;
};

export type MemoryStats = {
  totalChunks: number;
  totalSessions: number;
  sessionChunks: number;
  artifactChunks: number;
  toolResultChunks?: number;
  artifactsByKind: Record<string, number>;
  excludedSessions: number;
  dbBytes: number;
  backfill: BackfillStatus;
};

export type ArchivedSession = {
  sessionKey: string;
  agent: string;
  title: string;
  updatedAt: number;
  date: string;
  chunks: number;
  sourceKinds: SourceKind[];
  artifactKinds: string[];
  excluded: boolean;
};

export type SearchHit = {
  id: string;
  sessionKey: string;
  chunkIdx: number;
  sourceKind: SourceKind;
  artifactKind: string | null;
  title: string;
  heading: string;
  date: string;
  snippet: string;
  urlsCount: number;
  urls: string[];
  score: number;
};

export type SearchResponse = {
  query: string;
  mode: SearchMode;
  hits: SearchHit[];
};

export type ArchiveChunk = {
  chunkIdx: number;
  sourceKind: SourceKind;
  artifactKind: string | null;
  title: string;
  heading: string;
  date: string;
  text: string;
  context?: string;
  urls: string[];
};

export type SessionChunksResponse = {
  sessionKey: string;
  totalChunks: number;
  startIdx: number;
  endIdx: number;
  chunks: ArchiveChunk[];
};

export type ExclusionResult = {
  ok: true;
  sessionKey: string;
  excluded: boolean;
};

const postJson = <T>(path: string, body?: unknown) =>
  apiFetch(`apps/memory${path}`, {
    method: 'POST',
    ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }).then((r) => json<T>(r));

export const getMemoryStats = () => apiFetch('apps/memory/stats').then((r) => json<MemoryStats>(r));

export function listArchivedSessions(opts?: {
  filter?: string;
  sourceKind?: SourceKind;
  limit?: number;
  includeExcluded?: boolean;
}): Promise<ArchivedSession[]> {
  const params = new URLSearchParams();
  if (opts?.filter) params.set('filter', opts.filter);
  if (opts?.sourceKind) params.set('sourceKind', opts.sourceKind);
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts?.includeExcluded !== undefined) params.set('includeExcluded', String(opts.includeExcluded));
  const qs = params.toString();
  return apiFetch(`apps/memory/sessions${qs ? `?${qs}` : ''}`)
    .then((r) => json<{ sessions: ArchivedSession[] }>(r))
    .then((d) => d.sessions);
}

export const searchArchive = (body: {
  query: string;
  mode?: SearchMode;
  sourceKind?: SourceKind;
  artifactKind?: string;
  after?: string;
  before?: string;
  limit?: number;
}) => postJson<SearchResponse>('/search', body);

export function getSessionChunks(sessionKey: string, opts?: { start?: number; end?: number }): Promise<SessionChunksResponse> {
  const params = new URLSearchParams();
  if (opts?.start !== undefined) params.set('start', String(opts.start));
  if (opts?.end !== undefined) params.set('end', String(opts.end));
  const qs = params.toString();
  return apiFetch(`apps/memory/sessions/${encodeURIComponent(sessionKey)}/chunks${qs ? `?${qs}` : ''}`).then((r) =>
    json<SessionChunksResponse>(r),
  );
}

export const excludeSession = (sessionKey: string) =>
  apiFetch(`apps/memory/sessions/${encodeURIComponent(sessionKey)}`, { method: 'DELETE' }).then((r) =>
    json<ExclusionResult>(r),
  );

export const restoreSession = (sessionKey: string) =>
  postJson<ExclusionResult>(`/sessions/${encodeURIComponent(sessionKey)}/restore`);

export const startBackfill = () => postJson<BackfillStatus>('/backfill');
