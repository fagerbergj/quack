import type { ComponentType, ReactNode } from 'react';
import { sentence } from '../../extension.ts';
import { Blurb, Markdown } from '../../Markdown.tsx';
import { DecisionToggle, tradeItemKey, waiverItemKey, type DecisionTracker } from './decisions.tsx';
import { JOB_META, jobTitle, parseKey, type JobMeta } from './meta.ts';
import { NewsList } from './parts.tsx';
import {
  faabBid, KINDS, SHAPES, metas, pts, record, unid,
  type CardData, type DigestCard, type HistoryCard, type MissRow, type PlayerRef, type RetroCard,
  type SeasonRow, type Shape, type TradesCard, type TrendsCard, type WaiverCandidateData, type WaiversCard,
} from './shapes.tsx';
import type { Result } from './week.ts';

function PlayerName({ p, className = 'text-[14px] font-medium' }: { p: PlayerRef; className?: string }) {
  const tag = [p.pos, p.team].filter(Boolean).join(' ');
  return (
    <span className={`inline-flex flex-wrap items-center gap-1.5 ${className}`}>
      <span>{p.name}</span>
      {tag && <span className="rounded-[5px] bg-soft px-1.5 py-px font-mono text-[11px] font-semibold text-muted">{tag}</span>}
    </span>
  );
}

const chip = 'rounded-md bg-soft px-1.5 py-0.5 text-[11px] font-medium text-ink-2';
const Chip = ({ children, tone = chip }: { children: ReactNode; tone?: string }) => <span className={tone}>{children}</span>;
const H = ({ children }: { children: ReactNode }) => <h3 className="m-0 mt-4 mb-1 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted">{children}</h3>;
const Row = ({ children, className = '' }: { children: ReactNode; className?: string }) => (
  <li className={`flex min-w-0 flex-col gap-1 border-t border-line py-3 first:border-t-0 ${className}`.trim()}>{children}</li>
);
const List = ({ children }: { children: ReactNode }) => <ul className="m-0 flex list-none flex-col p-0">{children}</ul>;
const Figure = ({ n, label, tag }: { n: string; label: string; tag?: ReactNode }) => (
  <div className="min-w-0">
    <p className="m-0 flex items-baseline gap-1.5 text-[22px] font-semibold tabular-nums tracking-[-0.02em]">{n}{tag}</p>
    <p className="m-0 text-[12px] text-muted">{label}</p>
  </div>
);
const Sum = ({ text }: { text: string }) => <Blurb text={text} whole />;

function WaiverHeader({ c }: { c: WaiversCard }) {
  const kind = c.waiver_type === 'faab' ? 'FAAB' : sentence(c.waiver_type);
  const detail = c.waiver_type === 'faab'
    ? (c.faab_left != null ? `$${c.faab_left} left` : undefined)
    : (c.my_priority != null ? `Priority ${c.my_priority} of ${c.teams}` : undefined);
  return (
    <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-muted">
      <Chip>{kind}</Chip>
      {detail && <span className="tabular-nums">{detail}</span>}
    </div>
  );
}

function CandidateBadges({ x }: { x: WaiverCandidateData }) {
  const bid = faabBid(x);
  const meta = [x.market_rank && `ROS ${x.market_rank}`, x.snap_trend && `Snaps ${x.snap_trend}`, x.playoff_sched].filter((v): v is string => Boolean(v));
  if (!bid && !meta.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pl-7 text-[11.5px] tabular-nums text-muted">
      {bid && <Chip tone="rounded bg-warning-bg px-1.5 py-0.5 font-mono text-[11px] font-semibold text-warning">{bid}</Chip>}
      {meta.map((item) => (
        <Chip key={item} tone="rounded bg-soft px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{item}</Chip>
      ))}
    </div>
  );
}

function CandidateDetails({ x }: { x: WaiverCandidateData }) {
  const posTeam = [x.player.pos, x.player.team].filter(Boolean).join(' ');
  return (
    <div className="flex flex-wrap items-center gap-2 pl-7 text-[12px] text-muted">
      {posTeam && <Chip tone="rounded-[5px] bg-soft px-1.5 py-px font-mono text-[11px] font-semibold text-muted">{posTeam}</Chip>}
      {x.bye != null && <span>{`Bye ${x.bye}`}</span>}
      {x.owned_pct != null && <span className="ml-auto tabular-nums">{`${x.owned_pct}% owned`}</span>}
    </div>
  );
}

