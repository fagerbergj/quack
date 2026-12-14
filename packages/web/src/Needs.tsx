import { useEffect, useState } from 'react';
import { approvalOf, decideApproval, listAsks, questionOf, type Approval, type Ask } from './api.ts';
import { useRunAgain } from './Failures.tsx';
import { Args } from './JsonView.tsx';
import { titleOf } from './kinds.ts';
import { askTag, syncNotifications } from './notifications.ts';
import { QuestionCard } from './Questions.tsx';
import { age, failedLine, needId, type Row } from './sessions.ts';
import { useLoad } from './useLoad.ts';

const btn = 'min-h-11 cursor-pointer rounded-[10px] px-4 text-[13.5px] lg:min-h-0 lg:px-3.5 lg:py-1.5 lg:text-[13px]';
const prim = `${btn} bg-ink font-semibold text-on-ink hover:bg-ink-2 disabled:opacity-50`;
const sec = `${btn} border border-line-strong bg-soft font-medium text-ink hover:border-danger-line hover:text-danger disabled:opacity-50`;
const cancelBtn = `${btn} border border-line-strong bg-soft font-medium text-ink-2 hover:text-ink disabled:opacity-50`;
const card = 'flex flex-col gap-3 rounded-2xl border p-4';
const PREVIEW_LIMIT = 6;
const MAX_HEADLINE = 120;
const INLINE_LABEL_SPLIT = /(?:^|(?<=[.!?])\s+)(?=[A-Z][a-z]+(?:\s+[a-z]+){0,2}:\s)/;
const LABELED_BLOCK = /^([A-Z][A-Za-z0-9 ]{1,24}):\s+([\s\S]+)$/;

type PreviewItem = { title: string; subtitle?: string };
type BodyBlock = { label?: string; text: string };

const humanizeTool = (tool: string) => {
  const words = tool.replace(/[_-]+/g, ' ').trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : 'Action';
};

// A one-line `approvalSummary` (or `summary`) in an approval's args is its human description.
export function describe(args: unknown): string | undefined {
  const rec = args as { approvalSummary?: unknown; summary?: unknown } | null | undefined;
  const s = typeof rec?.approvalSummary === 'string' && rec.approvalSummary.trim() ? rec.approvalSummary : rec?.summary;
  return typeof s === 'string' && s.trim() ? s.trim() : undefined;
}

function approvalCopy(tool: string, args: unknown): { headline?: string; body?: string } {
  const rec = args as { approvalSummary?: unknown; summary?: unknown } | null | undefined;
  const short = typeof rec?.approvalSummary === 'string' ? rec.approvalSummary.trim() : '';
  const summary = typeof rec?.summary === 'string' ? rec.summary.trim() : '';
  if (short) return { headline: short, ...(summary && summary !== short && { body: summary }) };
  if (!summary) return {};
  if (!summary.includes('\n') && summary.length <= MAX_HEADLINE) return { headline: summary };
  const [first = '', ...rest] = summary.split('\n').map((l) => l.trim()).filter(Boolean);
  if (rest.length > 0 && first.length <= MAX_HEADLINE) return { headline: first, body: rest.join('\n') };
  return { headline: humanizeTool(tool), body: summary };
}

function bodyBlocks(body: string): BodyBlock[] {
  const raw = body.includes('\n')
    ? body.split(/\n+/).map((s) => s.trim()).filter(Boolean)
    : (() => {
        const split = body.split(INLINE_LABEL_SPLIT).map((s) => s.trim()).filter(Boolean);
        return split.length > 1 ? split : [body];
      })();
  return raw.map((part) => {
    const m = LABELED_BLOCK.exec(part);
    return m ? { label: m[1]!, text: m[2]! } : { text: part };
  });
}

function ApprovalBody({ body }: { body?: string }) {
  if (!body) return null;
  const blocks = bodyBlocks(body);
  return (
    <div className="flex flex-col gap-2 text-[13.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      {blocks.map((b, i) => (
        <p key={i} className="m-0">
          {b.label && <span className="font-medium text-ink">{`${b.label}: `}</span>}
          {b.text}
        </p>
      ))}
    </div>
  );
}

