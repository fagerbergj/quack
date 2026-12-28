import type { ReactNode } from 'react';
import { checkFailed, shortOf, type Check, type SealedArtifact } from './api.ts';
import { Blurb } from './Markdown.tsx';
import { StatusIcon } from './StatusIcon.tsx';
import { StatusMark } from './ui/index.ts';

// The judge prefixes a note with the unit it judged ("RB2: ..."); a prefix equal to the check's scope (or legacy whole-artifact ids) adds nothing.
const WHOLE_UNITS = ['review', 'card', 'facts'];
const UNIT = /^([A-Za-z0-9_.-]{1,12}): ([\s\S]*)$/;

export function Note({ text, scope }: { text: string; scope?: string }) {
  const m = UNIT.exec(text);
  const unit = m && m[1] !== scope && !WHOLE_UNITS.includes(m[1]!) ? m[1] : undefined;
  const body = m ? m[2]! : text;
  return (
    <div className="flex flex-col items-start gap-1">
      {unit && <span className="rounded-md bg-soft px-1.5 py-0.5 text-[11px] font-medium text-ink-2">{unit}</span>}
      <Blurb text={body} className="text-[12.5px]" />
    </div>
  );
}

const NOT_RUN = { approval: ['Runs when you approve', 'On approve'], gate: ["Didn't run: a gate failed", 'Not run'] } as const;

/** A check's result as one mark: passed, failed, didn't apply, or not run until the version is approved or passes its gates. */
export function Mark({ check }: { check: Check }) {
  const [glyph, tone, word] = check.deferred ? ['…', 'font-normal text-muted', NOT_RUN[check.deferred][0]] : check.met === null ? ['–', 'font-normal text-muted', "Didn't apply"] : checkFailed(check) ? ['✗', 'font-bold text-danger', 'Failed'] : ['✓', 'font-bold text-success', 'Passed'];
  return <span role="img" aria-label={word} title={word} className={`w-4 flex-none text-center ${tone}`}>{glyph}</span>;
}

// How many items fell short on screen ("3 of 60"); the words go to assistive tech and the tooltip.
function Short({ check }: { check: Check }) {
  if (check.deferred) return <span aria-hidden="true" className="flex-none text-[11px] text-muted">{NOT_RUN[check.deferred][1]}</span>;
  if (check.met === null) return <span aria-hidden="true" className="flex-none text-[11px] text-muted">Didn't apply</span>;
  const s = checkFailed(check) ? shortOf(check) : undefined;
  if (!s) return null;
  const how = `${s.n} of ${s.of} ${check.groups ? 'groups' : 'items'} fell short`;
  return <span title={how} className="flex-none text-[12px] text-danger tabular-nums"><span aria-hidden="true">{`${s.n} of ${s.of}`}</span><span className="sr-only">{how}</span></span>;
}

/** Settled items by who answered them: `code` is the judge's own, `reused` came from an earlier round, and any other model but the decision model is the judge model. */
export function byWhom(resolvers: Record<string, number> = {}) {
  const out = { clef: 0, judge: 0, code: 0, reused: 0 };
  // shortcut: the decision model is told apart by "clef" in its id, as every deployment names it; upgrade if a verdict names its decision model.
  for (const [k, n] of Object.entries(resolvers)) out[k === 'code' || k === 'reused' ? k : /clef/i.test(k) ? 'clef' : 'judge'] += n;
  return out;
}

