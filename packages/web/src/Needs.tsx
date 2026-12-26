import { useEffect, useState } from 'react';
import { approvalOf, decideApproval, listAsks, questionOf, type Approval, type Ask, type Resolution } from './api.ts';
import { useRunAgain } from './Failures.tsx';
import { Args } from './JsonView.tsx';
import { titleOf } from './kinds.ts';
import { askTag, syncNotifications } from './notifications.ts';
import { QuestionCard } from './Questions.tsx';
import { age, failedLine, needId, type Row } from './sessions.ts';
import { StatusMark, type Mark } from './StatusIcon.tsx';
import { Badge, Button, EmptyState, ListCard, TabBar, type BadgeTone } from './ui/index.ts';
import { useLoad } from './useLoad.ts';

export type ApprovalRisk = 'high' | 'routine';
export type ApprovalOutcome = { decision: 'approve' | 'reject'; reason?: string };

const card = 'flex flex-col gap-3 rounded-xl border p-4';
const PREVIEW_LIMIT = 6;
const MAX_HEADLINE = 120;
const TOAST_MS = 6_000;
const INLINE_LABEL_SPLIT = /(?:^|(?<=[.!?])\s+)(?=[A-Z][a-z]+(?:\s+[a-z]+){0,2}:\s)/;
const LABELED_BLOCK = /^([A-Z][A-Za-z0-9 ]{1,24}):\s+([\s\S]+)$/;
const HIGH_RISK_TOOL = /(?:^|[_:\-\s/])(delete|del|trash|remove|rm|drop|purge|destroy|wipe|discard|unsubscribe|forward|grant|merge|push|send|post|publish|deliver|bash|shell|exec|deploy|rotate|revoke|dismiss|transfer|pay|reset|kill|comment|reply)(?:$|[_:\-\s/])/i;
const ROUTINE_TOOL = /(?:^|[_:\-\s/])(read|get|list|search|fetch|find|inspect|label|labels|tag|tags|archive|draft|hold|snooze|mark|mute|star|pin|triage|classify|summarize|digest)(?:$|[_:\-\s/])/i;
const HIGH_RISK_SUMMARY = /^(?:delete|trash|remove|drop|purge|destroy|merge|push|send|post|publish|deploy|rotate|revoke|dismiss)\b/i;

const RISK_META: Record<ApprovalRisk, { border: string; kicker: string; badge: string; tone: BadgeTone; why: string; next: string }> = {
  high: {
    border: 'border-l-danger',
    kicker: 'text-danger',
    badge: 'High risk',
    tone: 'danger',
    why: 'This action can change external state or is hard to undo, so it paused for careful review.',
    next: 'Approve to run it and resume the session, or reject with guidance.',
  },
  routine: {
    border: 'border-l-warning',
    kicker: 'text-warning',
    badge: 'Routine',
    tone: 'neutral',
    why: 'This non-destructive action paused for confirmation before continuing.',
    next: 'Approve to run it and continue the session, or reject to skip it.',
  },
};

type PreviewItem = { title: string; subtitle?: string };
type BodyBlock = { label?: string; text: string };
type ResolvedEntry = {
  key: string;
  sessionKey: string;
  sessionTitle: string;
  label: string;
  decision: 'approved' | 'rejected' | 'answered';
  note?: string;
  resolvedAt: number;
};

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