function previewOf(args: unknown): PreviewItem[] {
  const raw = (args as { preview?: unknown } | null | undefined)?.preview;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || typeof x !== 'object' || typeof (x as { title?: unknown }).title !== 'string') return [];
    const sub = (x as { subtitle?: unknown }).subtitle;
    return [{ title: (x as { title: string }).title, ...(typeof sub === 'string' && sub.trim() && { subtitle: sub.trim() }) }];
  });
}

function rawArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const { approvalSummary: _s, preview: _p, summary: _sum, ...rest } = args as Record<string, unknown>;
  return Object.keys(rest).length ? rest : undefined;
}

function ApprovalPreview({ items }: { items: PreviewItem[] }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, PREVIEW_LIMIT);
  const more = items.length - shown.length;
  return (
    <div className="flex flex-col gap-1.5">
      <ul className={`m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line bg-soft/60 p-0 ${all ? 'max-h-64 overflow-y-auto' : ''}`}>
        {shown.map((item, i) => (
          <li key={i} className="flex min-w-0 flex-col gap-0.5 px-3 py-2">
            <span className="text-[13px] font-medium text-ink [overflow-wrap:anywhere]" title={item.title}>{item.title}</span>
            {item.subtitle && <span className="text-[12.5px] leading-snug text-ink-2 [overflow-wrap:anywhere]" title={item.subtitle}>{item.subtitle}</span>}
          </li>
        ))}
      </ul>
      {items.length > PREVIEW_LIMIT && (
        <button type="button" onClick={() => setAll((v) => !v)} className="min-h-9 self-start cursor-pointer border-0 bg-transparent p-0 text-[12.5px] text-link hover:underline lg:min-h-0">
          {all ? 'Show fewer' : `Show all ${items.length} items (+${more} more)`}
        </button>
      )}
    </div>
  );
}

/** One pending approval, answerable in place; `done` runs once the server has the decision or says it was already made. */
export function ApprovalCard({ sessionKey, title, a, now, done, inSession = false }: { sessionKey: string; title: string; a: Approval; now: number; done: () => void; inSession?: boolean }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  // Which decision is in flight: a stopped session boots before it records one, so the card says so at once.
  const [busy, setBusy] = useState<'approve' | 'reject'>();
  const decide = (decision: 'approve' | 'reject') => {
    if (busy) return;
    setBusy(decision);
    setError('');
    void decideApproval(sessionKey, a.id, decision, decision === 'reject' ? reason.trim() : undefined).then(done, (e: Error) => setError(e.message)).finally(() => setBusy(undefined));
  };
  const { headline, body } = approvalCopy(a.tool, a.args);
  const preview = previewOf(a.args);
  const detailsArgs = rawArgs(a.args);
  const href = `#/s/${encodeURIComponent(sessionKey)}`;
  return (
    <section id={needId(a.id)} aria-label="Approval" aria-busy={!!busy} className={`${card} border-line border-l-[3px] border-l-warning bg-surface shadow-card`}>
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold tracking-[.06em] text-warning uppercase">Approval</span>
          <time className="whitespace-nowrap text-[12px] tabular-nums text-muted">{age(new Date(a.requestedAt).toISOString(), now)}</time>
        </div>
        {headline
          ? <h3 className="m-0 text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink [overflow-wrap:anywhere]">{headline}</h3>
          : <a href={href} className="text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink no-underline [overflow-wrap:anywhere]">{`${title} wants to continue`}</a>}
        {headline && !inSession && <a href={href} className="line-clamp-1 text-[12.5px] text-link no-underline hover:underline [overflow-wrap:anywhere]">{title}</a>}
      </div>
      <ApprovalBody body={body} />
      <ApprovalPreview items={preview} />
      <details className="text-[13px] text-ink-2">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 text-[12.5px] text-link lg:min-h-7 [&::-webkit-details-marker]:hidden">
          <span aria-hidden="true" className="text-[10px]">▸</span>
          Details
        </summary>
        <div className="mt-1.5 flex flex-col gap-1.5 rounded-xl border border-line bg-soft/40 p-2.5">
          <p className="m-0 font-mono text-[12px] text-ink-2">{a.tool}</p>
          {detailsArgs !== undefined && <Args value={detailsArgs} />}
        </div>
      </details>
      {rejecting && (
        <label className="flex flex-col gap-1 text-[13px] text-ink-2">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} className="focus-ring min-h-11 rounded-[10px] border border-line-strong bg-canvas px-3 text-sm text-ink lg:min-h-9" />
        </label>
      )}
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      <div className="flex flex-wrap gap-2 border-t border-line pt-3">
        {rejecting ? (
          <>
            <button type="button" aria-label={`Confirm reject ${title}`} disabled={!!busy} onClick={() => decide('reject')} className={prim}>{busy === 'reject' ? 'Rejecting…' : 'Confirm reject'}</button>
            <button type="button" disabled={!!busy} onClick={() => { setRejecting(false); setReason(''); }} className={cancelBtn}>Cancel</button>
          </>
        ) : (
          <>
            <button type="button" aria-label={`Approve ${title}`} disabled={!!busy} onClick={() => decide('approve')} className={prim}>{busy === 'approve' ? 'Approving…' : 'Approve'}</button>
            <button type="button" aria-label={`Reject ${title}`} disabled={!!busy} onClick={() => setRejecting(true)} className={sec}>Reject</button>
          </>
        )}
      </div>
    </section>
  );
}