/** Plain-English item count ("60 items"), with the internal Clef/judge/code breakdown and resolver IDs tucked into the tooltip; nothing for a single-item check. */
export function resolverLine(c: Pick<Check, 'units' | 'resolvers' | 'reused'>): { text: string; tip: string } | undefined {
  if (!c.units || c.units < 2 || !c.resolvers) return undefined;
  const w = byWhom(c.resolvers);
  const reused = w.reused + Object.keys(c.reused ?? {}).length;
  const parts = [w.clef && `${w.clef} by Clef`, w.judge && `${w.judge} by the judge model`, w.code && `${w.code} by code`, reused && `${reused} from earlier versions`].filter(Boolean);
  const raw = Object.entries(c.resolvers).map(([k, n]) => `${n} by ${k}`).join(', ');
  const breakdown = parts.join(', ');
  const tip = breakdown && raw && breakdown.toLowerCase() !== raw.toLowerCase()
    ? `${breakdown} (${raw})`
    : (breakdown || raw || 'No item was asked');
  return { text: `${c.units} items`, tip };
}

const FIRST = 5;
const chevron = <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="chev flex-none text-muted transition-transform"><path d="M9 6l6 6-6 6" /></svg>;
const summary = 'focus-ring flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg sm:min-h-8 [&::-webkit-details-marker]:hidden';

// The first failing items open with the check; the rest wait behind one more fold.
function Notes({ notes }: { notes: ReactNode[] }) {
  if (notes.length <= FIRST) return notes;
  return (
    <>
      {notes.slice(0, FIRST)}
      <details>
        <summary className={`${summary} text-muted hover:text-ink`}>{chevron}{`${notes.length - FIRST} more failing`}</summary>
        <div className="flex flex-col gap-2 pt-1">{notes.slice(FIRST)}</div>
      </details>
    </>
  );
}

/** One check: its mark, label and fail count, expanding to its failing items and who settled its items. A failed check starts open. */
export function CheckRow({ check, mark }: { check: Check; mark?: boolean }) {
  const line = resolverLine(check);
  const head = (
    <>
      {mark && <Mark check={check} />}
      <span title={`${check.criterion}.${check.id}`} className="min-w-0 flex-1 break-words">{check.label}</span>
      {mark && <Short check={check} />}
    </>
  );
  if (!check.notes.length && !line) return <div className="flex min-h-11 items-center gap-2 lg:min-h-8">{head}{mark && <span aria-hidden="true" className="w-3 flex-none" />}</div>;
  return (
    <details open={checkFailed(check)}>
      <summary className={summary}>{head}{chevron}</summary>
      <div className={`flex flex-col gap-2 pb-2 ${mark ? 'pl-6' : ''}`}>
        <Notes notes={check.notes.map((n, i) => <Note key={i} text={n} scope={check.scope} />)} />
        {line && <p title={line.tip} className="m-0 text-[12px] text-muted">{line.text}</p>}
      </div>
    </details>
  );
}

/** One failed check on a card, open on its reason. */
export function FailedCheck({ check }: { check: Check }) {
  return (
    <div className="flex items-start gap-2 border-t border-line pt-1.5 text-ink">
      <span className="mt-3 flex-none sm:mt-1.5"><StatusMark mark="bad" label="Failed" /></span>
      <div className="min-w-0 flex-1"><CheckRow check={check} /></div>
    </div>
  );
}

// A failed check is a status line naming the checks that missed; a pass draws nothing here, its tick sits on the title (TitleTick).
export function Verdict({ artifact }: { artifact: SealedArtifact }) {
  const v = artifact.verdict;
  if (!v || v.passed) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-[12px]">
      <div className="flex items-center gap-2"><StatusIcon verdict={v} /><span className="font-medium text-ink-2">Didn't pass its checks</span></div>
      {v.checks.filter(checkFailed).map((c) => <FailedCheck key={`${c.criterion}.${c.id}`} check={c} />)}
    </div>
  );
}

/** A passed double-check as a green tick beside a card's title; checks it partly missed are named in its alt text. */
export function TitleTick({ artifact }: { artifact: SealedArtifact }) {
  const v = artifact.verdict;
  if (!v?.passed) return null;
  const missed = v.checks.filter(checkFailed).map((c) => c.label);
  return <StatusIcon verdict={v} label={missed.length ? `Double-checked; partly missed: ${missed.join('; ')}` : undefined} />;
}