/** Classifies a tool approval as high-risk (destructive/irreversible/external) or routine (non-destructive). */
export function classifyApprovalRisk(tool: string, args?: unknown): ApprovalRisk {
  if (HIGH_RISK_TOOL.test(tool)) return 'high';
  const summary = describe(args);
  if (summary && HIGH_RISK_SUMMARY.test(summary)) return 'high';
  if (ROUTINE_TOOL.test(tool)) return 'routine';
  return 'high';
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

function ApprovalCues({ risk }: { risk: ApprovalRisk }) {
  const meta = RISK_META[risk];
  return (
    <dl className="m-0 grid gap-1.5 rounded-xl border border-line bg-soft/50 px-3 py-2 text-[12.5px]">
      <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
        <dt className="flex-none font-medium text-ink">Why it paused</dt>
        <dd className="m-0 text-ink-2">{meta.why}</dd>
      </div>
      <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
        <dt className="flex-none font-medium text-ink">What happens next</dt>
        <dd className="m-0 text-ink-2">{meta.next}</dd>
      </div>
    </dl>
  );
}

function ApprovalActions({ title, rejecting, busy, onApprove, onStartReject, onConfirmReject, onCancelReject }: {
  title: string;
  rejecting: boolean;
  busy?: 'approve' | 'reject';
  onApprove: () => void;
  onStartReject: () => void;
  onConfirmReject: () => void;
  onCancelReject: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2.5">
      {rejecting ? (
        <>
          <Button size="sm" variant="danger" aria-label={`Confirm reject ${title}`} disabled={!!busy} onClick={onConfirmReject}>
            {busy === 'reject' ? 'Rejecting…' : 'Confirm reject'}
          </Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={onCancelReject}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="primary" aria-label={`Approve ${title}`} disabled={!!busy} onClick={onApprove}>
            {busy === 'approve' ? 'Approving…' : 'Approve'}
          </Button>
          <Button size="sm" variant="ghost" aria-label={`Reject ${title}`} disabled={!!busy} onClick={onStartReject} className="text-muted hover:text-ink">
            Reject
          </Button>
        </>
      )}
    </div>
  );
}

function ApprovalHeader({ risk, headline, title, href, inSession, requestedAt, now, selected, onToggleSelect }: {
  risk: ApprovalRisk;
  headline?: string;
  title: string;
  href: string;
  inSession: boolean;
  requestedAt: number;
  now: number;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const meta = RISK_META[risk];
  const canSelect = risk === 'routine' && Boolean(onToggleSelect);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {canSelect && (
            <input
              type="checkbox"
              checked={Boolean(selected)}
              onChange={onToggleSelect}
              aria-label={`Select approval ${headline ?? title}`}
              className="size-4 flex-none cursor-pointer accent-accent"
            />
          )}
          <span className={`text-[11px] font-semibold tracking-[.06em] uppercase ${meta.kicker}`}>Approval</span>
          <Badge tone={meta.tone}>{meta.badge}</Badge>
        </div>
        <time className="whitespace-nowrap text-[12px] tabular-nums text-muted">{age(new Date(requestedAt).toISOString(), now)}</time>
      </div>
      {headline
        ? <h3 className="m-0 text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink [overflow-wrap:anywhere]">{headline}</h3>
        : <a href={href} className="text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink no-underline [overflow-wrap:anywhere]">{`${title} wants to continue`}</a>}
      {headline && !inSession && <a href={href} className="line-clamp-1 text-[12.5px] text-link no-underline hover:underline [overflow-wrap:anywhere]">{title}</a>}
    </div>
  );
}

/** One pending approval, answerable in place; `done` runs once the server has the decision or says it was already made. */
export function ApprovalCard({
  sessionKey,
  title,
  a,
  now,
  done,
  inSession = false,
  selected,
  onToggleSelect,
}: {
  sessionKey: string;
  title: string;
  a: Approval;
  now: number;
  done: (outcome?: ApprovalOutcome) => void;
  inSession?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  // Which decision is in flight: a stopped session boots before it records one, so the card says so at once.
  const [busy, setBusy] = useState<'approve' | 'reject'>();
  const decide = (decision: 'approve' | 'reject') => {
    if (busy) return;
    setBusy(decision);
    setError('');
    const note = decision === 'reject' ? reason.trim() : undefined;
    void decideApproval(sessionKey, a.id, decision, note)
      .then(() => done({ decision, ...(note && { reason: note }) }), (e: Error) => setError(e.message))
      .finally(() => setBusy(undefined));
  };
  const { headline, body } = approvalCopy(a.tool, a.args);
  const risk = classifyApprovalRisk(a.tool, a.args);
  const preview = previewOf(a.args);
  const detailsArgs = rawArgs(a.args);
  const href = `#/s/${encodeURIComponent(sessionKey)}`;
  return (
    <section
      id={needId(a.id)}
      aria-label="Approval"
      aria-busy={!!busy}
      className={`${card} border-line border-l-[3px] ${RISK_META[risk].border} ${selected ? 'bg-soft/40' : 'bg-surface'} shadow-card`}
    >
      <ApprovalHeader
        risk={risk}
        headline={headline}
        title={title}
        href={href}
        inSession={inSession}
        requestedAt={a.requestedAt}
        now={now}
        selected={selected}
        onToggleSelect={onToggleSelect}
      />
      <ApprovalBody body={body} />
      <ApprovalPreview items={preview} />
      <ApprovalCues risk={risk} />
      <details className="text-[13px] text-ink-2">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 text-[12.5px] text-link lg:min-h-7 [&::-webkit-details-marker]:hidden">
          <span aria-hidden="true" className="text-[10px]">▸</span>
          Raw parameters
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
      <ApprovalActions
        title={title}
        rejecting={rejecting}
        busy={busy}
        onApprove={() => decide('approve')}
        onStartReject={() => setRejecting(true)}
        onConfirmReject={() => decide('reject')}
        onCancelReject={() => { setRejecting(false); setReason(''); }}
      />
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
      <span className="flex"><Button size="sm" variant="primary" aria-label={`Run ${title} again`} disabled={busy} onClick={run}>Run again</Button></span>
    </section>
  );
}

const DECISION_META: Record<ResolvedEntry['decision'], { label: string; mark: Mark }> = {
  approved: { label: 'Approved', mark: 'ok' },
  rejected: { label: 'Rejected', mark: 'bad' },
  answered: { label: 'Answered', mark: 'ok' },
};

function ResolvedAuditList({ entries, now }: { entries: ResolvedEntry[]; now: number }) {
  if (!entries.length) {
    return <EmptyState title="No resolved items yet" detail="Decisions made during this session appear here." />;
  }
  return (
    <ListCard>
      {entries.map((entry) => {
        const meta = DECISION_META[entry.decision];
        return (
          <li key={entry.key}>
            <a
              href={`#/s/${encodeURIComponent(entry.sessionKey)}`}
              title={entry.note || entry.sessionTitle}
              className="focus-ring flex min-h-14 items-center gap-3 px-3.5 py-2.5 text-ink no-underline transition hover:bg-soft sm:px-4"
            >
              <StatusMark mark={meta.mark} label={meta.label} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-[14px] font-medium text-ink">{entry.label}</span>
                <span className="truncate text-xs text-muted">{entry.note || entry.sessionTitle}</span>
              </span>
              <time className="flex-none whitespace-nowrap text-xs tabular-nums text-muted">
                {age(new Date(entry.resolvedAt).toISOString(), now)}
              </time>
            </a>
          </li>
        );
      })}
    </ListCard>
  );
}

function ActionToast({ message, showViewResolved, onViewResolved, onDismiss }: {
  message: string;
  showViewResolved: boolean;
  onViewResolved: () => void;
  onDismiss: () => void;
}) {
  return (
    <div role="status" className="flex items-center justify-between gap-2 rounded-2xl border border-line-strong bg-surface px-3.5 py-2 text-[13px] text-ink shadow-card">
      <span className="min-w-0 truncate">{message}</span>
      <div className="flex flex-none items-center gap-1">
        {showViewResolved && (
          <Button size="sm" variant="ghost" onClick={onViewResolved} className="text-accent-ink">
            View resolved
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-label="Dismiss feedback" onClick={onDismiss}>
          ×
        </Button>
      </div>
    </div>
  );
}

function RoutineGroup({ items, selectedKeys, busy, now, titled, onToggleSelect, onToggleAll, onApproveSelected, onResolved }: {
  items: Ask[];
  selectedKeys: ReadonlySet<string>;
  busy: boolean;
  now: number;
  titled: (key: string) => string;
  onToggleSelect: (key: string) => void;
  onToggleAll: () => void;
  onApproveSelected: () => void;
  onResolved: (a: Ask, outcome?: ApprovalOutcome) => void;
}) {
  if (!items.length) return null;
  const selectedCount = items.filter((a) => selectedKeys.has(askedKey(a))).length;
  const allSelected = selectedCount === items.length;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <h3 className="m-0 flex items-baseline gap-1.5 font-sans text-[11.5px] font-semibold tracking-[.05em] text-ink-2 uppercase">
          <span>Routine</span>{' '}<span className="font-normal tabular-nums">{items.length}</span>
        </h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onToggleAll}>
            {allSelected ? 'Clear routine selection' : 'Select all routine'}
          </Button>
          {selectedCount > 0 && (
            <Button size="sm" variant="primary" disabled={busy} onClick={onApproveSelected}>
              {busy ? 'Approving…' : `Approve ${selectedCount} selected`}
            </Button>
          )}
        </div>
      </div>
      {items.map((a) => {
        const key = askedKey(a);
        return (
          <ApprovalCard
            key={askId(a)}
            sessionKey={a.session}
            title={titled(a.session)}
            a={approvalOf(a)}
            now={now}
            selected={selectedKeys.has(key)}
            onToggleSelect={() => onToggleSelect(key)}
            done={(outcome) => onResolved(a, outcome)}
          />
        );
      })}
    </div>
  );
}

function WaitingBody({ highRisk, routine, questions, failed, selectedKeys, bulkBusy, now, titled, onToggleSelect, onToggleAll, onApproveSelected, onApprovalDone, onQuestionDone, onReload }: {
  highRisk: Ask[];
  routine: Ask[];
  questions: Ask[];
  failed: Row[];
  selectedKeys: ReadonlySet<string>;
  bulkBusy: boolean;
  now: number;
  titled: (key: string) => string;
  onToggleSelect: (key: string) => void;
  onToggleAll: () => void;
  onApproveSelected: () => void;
  onApprovalDone: (a: Ask, outcome?: ApprovalOutcome) => void;
  onQuestionDone: (a: Ask, answer?: Resolution) => void;
  onReload: () => void;
}) {
  if (!highRisk.length && !routine.length && !questions.length && !failed.length) {
    return <EmptyState title="All caught up" detail="Everything waiting on you has been resolved." />;
  }
  return (
    <div className="flex flex-col gap-3">
      {highRisk.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="m-0 flex items-baseline gap-1.5 font-sans text-[11.5px] font-semibold tracking-[.05em] text-danger uppercase">
            <span>Needs careful review</span>{' '}<span className="font-normal tabular-nums">{highRisk.length}</span>
          </h3>
          {highRisk.map((a) => (
            <ApprovalCard
              key={askId(a)}
              sessionKey={a.session}
              title={titled(a.session)}
              a={approvalOf(a)}
              now={now}
              done={(o) => onApprovalDone(a, o)}
            />
          ))}
        </div>
      )}
      <RoutineGroup
        items={routine}
        selectedKeys={selectedKeys}
        busy={bulkBusy}
        now={now}
        titled={titled}
        onToggleSelect={onToggleSelect}
        onToggleAll={onToggleAll}
        onApproveSelected={onApproveSelected}
        onResolved={onApprovalDone}
      />
      {questions.map((a) => (
        <QuestionCard
          key={askId(a)}
          sessionKey={a.session}
          d={questionOf(a)}
          now={now}
          title={titled(a.session)}
          done={(ans) => onQuestionDone(a, ans)}
        />
      ))}
      {failed.map((row) => <FailedCard key={row.key} row={row} done={onReload} />)}
    </div>
  );
}

const NO_ASKS: Ask[] = [];
const askId = (a: Ask) => `${a.session}:${a.id}`;
const askedKey = (a: Ask) => `${askId(a)}@${a.createdAt}`;

function askLabel(a: Ask, fallback: string): string {
  if (a.type === 'question') {
    const q = questionOf(a);
    return q.title || q.question || fallback;
  }
  const ap = approvalOf(a);
  return approvalCopy(ap.tool, ap.args).headline ?? fallback;
}

async function runBulkApprovals(targets: Ask[]): Promise<{ succeeded: Ask[]; firstError: string }> {
  const results = await Promise.allSettled(targets.map((a) => decideApproval(a.session, a.id, 'approve').then(() => a)));
  const succeeded: Ask[] = [];
  let firstError = '';
  for (const r of results) {
    if (r.status === 'fulfilled') succeeded.push(r.value);
    else if (!firstError) firstError = r.reason instanceof Error ? r.reason.message : String(r.reason);
  }
  return { succeeded, firstError };
}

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
  const [history, setHistory] = useState<ResolvedEntry[]>([]);
  const [selectedRoutine, setSelectedRoutine] = useState<Set<string>>(() => new Set());
  const [tab, setTab] = useState<'waiting' | 'resolved'>('waiting');
  const [toast, setToast] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState('');

  const resolvedKeys = new Set(history.map((h) => h.key));
  const open = asks.filter((a) => !resolvedKeys.has(askedKey(a)));
  const questions = open.filter((a) => a.type === 'question');
  const approvals = open.filter((a) => a.type !== 'question');
  const highRisk = approvals.filter((a) => classifyApprovalRisk(approvalOf(a).tool, approvalOf(a).args) === 'high');
  const routine = approvals.filter((a) => classifyApprovalRisk(approvalOf(a).tool, approvalOf(a).args) === 'routine');

  useEffect(() => {
    if (asks !== NO_ASKS && !error) void syncNotifications({ pendingAskTags: new Set(asks.map((a) => askTag(a.session, a.id))) });
  }, [asks, error]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(''), TOAST_MS);
    return () => clearTimeout(id);
  }, [toast]);

  const titled = (key: string) => {
    const row = rows.find((r) => r.key === key);
    return row ? titleOf(row) : key;
  };

  const makeEntry = (a: Ask, decision: ResolvedEntry['decision'], note?: string): ResolvedEntry => {
    const sessionTitle = titled(a.session);
    return { key: askedKey(a), sessionKey: a.session, sessionTitle, label: askLabel(a, sessionTitle), decision, ...(note && { note }), resolvedAt: now };
  };

  const recordResolution = (a: Ask, decision: ResolvedEntry['decision'], note?: string) => {
    const entry = makeEntry(a, decision, note);
    setHistory((prev) => [entry, ...prev]);
    setSelectedRoutine((prev) => {
      if (!prev.has(entry.key)) return prev;
      const next = new Set(prev);
      next.delete(entry.key);
      return next;
    });
    const verb = decision === 'approved' ? 'Approved' : decision === 'rejected' ? 'Rejected' : 'Answered';
    setToast(`${verb} ${entry.label}`);
    reload();
  };

  const toggleSelect = (key: string) => setSelectedRoutine((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const toggleAllRoutine = () => {
    const keys = routine.map(askedKey);
    const allSelected = keys.every((k) => selectedRoutine.has(k));
    setSelectedRoutine(allSelected ? new Set() : new Set(keys));
  };

  const approveSelectedRoutine = async () => {
    const targets = routine.filter((a) => selectedRoutine.has(askedKey(a)));
    if (!targets.length || bulkBusy) return;
    setBulkBusy(true);
    setBulkError('');
    const { succeeded, firstError } = await runBulkApprovals(targets);
    if (succeeded.length) {
      const entries = succeeded.map((a) => makeEntry(a, 'approved'));
      const doneSet = new Set(entries.map((e) => e.key));
      setHistory((prev) => [...entries, ...prev]);
      setSelectedRoutine((prev) => new Set([...prev].filter((k) => !doneSet.has(k))));
      setToast(`Approved ${succeeded.length} routine ${succeeded.length === 1 ? 'action' : 'actions'}`);
      reload();
    }
    if (firstError) setBulkError(firstError);
    setBulkBusy(false);
  };

  const failed = rows.filter((r) => r.failures.length);
  const count = open.length + failed.length;
  if (!count && !error && !history.length) return null;

  return (
    <section aria-label="Needs you" className="flex flex-col gap-2.5">
      <h2 className="m-0 flex items-baseline gap-1.5 font-sans text-xs font-semibold tracking-[.06em] text-warning uppercase">
        <span>Needs you</span>{' '}<span className="font-normal tabular-nums">{count}</span>
      </h2>
      {history.length > 0 && (
        <TabBar
          label="Needs you views"
          value={tab}
          onChange={setTab}
          options={[
            ['waiting', <><span>Waiting</span><Badge tone={count > 0 ? 'warning' : 'neutral'} className="tabular-nums">{count}</Badge></>],
            ['resolved', <><span>Resolved</span><Badge tone="neutral" className="tabular-nums">{history.length}</Badge></>],
          ]}
        />
      )}
      {toast && (
        <ActionToast
          message={toast}
          showViewResolved={tab === 'waiting' && history.length > 0}
          onViewResolved={() => { setTab('resolved'); setToast(''); }}
          onDismiss={() => setToast('')}
        />
      )}
      {(error || bulkError) && <p role="alert" className="m-0 text-[13px] text-danger">{error || bulkError}</p>}
      {tab === 'resolved' ? (
        <ResolvedAuditList entries={history} now={now} />
      ) : (
        <WaitingBody
          highRisk={highRisk}
          routine={routine}
          questions={questions}
          failed={failed}
          selectedKeys={selectedRoutine}
          bulkBusy={bulkBusy}
          now={now}
          titled={titled}
          onToggleSelect={toggleSelect}
          onToggleAll={toggleAllRoutine}
          onApproveSelected={() => void approveSelectedRoutine()}
          onApprovalDone={(a, o) => recordResolution(a, o?.decision === 'reject' ? 'rejected' : 'approved', o?.reason)}
          onQuestionDone={(a, ans) => recordResolution(a, 'answered', ans?.choice)}
          onReload={reload}
        />
      )}
    </section>
  );
}