function FailedCard({ row, done }: { row: Row; done: () => void }) {
  const { run, busy, error } = useRunAgain(row.key, done);
  const title = titleOf(row);
  return (
    <section aria-label="Failed run" className={`${card} border-danger-line bg-danger-bg`}>
      <a href={`#/s/${encodeURIComponent(row.key)}`} className="text-[14.5px] font-semibold text-ink no-underline [overflow-wrap:anywhere]">{title}</a>
      <p className="m-0 text-[13px] text-danger [overflow-wrap:anywhere]">{failedLine(row.failures[0]!)}</p>
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      <span className="flex"><button type="button" aria-label={`Run ${title} again`} disabled={busy} onClick={run} className={prim}>Run again</button></span>
    </section>
  );
}

const NO_ASKS: Ask[] = [];
const askId = (a: Ask) => `${a.session}:${a.id}`;

// The rows say which sessions wait and since when, so the asks are read again only when that changes.
// shortcut: an ask swapped for another between ticks, at the same count and oldest, shows at the next change; carry the newest ask's time on the row if that bites.
function usePending(rows: Row[]) {
  const stamp = rows.filter((r) => r.pendingAsks).map((r) => `${r.key}:${r.pendingAsks}:${r.oldestAskAt}`).join(',');
  return useLoad(() => (stamp ? listAsks('state:pending') : Promise.resolve(NO_ASKS)), [stamp], NO_ASKS);
}

/** Everything waiting on the person, answerable in place. A running session's failure is already being retried, so it is not listed. */
export function Needs({ rows, now, reload }: { rows: Row[]; now: number; reload: () => void }) {
  const { data: asks, error } = usePending(rows);
  // A resolved card goes at once, before the next tick reads the rows again; a re-ask of the same id is newer, so it shows.
  const [resolved, setResolved] = useState<string[]>([]);
  const asked = (a: Ask) => `${askId(a)}@${a.createdAt}`;
  const open = asks.filter((a) => !resolved.includes(asked(a)));
  useEffect(() => {
    if (asks !== NO_ASKS && !error) void syncNotifications({ pendingAskTags: new Set(asks.map((a) => askTag(a.session, a.id))) });
  }, [asks, error]);
  const done = (a: Ask) => () => (setResolved((d) => [...d, asked(a)]), reload());
  const titled = (key: string) => {
    const row = rows.find((r) => r.key === key);
    return row ? titleOf(row) : key;
  };
  const failed = rows.filter((r) => r.failures.length);
  const count = open.length + failed.length;
  if (!count && !error) return null;
  return (
    <section aria-label="Needs you" className="flex flex-col gap-2">
      <h2 className="m-0 font-sans text-xs font-semibold tracking-[.06em] text-warning uppercase">{`Needs you · ${count}`}</h2>
      {error && <p role="alert" className="m-0 text-[13px] text-danger">{error}</p>}
      {open.map((a) => a.type === 'question'
        ? <QuestionCard key={askId(a)} sessionKey={a.session} d={questionOf(a)} now={now} title={titled(a.session)} done={done(a)} />
        : <ApprovalCard key={askId(a)} sessionKey={a.session} title={titled(a.session)} a={approvalOf(a)} now={now} done={done(a)} />)}
      {failed.map((row) => <FailedCard key={row.key} row={row} done={reload} />)}
    </section>
  );
}
