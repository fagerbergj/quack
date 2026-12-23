import { useMemo, useState } from 'react';
import { Modal, useAction } from '../../Housekeeping.tsx';
import type { Row } from '../../sessions.ts';
import { Badge, Button, EmptyState, ListCard, PageHeader, Section, type BadgeTone } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { mockupRecords, mockupRows, startMockup, type MockupRecord, type MockupRowItem } from './api.ts';

const EMPTY_MAP: ReadonlyMap<string, MockupRecord> = new Map();

const TONE_BY_MARK: Record<MockupRowItem['mark'], BadgeTone> = {
  ok: 'success',
  bad: 'warning',
  need: 'accent',
  draft: 'neutral',
};

function CreateMockupDialog({ onClose }: { onClose: () => void }) {
  const [brief, setBrief] = useState('');
  const { busy, error, go } = useAction(async () => {
    const key = await startMockup(brief);
    location.hash = `#/s/${encodeURIComponent(key)}`;
  }, onClose);

  return (
    <Modal title="New mockup" onClose={onClose} onSubmit={() => brief.trim() && go()} action="Start" busy={busy} error={error}>
      <label className="flex flex-col gap-1.5 text-[13px] text-ink-2">
        What screen or flow should we mock up?
        <textarea
          autoFocus
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="e.g. A personal budget dashboard with monthly category caps, upcoming bills, and a mobile view"
          className="field-grow focus-ring min-h-[3lh] max-h-[12lh] rounded-xl border border-line bg-surface px-3 py-2 text-[15px] text-ink"
        />
      </label>
    </Modal>
  );
}

function MockupList({ title, entries }: { title: string; entries: MockupRowItem[] }) {
  if (entries.length === 0) return null;
  return (
    <Section title={`${title} (${entries.length})`}>
      <ListCard>
        {entries.map((entry) => (
          <li key={entry.key}>
            <a href={`#/s/${encodeURIComponent(entry.key)}`} className="flex min-h-14 items-center justify-between gap-3 px-4 py-2.5 text-ink no-underline hover:bg-soft">
              <div className="min-w-0">
                <p className="m-0 truncate text-[15px] font-semibold text-ink">{entry.name}</p>
                <p className="m-0 text-xs text-muted">{entry.version !== undefined ? `v${entry.version}` : 'Not submitted yet'}</p>
              </div>
              <Badge tone={TONE_BY_MARK[entry.mark]}>{entry.status}</Badge>
            </a>
          </li>
        ))}
      </ListCard>
    </Section>
  );
}

function buildLead(inProgress: number, approved: number): string {
  if (inProgress === 0 && approved === 0) return 'UI prototypes';
  const parts: string[] = [];
  if (inProgress > 0) parts.push(`${inProgress} in progress`);
  if (approved > 0) parts.push(`${approved} approved`);
  return parts.join(' · ');
}

/** #/mockups page listing active and approved UI mockups with a New mockup launcher. */
export function Mockups({ rows }: { rows: Row[] | undefined }) {
  const [creating, setCreating] = useState(false);
  const digest = useMemo(
    () => (rows ?? [])
      .filter((r) => r.state !== 'archived')
      .map((r) => (r.key.startsWith('mockups:') ? `${r.key}|${r.state}|${r.pendingAsks}` : r.key))
      .sort()
      .join(';'),
    [rows],
  );
  const { data: records } = useLoad(mockupRecords, [digest], EMPTY_MAP);
  const all = useMemo(() => mockupRows(rows ?? [], records), [rows, records]);
  const inProgress = all.filter((m) => !m.approved);
  const approved = all.filter((m) => m.approved);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 pt-3 pb-16 lg:pt-8">
      <PageHeader
        title="Mockups"
        lead={buildLead(inProgress.length, approved.length)}
        actions={<Button variant="primary" onClick={() => setCreating(true)}>New mockup</Button>}
      />
      {rows && all.length === 0 && (
        <EmptyState
          title="No UI mockups yet."
          detail="Start a mockup session to design a screen, test light/dark and mobile views, and review before building."
        />
      )}
      <MockupList title="In progress" entries={inProgress} />
      <MockupList title="Approved" entries={approved} />
      {creating && <CreateMockupDialog onClose={() => setCreating(false)} />}
    </div>
  );
}
