import { apiFetch, json, listAll, startSession, type Approval, type SealedArtifact } from '../../api.ts';
import type { Marking, StandOf } from '../../extension.ts';
import type { Row } from '../../sessions.ts';
import type { Mark as RowMark } from '../../StatusIcon.tsx';

export type MockupVersionStatus = 'draft' | 'proposed' | 'approved' | 'changes_requested';

export type MockupVersion = {
  version: number;
  status: MockupVersionStatus;
};

export type MockupRecord = {
  key: string;
  title: string;
  draft?: number;
  proposed?: number;
  approved?: number;
  changesRequested?: number;
  pendingApproval: boolean;
};

export type MockupRowItem = {
  key: string;
  name: string;
  version?: number;
  mark: RowMark;
  status: string;
  approved: boolean;
};

const MARKS: Record<MockupVersionStatus, Marking & { state: string }> = {
  approved: { mark: 'ok', status: 'Approved', state: 'approved' },
  proposed: { mark: 'you', status: 'Waiting on you', state: 'proposed' },
  changes_requested: { mark: 'bad', status: 'Changes asked', state: 'changes_requested' },
  draft: { mark: 'draft', status: 'Draft', state: 'draft' },
};

/** Fetches all active Mockup Studio session summaries from the mockups app. */
export async function mockupRecords(): Promise<ReadonlyMap<string, MockupRecord>> {
  try {
    const items = await listAll<MockupRecord>('apps/mockups/mockups', 'mockups');
    return new Map(items.map((m) => [m.key, m]));
  } catch {
    return new Map();
  }
}

/** Fetches per-version standing for one Mockup Studio session. */
export async function mockupVersions(sessionKey: string): Promise<ReadonlyMap<number, MockupVersionStatus> | undefined> {
  try {
    const res = await json<{ versions?: MockupVersion[] }>(await apiFetch(`apps/mockups/mockups/${encodeURIComponent(sessionKey)}`));
    return new Map((res.versions ?? []).map((v) => [v.version, v.status]));
  } catch {
    return undefined;
  }
}

/** Converts version statuses + live open approvals into a StandOf callback for VersionMenu and Studio. */
export function standOf(versions: ReadonlyMap<number, MockupVersionStatus>): StandOf {
  return (a: SealedArtifact, approvals: Approval[]) => {
    const pending = approvals.some((p) => p.tool === 'propose_mockup' && Number((p.args as { version?: unknown })?.version) === a.version);
    const status: MockupVersionStatus = pending ? 'proposed' : (versions.get(a.version) ?? 'draft');
    return MARKS[status];
  };
}

/** Starts a new Mockup Studio session from the #/mockups modal. */
export async function startMockup(description: string): Promise<string> {
  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const key = `mockups:${id}`;
  await startSession(key, 'quack', description.trim());
  return key;
}

/** Builds display rows for #/mockups by combining live session rows with mockups app records. */
export function mockupRowOf(row: Row, rec: MockupRecord | undefined): MockupRowItem {
  const name = rec?.title || row.title || 'New mockup';
  const version = rec?.draft ?? rec?.approved;
  if (rec?.pendingApproval) return { key: row.key, name, version: rec.proposed ?? version, mark: 'need', status: 'Waiting on you', approved: false };
  if (rec?.approved !== undefined && rec.approved === rec.draft) return { key: row.key, name, version: rec.approved, mark: 'ok', status: 'Approved', approved: true };
  if (rec?.changesRequested !== undefined && rec.changesRequested === rec.draft) return { key: row.key, name, version: rec.draft, mark: 'bad', status: 'Changes asked', approved: false };
  return { key: row.key, name, version, mark: 'draft', status: row.state === 'running' ? 'Drafting' : 'Draft', approved: false };
}

export function mockupRows(rows: Row[], records: ReadonlyMap<string, MockupRecord>): MockupRowItem[] {
  return rows.filter((r) => r.state !== 'archived' && (r.key.startsWith('mockups:') || records.has(r.key))).map((r) => mockupRowOf(r, records.get(r.key)));
}
