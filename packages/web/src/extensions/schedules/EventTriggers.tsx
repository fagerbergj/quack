import { useState } from 'react';
import { Badge, Button, ListCard, Section } from '../../ui/index.ts';
import type { EventTriggerDef, ScheduleItem } from './api.ts';

const WHEN_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const GROUP_LABELS: Record<string, string> = { sdlc: 'SDLC', remarkable: 'reMarkable', github: 'GitHub' };
const UPPER_WORDS = new Set(['pr', 'ci', 'ui', 'api', 'id', 'sdlc', 'qa']);
const SDLC_ORDER = [
  'issue-plan',
  'plan-to-pr',
  'issue-implement',
  'pr-delivered-review',
  'pr-review',
  'pr-re-review',
  'push-rereview',
  'review-to-fix',
  'ci-to-fix',
  'dependabot-review',
  'dependabot-ci-fix',
  'pr-fix',
];

function humanizeSlug(slug: string): string {
  const words = slug.split(/[-_]+/).filter(Boolean);
  return words.map((w, i) => {
    const lower = w.toLowerCase();
    if (UPPER_WORDS.has(lower)) return lower.toUpperCase();
    return i === 0 ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
  }).join(' ');
}

function splitNamespace(id: string): { groupKey: string; groupLabel: string; shortSlug: string; title: string } {
  const slash = id.indexOf('/');
  if (slash <= 0) return { groupKey: 'other', groupLabel: 'Other', shortSlug: id, title: humanizeSlug(id) };
  const prefix = id.slice(0, slash).toLowerCase();
  const rest = id.slice(slash + 1);
  return {
    groupKey: prefix,
    groupLabel: GROUP_LABELS[prefix] ?? humanizeSlug(prefix),
    shortSlug: rest,
    title: humanizeSlug(rest),
  };
}

function matchVal(match: EventTriggerDef['match'], key: string): string | undefined {
  const raw = match?.[key];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join(' | ') : String(raw);
}

type TriggerSummary = { when: string; chip?: string; destination: string };

function formatChecksEvent(m: EventTriggerDef['match']): { when: string; chip?: string } {
  const c = matchVal(m, 'conclusion');
  const author = matchVal(m, 'author');
  if (c === 'failure') return { when: 'CI checks fail', chip: author };
  if (c === 'success') return { when: 'CI checks pass', chip: author };
  return { when: 'CI checks complete', chip: author ?? c };
}

function formatGithubEvent(on: EventTriggerDef): { when: string; chip?: string } | undefined {
  const m = on.match;
  if (on.event === 'github.issue.labeled') return { when: 'Issue labeled', chip: matchVal(m, 'label') };
  if (on.event === 'github.pr.labeled') return { when: 'PR labeled', chip: matchVal(m, 'label') };
  if (on.event === 'github.pr.synchronize') return { when: 'PR commits pushed', chip: matchVal(m, 'labels') };
  if (on.event === 'github.pr.review_submitted') {
    const state = matchVal(m, 'state');
    if (state === 'changes_requested') return { when: 'Review requests changes' };
    if (state === 'approved') return { when: 'Review approved' };
    return { when: 'PR review submitted', chip: state };
  }
  if (on.event === 'github.pr.checks_completed') return formatChecksEvent(m);
  if (on.event === 'github.issue_comment') {
    const target = m?.isPr === true ? 'on PR' : m?.isPr === false ? 'on issue' : '';
    return { when: `Comment ${target}`.trim(), chip: matchVal(m, 'command') };
  }
  return undefined;
}

function formatEventCondition(on: EventTriggerDef): { when: string; chip?: string } {
  const gh = formatGithubEvent(on);
  if (gh) return gh;
  if (on.event === 'artifact.approved') return { when: 'Artifact approved', chip: matchVal(on.match, 'kind') };
  if (on.event === 'artifact.delivered') return { when: 'Artifact delivered', chip: matchVal(on.match, 'kind') };
  if (on.event === 'remarkable.document.changed') return { when: 'Notebook changed' };
  const firstEntry = on.match ? Object.entries(on.match)[0] : undefined;
  const chip = firstEntry ? `${firstEntry[0]}=${Array.isArray(firstEntry[1]) ? firstEntry[1].join('|') : String(firstEntry[1])}` : undefined;
  return { when: on.event.replaceAll('.', ' '), chip };
}

function formatDestination(s: ScheduleItem): string {
  if (s.workflow) return s.workflow;
  if (s.sessionKey === '{{linkedSession}}') return 'linked session';
  if (s.sessionKey === '{{session}}') return 'same session';
  if (s.sessionKey.startsWith('github:')) return 'PR review session';
  if (s.sessionKey.startsWith('impl:')) return 'implementer session';
  return s.sessionKey;
}

function summarizeTrigger(s: ScheduleItem): TriggerSummary {
  const { when, chip } = formatEventCondition(s.on!);
  return { when, chip, destination: formatDestination(s) };
}