function WaiverCandidate({ x, decisions }: { x: WaiverCandidateData; decisions?: DecisionTracker }) {
  const itemKey = waiverItemKey(x.player);
  const skipped = decisions?.get(itemKey) === 'skipped';
  return (
    <Row className={skipped ? 'opacity-60' : ''}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="w-5 flex-none text-[12px] text-muted">{x.rank}</span>
        <span className="min-w-0 flex-1 break-words text-[14px] font-medium">
          {`+ ${x.player.name}`}
          {x.breakout && <> <Chip tone="rounded-md bg-success-bg px-1.5 py-0.5 text-[10.5px] font-semibold text-success">Breakout</Chip></>}
        </span>
        <span className="flex-none text-[14px] font-semibold tabular-nums">{x.proj.toFixed(1)}</span>
      </div>
      <CandidateDetails x={x} />
      <CandidateBadges x={x} />
      {x.drop && <p className="m-0 pl-7 text-[13px] text-ink-2">{`− ${x.drop.player.name}`}{x.drop.role === 'starter' && <> <Chip>Starter</Chip></>}{x.drop.player.inj && <> <Chip>{x.drop.player.inj}</Chip></>}</p>}
      <div className="pl-7">
        <Blurb text={x.why} />
        <NewsList items={x.news ?? []} />
        <DecisionToggle itemKey={itemKey} label={x.player.name} tracker={decisions} />
      </div>
    </Row>
  );
}

function Waivers({ c: raw, decisions }: { c: CardData; decisions?: DecisionTracker }) {
  const c = raw as WaiversCard;
  const also = c.also_checked ?? [];
  return (
    <>
      <Sum text={c.summary} />
      <WaiverHeader c={c} />
      <List>{c.candidates.map((x) => <WaiverCandidate key={x.rank} x={x} decisions={decisions} />)}</List>
      {also.length > 0 && (
        <details className="text-[13px]">
          <summary className="flex min-h-11 cursor-pointer items-center text-ink-2">{`${also.length} more players checked`}</summary>
          <List>{also.map((a) => <Row key={a.player.id}><PlayerName p={a.player} className="text-[13px] font-medium" /><Blurb text={a.why} /></Row>)}</List>
        </details>
      )}
    </>
  );
}

function Trades({ c: raw, decisions }: { c: CardData; decisions?: DecisionTracker }) {
  const c = raw as TradesCard;
  const deals = c.suggestions ?? [];
  return (
    <>
      <Sum text={c.summary} />
      <List>
        {deals.map((d, i) => {
          const itemKey = tradeItemKey(d);
          const skipped = decisions?.get(itemKey) === 'skipped';
          return (
            <Row key={i} className={skipped ? 'opacity-60' : ''}>
              <span className="break-words text-[14px] font-medium">{d.partner!.team}</span>
              <p className="m-0 text-[13px] text-ink-2">{`Give ${d.give!.name}, get ${d.get!.name}`}</p>
              <Blurb text={d.note} />
              <NewsList items={d.news ?? []} />
              <DecisionToggle itemKey={itemKey} label={`${d.partner!.team}: ${d.give!.name} for ${d.get!.name}`} tracker={decisions} />
            </Row>
          );
        })}
      </List>
    </>
  );
}

function Trends({ c: raw }: { c: CardData }) {
  const c = raw as TrendsCard;
  const items = c.items!;
  const kinds = [...new Set(items.map((i) => i.kind))];
  return (
    <>
      <Sum text={c.summary} />
      {kinds.map((k) => (
        <section key={k}>
          <H>{KINDS[k] ?? sentence(k)}</H>
          <List>
            {items.filter((i) => i.kind === k).map((i, n) => (
              <Row key={n}>
                {i.player && <PlayerName p={i.player} />}
                <Blurb text={unid(i.text).replace(`${i.player?.name}: `, '')} />
                {i.link ? <a href={i.link} target="_blank" rel="noreferrer" className="text-[12px] text-link">{i.source}</a> : <span className="text-[12px] text-muted">{i.source}</span>}
              </Row>
            ))}
          </List>
        </section>
      ))}
      {c.source_note && <details className="text-[13px]"><summary className="flex min-h-11 cursor-pointer items-center text-ink-2">Source notes</summary><Blurb text={unid(c.source_note)} whole /></details>}
    </>
  );
}

