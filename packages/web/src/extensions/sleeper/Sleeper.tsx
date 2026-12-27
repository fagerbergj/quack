import { useCallback, useEffect, useMemo, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { sentence } from '../../extension.ts';
import { errMsg } from '../../format.ts';
import { MoreIcon } from '../../MoreIcon.tsx';
import { Duck } from '../../Pond.tsx';
import type { Row } from '../../sessions.ts';
import { Select } from '../../ui/index.ts';
import { runJob, sleeperLeague, upcoming, type Live, type Run } from './api.ts';
import { CURRENT, Full, JOBS, ORDER, RUNNABLE, titleOf, whatIs } from './cards.tsx';
import { useWeekDecisions, type DecisionTracker } from './decisions.tsx';
import { LineupCard, lockTime, type Card } from './LineupCard.tsx';
import { slot, TitleTick, Verdict, weekday } from './parts.tsx';
import type { HistoryCard } from './shapes.tsx';
import { sessionsOf, useResults, wanted, weekResult, type Result, type Sess } from './week.ts';

const DAY = 864e5;
const DAYS_AHEAD = [0, 1, 2, 3, 4, 5, 6];
const PAST = ['digest', 'retro', ...ORDER.filter((j) => j !== 'digest' && j !== 'retro')];
const JUMP_LABELS: Record<string, string> = {
  lineup: 'Start/Sit', waivers: 'Waivers', 'trade-finder': 'Trades', trends: 'Trends', digest: 'Recap', retro: 'Retro', history: 'History',
};
const ET_HMS_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' });

const today = <Duck role="img" aria-label="Today" width="26" height="20" style={{ transform: 'scaleX(-1)' }} />;
const toneOf = (job: string) => JOBS[job]?.tone ?? 'bg-muted';
const listTime = (ms: number, end: number) => (ms >= end ? `Next ${slot(ms)}` : slot(ms));
const btn = 'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent px-2 text-xs font-medium text-link no-underline hover:bg-soft lg:min-h-0 lg:py-1';
const toggle = 'cursor-pointer border-0 bg-transparent p-0 text-left outline-none after:absolute after:inset-0 after:rounded-[22px] focus-visible:after:outline-2 focus-visible:after:outline-accent-ink';
const jobRow = 'flex min-h-14 w-full items-center gap-3 rounded-xl border-0 bg-transparent px-3 py-2 text-left no-underline hover:bg-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-ink';
const nav = 'grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-[22px] text-ink-2 hover:bg-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent';
const glyph = (d: string) => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted"><path d={d} /></svg>;

function dayStart(now: number) {
  const p = Object.fromEntries(ET_HMS_FMT.formatToParts(now).map((x) => [x.type, Number(x.value)]));
  return now - ((p.hour! * 60 + p.minute!) * 60 + p.second!) * 1000 - (now % 1000);
}

function pins(runs: Run[], now: number) {
  const week = runs.filter((r) => r.job !== 'trends' && Date.parse(r.at) > now && Date.parse(r.at) < now + 7 * DAY);
  return [...new Set(week.map((r) => r.at))].map((at) => {
    const jobs = week.filter((r) => r.at === at).map((r) => r.job);
    return { at: Date.parse(at), tone: toneOf(jobs[0]!), label: sentence(jobs.map((j) => (JOBS[j]?.label ?? j).toLowerCase()).join(' and ')) };
  });
}

type Item = { at: number; tone: string; label: string; lock?: boolean };
type LiveKey = (job: string) => string | undefined;

function WeekStrip({ lock, now, runs }: { lock?: number; now: number; runs: Run[] }) {
  const start = dayStart(now);
  const end = start + 7 * DAY;
  const pct = (ms: number) => `${(((ms - start) / (7 * DAY)) * 100).toFixed(2)}%`;
  const items: Item[] = [...pins(runs, now), ...(lock === undefined ? [] : [{ at: lock, tone: 'bg-danger', label: lock > now ? 'Lineup locks' : 'Lineup locked', lock: true }])].sort((a, b) => a.at - b.at);
  return (
    <section aria-label="This week" className="rounded-[22px] border border-line bg-surface p-4 shadow-card">
      <div className="relative mx-3 h-14">
        <div aria-hidden="true" className="absolute top-8 right-0 left-0 h-0.5 rounded-full bg-muted/60" />
        <div aria-hidden="true" data-elapsed className="absolute top-8 left-0 h-0.5 rounded-full bg-line" style={{ width: pct(now) }} />
        {DAYS_AHEAD.map((i) => {
          const ms = start + i * DAY;
          const name = weekday(ms + DAY / 2);
          return (
            <div key={i} aria-current={i === 0 ? 'date' : undefined} className="absolute top-0 flex flex-col items-start" style={{ left: pct(ms) }}>
              <span className={`text-[12px] ${i === 0 ? 'font-semibold text-success' : 'text-muted'}`}><span aria-hidden="true" className="sm:hidden">{name[0]}</span><span className="max-sm:sr-only">{name}</span></span>
              <span aria-hidden="true" className="mt-1 h-2.5 w-px bg-muted" />
            </div>
          );
        })}
        {items.filter((m) => m.at >= start && m.at < end).map((m) => m.lock
          ? <span key="lock" aria-hidden="true" data-marker="lock" className="absolute top-5 h-7 w-1 -translate-x-1/2 rounded-full bg-danger" style={{ left: pct(m.at) }} />
          : <span key={m.at} aria-hidden="true" data-marker="run" className={`absolute top-[26px] h-3.5 w-3.5 -translate-x-1/2 rounded-full ${m.tone}`} style={{ left: pct(m.at) }} />)}
        <div className="absolute top-[14px] -translate-x-1/2" style={{ left: pct(now) }}>{today}</div>
      </div>
      <ul className="m-0 mt-3 flex list-none flex-col gap-1.5 p-0 text-[14px]">
        {items.map((m) => (
          <li key={`${m.lock}${m.at}`} className={`flex items-center gap-2 ${m.lock ? 'font-semibold' : ''} ${m.at < now ? 'opacity-60' : ''}`}>
            <span aria-hidden="true" className={`flex-none ${m.lock ? 'h-3.5 w-1 rounded-full' : 'h-2.5 w-2.5 rounded-full'} ${m.tone}`} />
            <span className="min-w-0 flex-1 break-words">{m.label}</span>
            <span className={m.lock ? 'text-danger' : 'text-ink-2'}>{listTime(m.at, end)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ResultHead({ r, title, meta, open, quiet, onToggle }: { r: Result; title: string; meta?: string; open: boolean; quiet: boolean; onToggle: () => void }) {
  return (
    <div className="relative flex min-w-0 items-center gap-2 px-4 py-3">
      <h2 className="m-0 min-w-0 flex-none text-[15px] font-semibold"><button type="button" aria-expanded={open} onClick={onToggle} className={toggle}>{quiet ? JOBS[r.job]!.label : title}</button></h2>
      <span className="relative flex-none empty:hidden"><TitleTick artifact={r.artifact} /></span>
      <span className={`min-w-0 flex-1 text-muted ${quiet ? 'text-[13px]' : 'text-right text-[12px]'}`}>{meta}</span>
      <span aria-hidden="true" className={`flex-none text-[18px] leading-none text-muted transition-transform ${open ? 'rotate-90' : ''}`}>›</span>
    </div>
  );
}

function ResultCard({ r, compact, team, decisions }: { r: Result; compact?: boolean; team?: string; decisions?: DecisionTracker }) {
  const [open, setOpen] = useState(false);
  const title = titleOf(r);
  if (open && r.job === 'lineup' && Array.isArray(r.card.starters)) {
    return <div id={`sleeper-${r.job}`} className="flex scroll-mt-4 flex-col gap-1"><LineupCard card={r.card as Card} artifact={r.artifact} sessionKey={r.key} decisions={decisions} /><button type="button" onClick={() => setOpen(false)} className={`${btn} self-end`} aria-label={`Close ${title}`}>Close</button></div>;
  }
  const job = JOBS[r.job];
  const width = job?.width?.(r.card);
  const quiet = width === 'quiet' && !open;
  const Shape = job?.Shape;
  const meta = compact ? whatIs(r) : quiet ? (r.card.summary as string | undefined) : job?.meta?.(r.card);
  return (
    <article id={`sleeper-${r.job}`} aria-label={title} className={`@container scroll-mt-4 rounded-[22px] border border-line bg-surface shadow-card ${width ? '@3xl:col-span-2' : ''} ${width === 'quiet' ? 'order-last' : ''}`}>
      <ResultHead r={r} title={title} meta={meta} open={open} quiet={quiet} onToggle={() => setOpen(!open)} />
      <div className="flex min-w-0 flex-col gap-3 px-4 pb-4 [overflow-wrap:anywhere] empty:hidden">
        {open ? <Full r={r} decisions={decisions} /> : !compact && !quiet && Shape && <Shape c={r.card} team={team} decisions={decisions} />}
        <Verdict artifact={r.artifact} />
        {open && <a href={`#/s/${encodeURIComponent(r.key)}`} className={`${btn} self-start`}>Ask about this</a>}
      </div>
    </article>
  );
}

function Outcome({ week, results }: { week: number; results: Result[] }) {
  const o = weekResult(week, results);
  if (!o) return null;
  const label = o.won === undefined ? 'Tied' : o.won ? 'Won' : 'Lost';
  return (
    <section aria-label={`Week ${week} result`} className="rounded-[22px] border border-line bg-surface p-4 shadow-card">
      {o.opp != null && <p className={`m-0 text-[12px] font-bold uppercase tracking-[0.08em] ${o.won ? 'text-success' : 'text-ink-2'}`}>{label}</p>}
      <p className="m-0 mt-1 text-[28px] font-semibold tabular-nums tracking-[-0.02em]">{o.opp == null ? o.started : `${o.started} to ${o.opp}`}</p>
      <p className="m-0 mt-1 text-[14px] text-ink-2">{`Left ${o.left} on the bench (best lineup ${o.best})`}</p>
    </section>
  );
}

function JobRow({ job, name, lastTitle, lastDay, nextLabel, live, onRun }: {
  job: string; name: string; lastTitle: string; lastDay?: string; nextLabel?: string; live: string | undefined; onRun: (job: string, name: string) => void;
}) {
  const text = (second: string, right?: string) => (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[14px] font-medium text-ink">{name}</span>
        {nextLabel && !live && <span className="flex-none text-[11.5px] tabular-nums text-muted">{nextLabel}</span>}
      </span>{' '}
      <span id={`job-${job}`} className="flex items-baseline justify-between gap-2 text-[12px] text-muted">
        <span className="truncate">{second}</span>
        {right && <>{' '}<span className="flex-none">{right}</span></>}
      </span>
    </span>
  );
  if (live) return <a href={`#/s/${encodeURIComponent(live)}`} className={jobRow}>{text('Running')}{' '}<span className="flex-none text-[12px] font-medium text-link">Open</span>{glyph('M9 6l6 6-6 6')}</a>;
  const starting = live === '';
  return (
    <button type="button" aria-label={`Run ${name}`} aria-describedby={`job-${job}`} disabled={starting} onClick={() => onRun(job, name)} className={`${jobRow} cursor-pointer disabled:cursor-default disabled:hover:bg-transparent`}>
      {text(starting ? 'Starting…' : lastTitle, starting ? undefined : lastDay)}
      {!starting && glyph('M8 5l11 7-11 7z')}
    </button>
  );
}

function JobSheet({ found, runs, live, status, onRun, onClose }: {
  found: Result[]; runs: Run[]; live: LiveKey; status: string; onRun: (job: string, name: string) => void; onClose: () => void;
}) {
  return (
    <Dialog label="Run a job" onClose={onClose} className="pointer-events-none fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <div className="pointer-events-auto relative flex max-h-[85dvh] w-full flex-col rounded-t-[22px] border border-line bg-canvas pt-3 shadow-lift sm:max-w-md sm:rounded-[22px]">
        <div className="flex items-center gap-2 px-4">
          <h2 className="m-0 flex-1 text-[16px] font-semibold">Run a job</h2>
          <button type="button" data-autofocus aria-label="Close" title="Close" onClick={onClose} className={nav}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        {status && <p role="status" className="m-0 mb-1 px-4 text-[13px] text-danger">{status}</p>}
        <ul className="m-0 flex min-h-0 list-none flex-col overflow-y-auto overscroll-contain px-1 pt-1 pb-[calc(0.75rem+var(--safe-b))]">
          {RUNNABLE.map((job) => {
            const last = found.find((r) => r.job === job);
            const next = runs.find((r) => r.job === job);
            return (
              <li key={job}>
                <JobRow job={job} name={JOBS[job]!.label} lastTitle={last ? titleOf(last) : 'Nothing yet'} lastDay={last ? weekday(last.artifact.sealedAt) : undefined} nextLabel={next ? `Next ${slot(Date.parse(next.at))}` : undefined} live={live(job)} onRun={onRun} />
              </li>
            );
          })}
        </ul>
      </div>
    </Dialog>
  );
}

function JumpBar({ jobs }: { jobs: string[] }) {
  const unique = [...new Set(jobs)].filter((j) => Object.hasOwn(JUMP_LABELS, j));
  if (unique.length < 2) return null;
  return (
    <nav aria-label="Jump to section" className="flex flex-wrap items-center justify-center gap-1.5 text-[13px] text-ink-2">
      {unique.map((job) => (
        <button key={job} type="button" onClick={() => document.getElementById(`sleeper-${job}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })} className="focus-ring cursor-pointer rounded-full border border-line bg-surface px-2.5 py-1 text-[12.5px] font-medium text-ink-2 transition hover:bg-soft hover:text-ink">
          {JUMP_LABELS[job]}
        </button>
      ))}
    </nav>
  );
}

function Header({ week, weeks, current, team, prev, next, past, onWeek, onMenu }: {
  week?: number; weeks: number[]; current?: number; team?: string; prev?: number; next?: number; past: boolean; onWeek: (w: number | undefined) => void; onMenu: () => void;
}) {
  return (
    <header className="grid grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-center">
      <span aria-hidden="true" />
      <div className="flex min-w-0 flex-col items-center">
        <div className="flex items-center justify-center gap-1.5">
          <button type="button" aria-label="Earlier week" title="Earlier week" disabled={prev === undefined} onClick={() => onWeek(prev)} className={nav}>‹</button>
          <h1 className="m-0 whitespace-nowrap text-[22px] font-bold tracking-[-0.02em]">{week === undefined ? 'Sleeper' : `Week ${week}`}</h1>
          <button type="button" aria-label="Later week" title="Later week" disabled={next === undefined} onClick={() => onWeek(next)} className={nav}>›</button>
        </div>
        {(team || (weeks.length > 1 && week !== undefined)) && (
          <div className="mt-1 flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1">
            {team && <p className="m-0 max-w-full truncate text-[13px] text-ink-2">{team}</p>}
            {weeks.length > 1 && week !== undefined && (
              <Select compact aria-label="Select week" value={String(week)} onChange={(e) => { const w = Number(e.target.value); onWeek(w === current ? undefined : w); }} className="w-auto cursor-pointer bg-surface text-ink-2">
                {[...weeks].reverse().map((w) => <option key={w} value={w}>{w === current ? `Wk ${w} (now)` : `Wk ${w}`}</option>)}
              </Select>
            )}
          </div>
        )}
      </div>
      {past
        ? <button type="button" aria-label="This week" title="This week" onClick={() => onWeek(undefined)} className={nav}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16v14H4zM4 10h16M8 3v4M16 3v4" /><circle cx="12" cy="15" r="1.6" fill="currentColor" /></svg></button>
        : <button type="button" aria-label="Run a job" title="Run a job" aria-haspopup="dialog" onClick={onMenu} className={nav}><MoreIcon /></button>}
    </header>
  );
}

function useJobs(all: Sess[], current: number | undefined, started: () => void) {
  const [mine, setMine] = useState<Record<string, string>>({});
  const [status, setStatus] = useState('');
  const run = useCallback((job: string) => {
    setStatus('');
    setMine((m) => ({ ...m, [job]: '' }));
    runJob(job).then(({ sessionKey }) => { setMine((m) => ({ ...m, [job]: sessionKey })); started(); }, (e: unknown) => {
      setMine((m) => { const next = { ...m }; delete next[job]; return next; });
      setStatus(`Could not start: ${errMsg(e)}`);
    });
  }, [started]);
  const running = (job: string) => all.find((s) => s.job === job && s.week === current && s.running)?.key;
  const live: LiveKey = (job) => {
    const own = mine[job];
    return running(job) ?? (own === '' || (own && !all.some((s) => s.key === own)) ? own : undefined);
  };
  return { run, running, live, status };
}

function seasonOf(need: Sess[], found: Result[], nowMs: number): string | undefined {
  const history = found.find((r) => r.job === 'history')?.card as HistoryCard | undefined;
  if (need.some((s) => s.job === 'history') && !history) return undefined;
  return String(history?.seasons?.find((s) => s.in_progress)?.season ?? new Date(nowMs).getUTCFullYear());
}

function LineupSection({ lineup, running, decisions }: { lineup: Result | undefined; running: boolean; decisions?: DecisionTracker }) {
  if (lineup && Array.isArray(lineup.card.starters)) {
    return <div id="sleeper-lineup" className="scroll-mt-4"><LineupCard card={lineup.card as Card} artifact={lineup.artifact} sessionKey={lineup.key} decisions={decisions} /></div>;
  }
  return (
    <section id="sleeper-lineup" aria-label="Start / sit" className="scroll-mt-4 rounded-[22px] border border-line bg-surface p-4 shadow-card">
      <h2 className="m-0 text-[15px] font-semibold">Start / sit</h2>
      <p className="m-0 mt-1 text-[13px] text-ink-2">{running ? 'Running now' : 'No lineup yet this week'}</p>
    </section>
  );
}

function useSeasonDecisions(need: Sess[], found: Result[], nowMs: number, past: boolean) {
  const season = seasonOf(need, found, nowMs);
  const trackerFor = useWeekDecisions(season ?? '');
  return (w: number) => (season && !past ? trackerFor(w) : undefined);
}

function SleeperAlerts({ unconfigured, error, empty }: { unconfigured: string; error: string; empty: boolean }) {
  return (
    <>
      {unconfigured && <p role="alert" className="m-0 text-[13px] text-ink-2">{unconfigured}</p>}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      {empty && <p className="m-0 text-[13px] text-ink-2">No results yet. Run a job from the menu.</p>}
    </>
  );
}

export function Sleeper({ rows, now = Date.now }: { rows: Row[] | undefined; now?: () => number }) {
  const [league, setLeague] = useState<string>();
  const [unconfigured, setUnconfigured] = useState('');
  const [picked, setPicked] = useState<number>();
  const [menu, setMenu] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [live, setLive] = useState<Live>({ runs: [] });
  useEffect(() => { void upcoming().then(setLive, () => undefined); }, []);
  useEffect(() => { void sleeperLeague().then(setLeague, () => setUnconfigured('Sleeper is not set up on this server.')); }, []);

  const all = useMemo(() => sessionsOf(league, rows), [league, rows]);
  const weeks = useMemo(() => [...new Set([...all.map((s) => s.week), ...(live.week ? [live.week] : [])])].toSorted((a, b) => a - b), [all, live.week]);
  const current = weeks.at(-1);
  const week = picked !== undefined && weeks.includes(picked) ? picked : current;
  const past = week !== current;
  const need = useMemo(() => (week === undefined ? [] : wanted(all, week, current!)), [all, week, current]);
  const { results, error } = useResults(need, refresh);
  const found = need.flatMap((s) => results[s.key] ?? []);
  const onStarted = useCallback(() => setRefresh((n) => n + 1), []);
  const jobs = useJobs(all, current, onStarted);
  const lineup = found.find((r) => r.job === 'lineup' && r.week === week);
  const shown = (past ? PAST : CURRENT).flatMap((j) => found.filter((r) => r.job === j && (!past || r.week === week)));
  const team = found.find((r) => r.card.team)?.card.team as string | undefined;
  const decisionsFor = useSeasonDecisions(need, found, now(), past);
  const jumpJobs = week === undefined ? [] : [...(past ? [] : ['lineup']), ...shown.map((r) => r.job)];
  const active = week !== undefined && !past;

  return (
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6">
      <Header week={week} weeks={weeks} current={current} team={team} prev={weeks.filter((w) => w < (week ?? 0)).at(-1)} next={weeks.find((w) => w > (week ?? 0))} past={past} onWeek={setPicked} onMenu={() => setMenu(true)} />
      <JumpBar jobs={jumpJobs} />
      <SleeperAlerts unconfigured={unconfigured} error={error} empty={Boolean(league && week === undefined)} />
      {active && (
        <>
          <WeekStrip lock={lockTime(lineup?.card as Card | undefined)} now={now()} runs={live.runs} />
          <LineupSection lineup={lineup} running={jobs.running('lineup') !== undefined} decisions={lineup ? decisionsFor(lineup.week) : undefined} />
        </>
      )}
      {past && <Outcome week={week!} results={found} />}
      <div className="@container"><div className="grid items-start gap-4 @3xl:grid-cols-2">{shown.map((r) => <ResultCard key={r.key} r={r} compact={past} team={team} decisions={decisionsFor(r.week)} />)}</div></div>
      {past && shown.length === 0 && <p className="m-0 text-[13px] text-ink-2">Nothing from this week.</p>}
      {menu && <JobSheet found={found} runs={live.runs} live={jobs.live} status={jobs.status} onRun={jobs.run} onClose={() => setMenu(false)} />}
    </div>
  );
}