function sortGroupItems(groupKey: string, items: ScheduleItem[]): ScheduleItem[] {
  if (groupKey !== 'sdlc') return items.toSorted((a, b) => a.id.localeCompare(b.id));
  const rank = (s: ScheduleItem) => {
    const idx = SDLC_ORDER.indexOf(splitNamespace(s.id).shortSlug);
    return idx >= 0 ? idx : SDLC_ORDER.length;
  };
  return items.toSorted((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

function groupTriggers(items: ScheduleItem[]): Array<{ key: string; label: string; items: ScheduleItem[] }> {
  const buckets = new Map<string, { label: string; items: ScheduleItem[] }>();
  for (const s of items) {
    const { groupKey, groupLabel } = splitNamespace(s.id);
    const bucket = buckets.get(groupKey) ?? { label: groupLabel, items: [] };
    bucket.items.push(s);
    buckets.set(groupKey, bucket);
  }
  const order = (k: string) => (k === 'sdlc' ? 0 : k === 'other' ? 2 : 1);
  return [...buckets.entries()]
    .toSorted(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
    .map(([key, b]) => ({ key, label: b.label, items: sortGroupItems(key, b.items) }));
}

function MatchChips({ match }: { match: EventTriggerDef['match'] }) {
  const entries = match ? Object.entries(match) : [];
  if (!entries.length) return <span className="text-ink-2">Any payload</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {entries.map(([k, v]) => (
        <code key={k} className="rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">
          {k}={Array.isArray(v) ? v.join('|') : String(v)}
        </code>
      ))}
    </span>
  );
}

function TriggerDetails({ s, onToggle, onDelete }: { s: ScheduleItem; onToggle: () => void; onDelete: () => void }) {
  const on = s.on!;
  const rules = [
    ...(on.when?.maxRounds ? [`max ${on.when.maxRounds} rounds`] : []),
    ...(on.when?.sessionExists ? ['existing session only'] : []),
    ...(s.whenBusy ? [`when busy: ${s.whenBusy}`] : []),
  ];
  return (
    <div className="flex flex-col gap-3 border-t border-line bg-soft px-3.5 py-3 text-[13px] text-ink-2">
      <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Event</dt>
          <dd className="m-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{on.event}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Session target</dt>
          <dd className="m-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.sessionKey}</dd>
        </div>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Match</dt>
          <dd className="m-0"><MatchChips match={on.match} /></dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Target</dt>
          <dd className="m-0 text-ink">{s.workflow ? `Workflow · ${s.workflow}` : `Agent · ${s.agent ?? 'quack'}`}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Trigger ID</dt>
          <dd className="m-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{s.id}</dd>
        </div>
        {rules.length > 0 && (
          <div className="flex flex-col gap-0.5 sm:col-span-2">
            <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Rules</dt>
            <dd className="m-0 text-ink">{rules.join(' · ')}</dd>
          </div>
        )}
        {s.lastRun && (
          <div className="flex flex-col gap-0.5 sm:col-span-2">
            <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Last ran</dt>
            <dd className="m-0 text-ink">{WHEN_FMT.format(new Date(s.lastRun))}</dd>
          </div>
        )}
        <div className="flex flex-col gap-0.5 sm:col-span-2">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Input</dt>
          <dd className="m-0 whitespace-pre-wrap rounded-lg border border-line bg-surface px-2.5 py-2 text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.input}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onToggle}>{s.enabled === false ? 'Resume trigger' : 'Pause trigger'}</Button>
        <Button variant="danger" size="sm" onClick={onDelete}>Delete trigger</Button>
      </div>
    </div>
  );
}

function TriggerRow({ s, onToggle, onDelete }: { s: ScheduleItem; onToggle: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const { title } = splitNamespace(s.id);
  const { when, chip, destination } = summarizeTrigger(s);
  const paused = s.enabled === false;
  const nonDefaultTarget = s.workflow || (s.agent && s.agent !== 'quack' ? s.agent : undefined);
  return (
    <li className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`focus-ring flex w-full cursor-pointer items-start gap-3 border-0 bg-transparent px-3.5 py-3 text-left transition hover:bg-soft ${paused ? 'opacity-65' : ''}`}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-[14.5px] font-semibold text-ink">{title}</span>
            {paused && <Badge tone="neutral">paused</Badge>}
            {s.trust && <Badge tone={s.trust === 'public' ? 'warning' : 'neutral'}>{s.trust}</Badge>}
            {nonDefaultTarget && <Badge tone="accent">{s.workflow ? 'workflow' : nonDefaultTarget}</Badge>}
            {s.on?.when?.maxRounds && <Badge tone="neutral">max {s.on.when.maxRounds}×</Badge>}
          </span>
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-muted">
            <span>{when}</span>
            {chip && (
              <code className="rounded-md bg-soft px-1.5 py-0.5 font-mono text-[12px] font-medium text-ink-2">{chip}</code>
            )}
            <span aria-hidden="true">→</span>
            <span className="text-ink-2">{destination}</span>
          </span>
        </span>
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`mt-1 flex-none text-muted transition-transform ${open ? 'rotate-180' : ''}`}
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && <TriggerDetails s={s} onToggle={onToggle} onDelete={onDelete} />}
    </li>
  );
}

/** Grouped, scannable event trigger cards with tap-to-expand details and inline controls. */
export function EventTriggerList({ items, onToggle, onDelete }: {
  items: ScheduleItem[];
  onToggle: (s: ScheduleItem) => void;
  onDelete: (s: ScheduleItem) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      {groupTriggers(items).map((g) => (
        <Section key={g.key} title={g.label} label={`${g.label} triggers`}>
          <ListCard>
            {g.items.map((s) => (
              <TriggerRow key={s.id} s={s} onToggle={() => onToggle(s)} onDelete={() => onDelete(s)} />
            ))}
          </ListCard>
        </Section>
      ))}
    </div>
  );
}