function Score({ team, pts: n }: { team: string; pts: number }) {
  return <div className="flex min-w-0 items-baseline justify-between gap-2"><span className="min-w-0 break-words text-[13px]">{team.trim()}</span><span className="text-[14px] font-semibold tabular-nums">{n.toFixed(2)}</span></div>;
}

function Recap({ c: raw }: { c: CardData }) {
  const c = raw as DigestCard;
  const games = [...c.games!].sort((a, b) => Number(b.mine) - Number(a.mine));
  const standings = c.playoff_line!.standings;
  return (
    <>
      <Sum text={c.summary} />
      <List>
        {games.map((g) => (
          <Row key={g.id}>
            <Score team={g.home.team} pts={g.home.pts} />
            <Score team={g.away.team} pts={g.away.pts} />
            <Blurb text={g.note} />
          </Row>
        ))}
      </List>
      <div className="mt-4 mb-1 flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted">Standings</h3>
        <span className="text-[12px] text-muted">{`Top ${standings.filter((s) => s.in_playoff_line).length} make it`}</span>
      </div>
      <List>{standings.map((s) => <li key={s.rosterId} className="flex gap-2 py-1.5 text-[13px]"><span className="w-5 text-muted">{s.rank}</span><span className="min-w-0 flex-1 break-words">{s.team.trim()}</span><span className="tabular-nums text-ink-2">{record(s)}</span></li>)}</List>
      {c.source_note && <p className="m-0 mt-2 text-[12px] text-muted">{c.source_note}</p>}
    </>
  );
}

function Misses({ title, rows }: { title: string; rows: MissRow[] }) {
  if (!rows.length) return null;
  return (
    <>
      <H>{title}</H>
      <List>
        {rows.map((m, i) => (
          <Row key={i}>
            <div className="flex min-w-0 items-baseline gap-2"><span className="flex-none font-semibold tabular-nums text-warning">{`+${pts(m.swing ?? m.pts! - m.over_pts!)}`}</span><span className="min-w-0 break-words text-[14px] font-medium">{`${(m.better ?? m).name} over ${(m.started ?? { name: m.over_name }).name}`}</span></div>
            <div><Chip>{m.knowable ? 'Knowable' : 'Not knowable'}</Chip></div>
            <Blurb text={m.why} />
          </Row>
        ))}
      </List>
    </>
  );
}

