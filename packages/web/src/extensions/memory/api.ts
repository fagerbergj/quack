import { createClient } from '../../api.ts';

const api = createClient('apps/memory');
const enc = encodeURIComponent;

export type SourceKind = 'session' | 'artifact' | 'tool_result';
export type SearchMode = 'rrf' | 'fts' | 'vector';

export type BackfillStatus = { running: boolean; scanned: number; indexed: number; skipped: number; errors: number; startedAt: number | null; finishedAt: number | null; lastError: string | null };
export type MemoryStats = { totalChunks: number; totalSessions: number; sessionChunks: number; artifactChunks: number; toolResultChunks?: number; artifactsByKind: Record<string, number>; excludedSessions: number; dbBytes: number; backfill: BackfillStatus };
export type ArchivedSession = { sessionKey: string; agent: string; title: string; updatedAt: number; date: string; chunks: number; sourceKinds: SourceKind[]; artifactKinds: string[]; excluded: boolean };
export type SearchHit = { id: string; sessionKey: string; chunkIdx: number; sourceKind: SourceKind; artifactKind: string | null; title: string; heading: string; date: string; snippet: string; urlsCount: number; urls: string[]; score: number };
export type SearchResponse = { query: string; mode: SearchMode; hits: SearchHit[] };
export type ArchiveChunk = { chunkIdx: number; sourceKind: SourceKind; artifactKind: string | null; title: string; heading: string; date: string; text: string; context?: string; urls: string[] };
export type SessionChunksResponse = { sessionKey: string; totalChunks: number; startIdx: number; endIdx: number; chunks: ArchiveChunk[] };
export type ExclusionResult = { ok: true; sessionKey: string; excluded: boolean };

export const getMemoryStats = () => api.get<MemoryStats>('/stats');
export const listArchivedSessions = (opts?: { filter?: string; sourceKind?: SourceKind; limit?: number; includeExcluded?: boolean }) =>
  api.get<{ sessions: ArchivedSession[] }>('/sessions', opts).then((d) => d.sessions);
export const searchArchive = (body: { query: string; mode?: SearchMode; sourceKind?: SourceKind; artifactKind?: string; after?: string; before?: string; limit?: number }) =>
  api.post<SearchResponse>('/search', body);
export const getSessionChunks = (sessionKey: string, opts?: { start?: number; end?: number }) =>
  api.get<SessionChunksResponse>(`/sessions/${enc(sessionKey)}/chunks`, opts);
export const excludeSession = (sessionKey: string) => api.del<ExclusionResult>(`/sessions/${enc(sessionKey)}`);
export const restoreSession = (sessionKey: string) => api.post<ExclusionResult>(`/sessions/${enc(sessionKey)}/restore`);
export const startBackfill = () => api.post<BackfillStatus>('/backfill');
