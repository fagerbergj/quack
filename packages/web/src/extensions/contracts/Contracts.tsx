import { useState } from 'react';
import { Modal, useAction } from '../../Housekeeping.tsx';
import type { Row } from '../../sessions.ts';
import { IconTile, ListCard, SearchBar, Section, type BadgeTone } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { VersionMark } from '../../StatusIcon.tsx';
import { contractRecords, contractRows, startContract, type Contract, type ContractRecord } from './status.ts';

// Approved contracts past this many wait behind a button.
const SHOWN = 10;

const NO_RECORDS: ReadonlyMap<string, ContractRecord> = new Map();

const KIND_TONE: Record<string, BadgeTone> = {
  REST: 'info',
  TS: 'accent',
  JSON: 'merged',
};

function ContractKindIcon({ tag }: { tag?: string }) {
  if (tag === 'REST') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7 8l-4 4 4 4M17 8l4 4-4 4M3 12h18" />
      </svg>
    );
  }
  if (tag === 'TS') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M16 18l6-6-6-6M8 6l-6 6 6 6M14.5 4l-5 16" />
      </svg>
    );
  }
  if (tag === 'JSON') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" />
    </svg>
  );
}

function NewContract({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('');
  const { busy, error, go } = useAction(() => startContract(text).then((key) => void (location.hash = `#/s/${encodeURIComponent(key)}`)), onClose);
  return (
    <Modal title="New contract" onClose={onClose} onSubmit={() => text.trim() && go()} action="Start" busy={busy} error={error}>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        What should it do, and for whom?
        <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} className="field-grow focus-ring min-h-[3lh] max-h-[12lh] rounded-xl border border-line bg-surface px-3 py-2 text-[15px] text-ink" />
      </label>
    </Modal>
  );
}

// The kind tile holds its column even when a contract has no record yet, so titles line up; spaces only part the accessible name.
function Item({ c }: { c: Contract }) {
  const tone: BadgeTone = (c.kind && KIND_TONE[c.kind.tag]) || 'neutral';
  return (
    <li>
      <a href={`#/s/${encodeURIComponent(c.key)}`} className="focus-ring flex min-h-15 items-center gap-3 px-3 py-2.5 text-ink no-underline transition hover:bg-soft sm:px-4">
        <IconTile tone={tone} title={c.kind?.name ?? 'Contract'}>
          <ContractKindIcon tag={c.kind?.tag} />
          {c.kind?.tag && <span className="sr-only" title={c.kind.name}>{c.kind.tag}</span>}
        </IconTile>{' '}
        <span className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold [overflow-wrap:anywhere]">{c.name}</span>{' '}
        <VersionMark version={c.version} mark={c.mark} label={c.status} />
      </a>
    </li>
  );
}

// The group's name says the status once, so its rows carry only a version and a mark.
function Group({ label, items, limit }: { label: string; items: Contract[]; limit?: number }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all || !limit ? items : items.slice(0, limit);
  return (
    <Section label={label} title={<>{label}{' '}<span className="font-normal tabular-nums">{items.length}</span></>} className="mb-5">
      <ListCard>
        {shown.map((c) => <Item key={c.key} c={c} />)}
        {shown.length < items.length && (
          <li>
            <button type="button" onClick={() => setAll(true)} className="focus-ring flex min-h-11 w-full cursor-pointer items-center justify-center border-0 bg-transparent text-[13px] font-medium text-link hover:bg-soft">
              {`${items.length - shown.length} more ${label.toLowerCase()}`}
            </button>
          </li>
        )}
      </ListCard>
    </Section>
  );
}

function matchesQuery(c: Contract, q: string): boolean {
  if (!q) return true;
  return c.name.toLowerCase().includes(q)
    || Boolean(c.kind?.name.toLowerCase().includes(q))
    || Boolean(c.kind?.tag.toLowerCase().includes(q));
}

export function Contracts({ rows }: { rows: Row[] | undefined }) {
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  // Read again when a contract session starts, ends or changes state, which is when a version can move.
  const shape = (rows ?? []).filter((r) => r.key.startsWith('contracts:')).map((r) => `${r.key}:${r.state}:${r.pendingAsks}`).join(',');
  const { data: records } = useLoad(contractRecords, [shape], NO_RECORDS);
  const list = contractRows(rows ?? [], records);
  const needle = query.trim().toLowerCase();
  const filtered = needle ? list.filter((c) => matchesQuery(c, needle)) : list;
  return (
    <div className="mx-auto w-full max-w-[960px] px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      <h1 className="m-0 mb-4 hidden text-[22px] font-bold tracking-[-0.02em] lg:block">Contracts</h1>
      <div className="mb-4 flex items-center gap-2">
        <SearchBar
          label="Search contracts"
          value={query}
          onChange={setQuery}
          onClear={() => setQuery('')}
        />
        <button type="button" aria-label="New contract" title="New contract" onClick={() => setAdding(true)} className="focus-ring grid h-10 w-10 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink transition hover:bg-ink-2 sm:h-9 sm:w-9">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </div>
      {rows && !list.length && <p className="text-sm text-muted">A contract is the agreed shape of an interface, such as a REST endpoint, that you approve before anyone builds against it.</p>}
      {list.length > 0 && !filtered.length && <p className="text-sm text-muted">No contracts match.</p>}
      <Group label="In progress" items={filtered.filter((c) => !c.approved)} />
      <Group label="Approved" items={filtered.filter((c) => c.approved)} limit={needle ? undefined : SHOWN} />
      {adding && <NewContract onClose={() => setAdding(false)} />}
    </div>
  );
}