function Retro({ c: raw }: { c: CardData }) {
  const c = raw as RetroCard;
  if (c.bye) return <Sum text={c.summary ?? 'Bye week.'} />;
  return (
    <>
      <div className="grid grid-cols-3 gap-3">
        <Figure
          n={pts(c.started)}
          label="scored"
          tag={<span className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-bold uppercase tracking-[0.06em] ${c.won ? 'bg-success-bg text-success' : 'bg-danger-bg text-danger'}`}>{c.won ? 'Won' : 'Lost'}</span>}
        />
        <Figure n={pts(c.best)} label="best possible" />
        <Figure n={pts(c.left)} label="left on bench" />
      </div>
      {c.summary && <div className="mt-3"><Sum text={c.summary} /></div>}
      <Misses title="Lineup misses" rows={c.misses ?? []} />
      <Misses title="Waiver misses" rows={c.waiver_misses ?? []} />
      {(c.lessons?.length ?? 0) > 0 && <><H>Lessons</H><List>{c.lessons!.map((l) => <Row key={l}><Blurb text={l} whole /></Row>)}</List></>}
    </>
  );
}

function Season({ s }: { s: SeasonRow }) {
  const draft = s.draft ?? [];
  const count = (v: string) => draft.filter((d) => d.verdict === v).length;
  const bits = [`${count('steal')} steals`, `${count('reach')} reaches`].filter((b) => !b.startsWith('0 '));
  const facts = [`PF rank ${s.pf_rank}`, `PA rank ${s.pa_rank}`, `Efficiency ${s.eff}%`, `Bench ${pts(s.left_total)}`, ...(bits.length ? [`Draft: ${bits.join(', ')}`] : [])];
  return (
    <Row>
      <div className="flex min-w-0 items-baseline gap-2"><span className="text-[15px] font-semibold">{s.season}</span><span className="tabular-nums text-ink-2">{record(s)}</span>{s.in_progress ? <Chip>In progress</Chip> : s.champion && <span className="min-w-0 break-words text-[12px] text-muted">{`Champion ${s.champion}`}</span>}</div>
      <div className="flex flex-wrap gap-1.5">{facts.map((f) => <Chip key={f}>{f}</Chip>)}</div>
      {s.note && <Blurb text={s.note} />}
      {(s.cited ?? []).map((p) => <p key={p.pick} className="m-0 text-[12px] text-muted">{`Pick ${p.pick} ${p.player.name}: ${p.player.pos}${p.drafted_as} drafted, ${p.player.pos}${p.finished} finish, ${sentence(String(p.verdict).replace(/_/g, ' '))}`}</p>)}
    </Row>
  );
}

function History({ c: raw }: { c: CardData }) {
  const c = raw as HistoryCard;
  return <><Sum text={c.summary} /><List>{c.seasons!.map((s) => <Season key={s.season} s={s} />)}</List></>;
}

/** One Sleeper job: its `label` wherever the job itself is named, the `title` of a week's result (Week 9 recap), the line under that title in
 * a past week, its running line, its colour on the week strip, its closed card (Shape, meta beside the title, width) and its opened View. */
type Job = JobMeta & {
  what: string; tone: string; View?: ComponentType<{ c: CardData; decisions?: DecisionTracker }>;
  Shape?: ComponentType<Shape>; meta?: (c: CardData) => string | undefined; width?: (c: CardData) => 'wide' | 'quiet' | undefined;
};

export const JOBS: Record<string, Job> = {
  lineup: { ...JOB_META.lineup, what: 'Your starters and bench', tone: 'bg-link' },
  waivers: { ...JOB_META.waivers, what: 'Claims for the week', tone: 'bg-warning', View: Waivers, Shape: SHAPES.waivers, meta: metas.waivers },
  'trade-finder': { ...JOB_META['trade-finder'], what: 'Deals worth asking about', tone: 'bg-success', View: Trades, Shape: SHAPES.trades, width: (c) => ((c as TradesCard).suggestions?.length ? undefined : 'quiet') },
  trends: { ...JOB_META.trends, what: 'Role shifts, breakouts & early news', tone: 'bg-info', View: Trends, Shape: SHAPES.trends, meta: metas.trends },
  digest: { ...JOB_META.digest, what: 'League recap', tone: 'bg-muted', View: Recap, Shape: SHAPES.digest, meta: metas.digest, width: () => 'wide' },
  retro: { ...JOB_META.retro, what: 'Your lineup calls, looked back on', tone: 'bg-muted', View: Retro, Shape: SHAPES.retro },
  history: { ...JOB_META.history, what: 'Your seasons so far', tone: 'bg-info', View: History, Shape: SHAPES.history, meta: metas.history },
};
export const ORDER = Object.keys(JOBS);
// Retro is retired from the current week and job menu, but stays readable in past weeks.
export const RUNNABLE = ORDER.filter((j) => j !== 'retro');
// The lineup heads the current week on its own.
export const CURRENT = RUNNABLE.filter((j) => j !== 'lineup');

export { jobTitle, parseKey };

// A recap sealed before its week is played is a preview.
const preview = (job: string, card?: CardData) => job === 'digest' && card?.past === false;

export const titleOf = (r: Result) => jobTitle(r.job, r.week, r.card);

/** What a result is, for the line under its title in a past week. */
export const whatIs = (r: Result) => (preview(r.job, r.card) ? 'Preview of the week' : JOBS[r.job]?.what ?? '');

/** The opened view of a result; the lineup has its own. */
export function Full({ r, decisions }: { r: Result; decisions?: DecisionTracker }) {
  const Body = JOBS[r.job]?.View;
  return Body ? <Body c={r.card} decisions={decisions} /> : <Markdown text={(r.card.summary as string | undefined) ?? ''} />;
}
