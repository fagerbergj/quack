import type { SealedArtifact } from '../../api.ts';
import { sentence } from '../../extension.ts';
import { DecisionToggle, lineupItemKey, type DecisionTracker } from './decisions.tsx';
import { NewsList, TitleTick, Verdict, when, type News } from './parts.tsx';

// The slice of @quack/sleeper's lineup card the page reads; the card file is the contract.
type Player = { id: string; name: string; pos: string; team: string | null; inj: string | null };
type Game = { opponent: string; home: boolean; kickoff: string | null; locked: boolean; status: string | null };
type RowSignals = { market_rank?: string; weather?: string; snap_trend?: string };
type Starter = { slot: string; player: Player; proj: number; action: 'start' | 'keep'; locked: boolean; replaces: Player | null; game: Game | null; why: string; news?: News } & RowSignals;
type Posture = { label: 'favorite' | 'underdog' | 'even'; margin: number };
export type Card = { kind: 'lineup'; league: string; week: number; team: string; opponent: string | null; my_proj: number; opp_proj: number | null; posture?: Posture; summary: string; starters: Starter[]; bench: Array<{ player: Player; proj: number } & RowSignals> };

const NO_CHANGES = 'No changes: your lineup stands';
const unchanged = (card: Card) => card.starters.every((s) => s.action === 'keep');
const isAlert = (s: Starter) => s.action === 'start' || !!s.player.inj || !!s.weather || (s.news?.length ?? 0) > 0;

function SignalPills({ s }: { s: RowSignals }) {
  const meta = [s.market_rank && `ROS ${s.market_rank}`, s.snap_trend && `Snaps ${s.snap_trend}`].filter((x): x is string => Boolean(x));
  if (!meta.length && !s.weather) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] tabular-nums text-muted">
      {meta.map((item) => (
        <span key={item} className="rounded bg-soft px-1.5 py-0.5 font-mono text-ink-2">{item}</span>
      ))}
      {s.weather && <span className="rounded bg-warning-bg px-1.5 py-0.5 font-medium text-warning">{sentence(s.weather)}</span>}
    </div>
  );
}

function PostureBadge({ p }: { p?: Posture }) {
  if (!p) return null;
  const tone = p.label === 'favorite' ? 'bg-success-bg text-success' : p.label === 'underdog' ? 'bg-warning-bg text-warning' : 'bg-soft text-muted';
  const text = p.label === 'favorite' ? `Favorite +${p.margin.toFixed(1)}` : p.label === 'underdog' ? `Underdog −${Math.abs(p.margin).toFixed(1)}` : 'Even matchup';
  const slant = p.label === 'favorite' ? 'Floor' : p.label === 'underdog' ? 'Ceiling' : undefined;
  return (
    <div className="flex flex-wrap items-center justify-center gap-1.5">
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${tone}`}>{text}</span>
      {slant && <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">{slant}</span>}
    </div>
  );
}

// Locks at the earliest kickoff among slots still open; undefined when every game has started.
export const lockTime = (card: Card | undefined) => {
  const kicks = (card?.starters ?? []).filter((s) => !s.locked && s.game?.kickoff).map((s) => Date.parse(s.game!.kickoff!));
  return kicks.length ? Math.min(...kicks) : undefined;
};

function StarterBadges({ s }: { s: Starter }) {
  return (
    <>
      {s.action === 'start' && <span className="ml-1.5 rounded-md bg-success-bg px-1.5 py-0.5 text-[10px] font-bold text-success">START</span>}
      {s.player.inj && <span className="ml-1.5 rounded-md bg-warning-bg px-1.5 py-0.5 text-[10px] font-bold text-warning">{s.player.inj}</span>}
      {s.locked && <span className="ml-1.5 rounded-md bg-soft px-1.5 py-0.5 text-[10px] font-bold text-muted">LOCKED</span>}
    </>
  );
}

function StarterMeta({ s }: { s: Starter }) {
  const g = s.game;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
        <span className="rounded bg-soft px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{`${s.player.pos} ${s.player.team ?? 'FA'}`}</span>
        {g && <span>{`${g.home ? 'vs' : '@'} ${g.opponent}`}</span>}
        {g?.kickoff && <span className="ml-auto tabular-nums">{when(g.kickoff)}</span>}
      </div>
      {s.replaces && <p className="m-0 text-[12px] text-muted">{`replaces ${s.replaces.name}`}</p>}
    </>
  );
}

function StarterRow({ s, decisions }: { s: Starter; decisions?: DecisionTracker }) {
  const change = s.action === 'start';
  const itemKey = lineupItemKey(s.slot, s.player.id);
  const trackable = Boolean(decisions && change && !s.locked);
  const skipped = trackable && decisions?.get(itemKey) === 'skipped';
  return (
    <li className={`flex flex-col gap-1 px-4 py-3 ${change ? 'bg-success-bg/60' : ''} ${skipped ? 'opacity-60' : ''}`}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className={`w-10 flex-none font-mono text-[11.5px] ${change ? 'text-success' : 'text-muted'}`}>{s.slot}</span>
        <span className="min-w-0 flex-1 break-words text-[14px] font-medium">
          {s.player.name}
          <StarterBadges s={s} />
        </span>
        <span className="flex-none text-[14px] font-semibold tabular-nums">{s.proj.toFixed(1)}</span>
      </div>
      <div className="flex flex-col gap-1 pl-12">
        <StarterMeta s={s} />
        <SignalPills s={s} />
        <p className="m-0 break-words text-[13px] text-ink-2">{s.why}</p>
        <NewsList items={s.news ?? []} />
        {trackable && <DecisionToggle itemKey={itemKey} label={`${s.slot} ${s.player.name}`} tracker={decisions} />}
      </div>
    </li>
  );
}

const groupHead = 'm-0 bg-soft/60 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted';

export function LineupCard({ card, artifact, sessionKey, decisions }: { card: Card; artifact: SealedArtifact; sessionKey: string; decisions?: DecisionTracker }) {
  const calls = card.starters.filter(isAlert);
  const steady = card.starters.filter((s) => !isAlert(s));
  const split = calls.length > 0 && steady.length > 0;
  return (
    <article aria-label={`Week ${card.week} lineup`} className="overflow-hidden rounded-[22px] border border-line bg-surface shadow-card">
      <div className="flex flex-col gap-2 border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <p className="m-0 text-sm font-semibold">Start / sit</p>
          <TitleTick artifact={artifact} />
          {sessionKey && <a href={`#/s/${encodeURIComponent(sessionKey)}`} className="ml-auto inline-flex min-h-11 items-center rounded-lg px-2 text-xs font-medium text-link no-underline hover:bg-soft lg:min-h-0 lg:py-1">Ask about this</a>}
        </div>
        <Verdict artifact={artifact} />
      </div>
      <div className="flex flex-col gap-2 border-b border-line px-4 py-4">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
          <div className="min-w-0"><p className="m-0 truncate text-[13px] text-muted">{card.team}</p><p className="m-0 text-[24px] font-semibold tabular-nums tracking-[-0.02em]">{card.my_proj.toFixed(1)}</p></div>
          <span className="text-[12px] text-muted">vs</span>
          <div className="min-w-0 text-right"><p className="m-0 truncate text-[13px] text-muted">{card.opponent ?? 'No opponent'}</p><p className="m-0 text-[24px] font-semibold tabular-nums tracking-[-0.02em]">{card.opp_proj?.toFixed(1) ?? '–'}</p></div>
        </div>
        {card.posture && <div className="flex justify-center"><PostureBadge p={card.posture} /></div>}
      </div>
      {unchanged(card)
        ? <p className="m-0 border-b border-line bg-soft px-4 py-2.5 text-[13px] text-ink-2">{NO_CHANGES}</p>
        : <p className="m-0 border-b border-line bg-warm px-4 py-2.5 text-[13px] text-ink-2 break-words">{card.summary}</p>}
      {split ? (
        <>
          <p className={groupHead}>Calls &amp; alerts</p>
          <ul className="m-0 flex list-none flex-col divide-y divide-line border-b border-line p-0">{calls.map((s) => <StarterRow key={s.slot} s={s} decisions={decisions} />)}</ul>
          <p className={groupHead}>Steady starters</p>
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">{steady.map((s) => <StarterRow key={s.slot} s={s} decisions={decisions} />)}</ul>
        </>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">{card.starters.map((s) => <StarterRow key={s.slot} s={s} decisions={decisions} />)}</ul>
      )}
      <details className="border-t border-line px-4 py-3 text-[13px]">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 text-ink-2 lg:min-h-6">
          <span>Bench</span>
          <span className="rounded-full bg-soft px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-muted">{card.bench.length}</span>
        </summary>
        <ul className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
          {card.bench.map((b) => (
            <li key={b.player.id} className="flex flex-col gap-1">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 break-words">
                  {b.player.name}{' '}
                  <span className="ml-1 rounded-[5px] bg-soft px-1 py-px font-mono text-[10.5px] font-semibold text-muted">{b.player.pos}</span>
                </span>
                <span className="tabular-nums text-ink-2">{b.proj.toFixed(1)}</span>
              </div>
              <SignalPills s={b} />
            </li>
          ))}
        </ul>
      </details>
    </article>
  );
}
