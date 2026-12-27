import { memo, useMemo, useState, type ReactNode } from 'react';
import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai';
import { Thumbs, type Img } from './Attach.tsx';
import { EXTENSIONS } from './extensions/index.ts';
import { ledger, ledgerId, LedgerItem } from './Artifacts.tsx';
import type { AutoApproved, SealedArtifact } from './api.ts';
import type { MarkOf } from './delivered.ts';
import { Args } from './JsonView.tsx';
import { Markdown } from './Markdown.tsx';
import { Duck } from './Pond.tsx';
import { same } from './same.ts';
import { duration as formatDuration } from './sessions.ts';
import { ToolCallExtra } from './slots.tsx';
import { Badge } from './ui/index.ts';
import type { View } from './view.ts';

// Session view: user bubble, plain assistant prose, ONE collapsed activity line per run of work (thinking, tools),
// thin muted status lines (compacted); cards only for attention. 20px between turns, 8px inside; 14.5/13/12 type.

type Call = Extract<AssistantMessage['content'][number], { type: 'toolCall' }>;
type Step =
  | { t: 'think'; text: string }
  | { t: 'call'; call: Call; result?: ToolResultMessage; autoApproved?: AutoApproved }
  | { t: 'orphan'; result: ToolResultMessage; autoApproved?: AutoApproved };
type Item =
  | { k: 'user'; key: string; m: Message }
  | { k: 'compact'; key: string; m: Message }
  | { k: 'subagent'; key: string; m: Message; ok: boolean }
  | { k: 'prose'; key: string; text: string }
  | { k: 'error'; key: string; text: string }
  | { k: 'work'; key: string; start: number; steps: Step[] }
  | { k: 'artifact'; key: string; a: SealedArtifact; round: number; draft?: number }
  | { k: 'earlier'; key: string }
  | { k: 'gap'; key: string; after: number; upTo: number };

const text = (content: string | readonly { type: string; text?: string }[], marks = true) =>
  typeof content === 'string' ? content : content.map((c) => (c.type === 'text' ? c.text : marks ? `[${c.type}]` : '')).join('');

const LIMIT = 2000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

// The first string or string-list argument is usually the query, URL or command.
function hint(args: Record<string, unknown>) {
  const v = Object.values(args).find((a) => typeof a === 'string' || (Array.isArray(a) && a.every((x) => typeof x === 'string')));
  return v === undefined ? '' : clip([v].flat().join(', '), 80);
}

const meta = 'text-[13px] text-muted';
const chars = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)} k chars` : `${n} chars`);
const quiet = 'cursor-pointer text-[13px] text-muted hover:text-ink';
const sum = 'group flex min-h-11 cursor-pointer list-none items-center gap-1.5 lg:min-h-7 [&::-webkit-details-marker]:hidden';

// Output that opens like a markdown document (heading, list) renders as one; anything else stays monospace.
const MD_START = /^\s*(#{1,6} |[-*] |\d+\. )/;

function Chevron() {
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="chev flex-none transition-transform"><path d="M9 6l6 6-6 6" /></svg>;
}

function Body({ body, markdown }: { body: string; markdown?: boolean }) {
  const [all, setAll] = useState(false);
  const [raw, setRaw] = useState(false);
  const long = body.length > LIMIT;
  const rendered = markdown && !raw;
  return (
    <>
      {markdown && <button type="button" onClick={() => setRaw(!raw)} className={`min-h-11 lg:min-h-0 ${quiet}`}>{raw ? 'Rendered' : 'Raw'}</button>}
      {rendered ? <div className="text-[13.5px]"><Markdown text={body} /></div> : (
        <pre className="m-0 max-w-full overflow-x-auto rounded-lg bg-soft p-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink-2">{all || !long ? body : clip(body, LIMIT)}</pre>
      )}
      {long && !all && !rendered && <button type="button" onClick={() => setAll(true)} className={`min-h-11 text-left lg:min-h-0 ${quiet}`}>{`Show all (${body.length} characters)`}</button>}
    </>
  );
}

function CallRow({ call, result, autoApproved }: { call: Call; result?: ToolResultMessage; autoApproved?: AutoApproved }) {
  const out = result && text(result.content);
  const note = !result ? 'running' : result.isError ? 'error' : chars(out!.length);
  const reason = autoApproved?.reason?.trim();
  return (
    <details className="text-[13px]">
      <summary className={sum}>
        <Chevron />
        <span className="font-mono text-[12px] text-ink">{call.name}</span>
        <span className="min-w-0 flex-1 truncate text-ink-2">{hint(call.arguments)}</span>
        {autoApproved && <Badge tone="accent" className="whitespace-nowrap" title={reason || 'Auto-approved'}>Auto-approved</Badge>}
        <span className={`whitespace-nowrap ${result?.isError ? 'text-danger' : meta}`}>{note}</span>
      </summary>
      <div className="mb-2 ml-[18px] flex flex-col gap-2">
        {reason && (
          <p className="m-0 rounded-lg border border-line bg-soft px-2.5 py-1.5 text-[12px] leading-relaxed text-ink-2">
            <span className="font-medium text-accent-ink">Rationale:</span> {reason}
          </p>
        )}
        {call.argumentsError === undefined ? <Args value={call.arguments} /> : <Body body={call.argumentsError} />}
        {out !== undefined && <Body body={out} markdown={!result!.isError && MD_START.test(out)} />}
        <ToolCallExtra name={call.name} details={result?.details} />
      </div>
    </details>
  );
}

const countBy = (names: string[]) => [...Map.groupBy(names, (n) => n)].map(([n, v]) => (v.length > 1 ? `${n} ×${v.length}` : n)).join(', ');

function duration(start: number, steps: Step[]) {
  const ends = steps.flatMap((s) => (s.t === 'call' && s.result ? [s.result.timestamp] : s.t === 'orphan' ? [s.result.timestamp] : []));
  const ms = ends.length ? Math.max(...ends) - start : 0;
  return ms >= 1000 ? ` ${formatDuration(ms / 1000)}` : '';
}

// Everything between two prose blocks, as one line that opens into a timeline.
const SHOWN = 5;

function Activity({ start, steps }: { start: number; steps: Step[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? steps : steps.slice(0, SHOWN);
  const names = steps.flatMap((s) => (s.t === 'call' ? [s.call.name] : s.t === 'orphan' ? [s.result.toolName] : []));
  const autoCount = steps.filter((s) => s.t !== 'think' && s.autoApproved).length;
  const toolList = countBy(names);
  const label = names.length ? `Worked${duration(start, steps)} (${names.length} ${names.length === 1 ? 'tool' : 'tools'})` : 'Thought';
  return (
    <details>
      <summary className={`${sum} ${meta} hover:text-ink`}>
        <Chevron />
        <span className="min-w-0 truncate" title={toolList || undefined}>{label}</span>
        {autoCount > 0 && <Badge tone="accent" className="whitespace-nowrap">{`${autoCount} auto-approved`}</Badge>}
      </summary>
      <div className="mt-1.5 ml-1.5 flex flex-col gap-1 border-l-2 border-line pl-4">
        {shown.map((s, i) => {
          if (s.t === 'think') return <p key={i} className="m-0 text-[13px] whitespace-pre-wrap text-muted italic">{s.text}</p>;
          if (s.t === 'call') return <CallRow key={s.call.id} call={s.call} result={s.result} autoApproved={s.autoApproved} />;
          return <CallRow key={i} call={{ type: 'toolCall', id: s.result.toolCallId, name: s.result.toolName, arguments: {} }} result={s.result} autoApproved={s.autoApproved} />;
        })}
        {steps.length > shown.length && <button type="button" onClick={() => setAll(true)} className={`min-h-11 self-start text-left lg:min-h-0 ${quiet}`}>{`+ ${steps.length - shown.length} more`}</button>}
      </div>
    </details>
  );
}

// pi-durable writes a compaction as a user-role entry; it is context for the model, not something the user said.
function Compacted({ m }: { m: Message }) {
  const at = new Date(m.timestamp);
  return (
    <details className={meta}>
      <summary className={sum}>
        <Chevron />
        <span>Earlier conversation summarized</span>
        <time dateTime={at.toISOString()} className="ml-auto">{at.toLocaleString()}</time>
      </summary>
      <div className="ml-[18px] text-ink-2"><Markdown text={m.role === 'user' ? text(m.content) : ''} /></div>
    </details>
  );
}

// Async background subagent results are written as user-role entries for the model, not messages from the person.
const SUBAGENT_PREFIX = /^\[Subagent [^\]]+\]\n?/;
function SubagentResult({ m, ok }: { m: Message; ok: boolean }) {
  const at = new Date(m.timestamp);
  const body = (m.role === 'user' ? text(m.content) : '').replace(SUBAGENT_PREFIX, '');
  return (
    <details className={meta}>
      <summary className={sum}>
        <Chevron />
        <span className={ok ? undefined : 'text-danger'}>{ok ? 'Subagent finished' : 'Subagent failed'}</span>
        <time dateTime={at.toISOString()} className="ml-auto">{at.toLocaleString()}</time>
      </summary>
      <div className="ml-[18px] text-ink-2"><Markdown text={body} /></div>
    </details>
  );
}

// The duck paddles while a run is active or waits on the user; reduced-motion stops it.
export function Working({ label }: { label: string }) {
  return (
    <p aria-label={label} className="ducklings m-0 flex items-center gap-2 text-[13px] text-muted">
      <Duck width="26" height="18" />
      {label}
    </p>
  );
}

type Meta = readonly Record<string, unknown>[];
export type Load = (req: { type: 'earlier' } | { type: 'gap'; after: number; upTo: number }) => unknown;

function UserRow({ m, meta }: { m: Message; meta: Meta }) {
  const body = m.role === 'user' ? text(m.content, false).replace(/\s*\[Attached images [^\]]*\]$/, '') : '';
  const images = m.role === 'user' && typeof m.content !== 'string' ? m.content.filter((c): c is Img & { type: 'image' } => c.type === 'image') : [];
  const card = EXTENSIONS.map((e) => e.opening?.(body, meta)).find(Boolean);
  if (card) return card;
  return (
    <article aria-label="You" className="max-w-[88%] self-end rounded-[20px] rounded-br-[6px] bg-ink px-3.5 py-2.5 text-[14.5px] leading-relaxed text-on-ink lg:max-w-[80%] lg:px-4 md-on-ink">
      {images.length > 0 && <Thumbs images={images} />}
      {body && <Markdown text={body} />}
    </article>
  );
}

type RowProps = { item: Item; meta: Meta; load: Load; running: boolean; viewing: boolean; onOpen: (a: SealedArtifact) => void; markOf?: MarkOf };

function RowView({ item, meta, load, running, viewing, onOpen, markOf }: RowProps): ReactNode {
  switch (item.k) {
    case 'user': return <UserRow m={item.m} meta={meta} />;
    case 'artifact': return <LedgerItem a={item.a} round={item.round} draft={item.draft} running={running} viewing={viewing} onOpen={onOpen} markOf={markOf} />;
    case 'compact': return <Compacted m={item.m} />;
    case 'subagent': return <SubagentResult m={item.m} ok={item.ok} />;
    case 'prose': return <article aria-label="Assistant" className="min-w-0 text-[14.5px] leading-relaxed text-ink"><Markdown text={item.text} /></article>;
    case 'error': return <p className="m-0 text-[13px] text-danger">{`Error: ${item.text}`}</p>;
    case 'work': return <Activity start={item.start} steps={item.steps} />;
    case 'earlier': return <button type="button" onClick={() => load({ type: 'earlier' })} className={`min-h-11 self-start lg:min-h-0 ${quiet}`}>Load earlier messages</button>;
    case 'gap': return <button type="button" onClick={() => load({ type: 'gap', after: item.after, upTo: item.upTo })} className={`min-h-11 self-start lg:min-h-0 ${quiet}`}>Load missing messages</button>;
  }
}

// Every commit resends the transcript as fresh objects, so a row compares its item by value: only the streaming row and changed ones render.
const Row = memo(RowView, (p, n) => same(p.meta, n.meta) && p.load === n.load && p.running === n.running && p.viewing === n.viewing && p.onOpen === n.onOpen && p.markOf === n.markOf && same(p.item, n.item));

function blocks(m: AssistantMessage, key: string, results: Map<string, ToolResultMessage>, autoByCall: Map<string, AutoApproved>): (Item | Step)[] {
  const out: (Item | Step)[] = m.content.flatMap((b, i): (Item | Step)[] => {
    if (b.type === 'thinking') return b.thinking.trim() ? [{ t: 'think', text: b.thinking }] : [];
    if (b.type === 'text') return b.text.trim() ? [{ k: 'prose', key: `${key}:${i}`, text: b.text }] : [];
    if (b.type !== 'toolCall') return [];
    const autoApproved = autoByCall.get(b.id);
    return [{ t: 'call', call: b, result: results.get(b.id), ...(autoApproved && { autoApproved }) }];
  });
  return m.errorMessage ? [{ k: 'error', key: `${key}:err`, text: m.errorMessage }, ...out] : out;
}

// Consecutive steps fold into one work item; prose, user lines, subagent results and compactions end it.
type Msg = { key: string; m: Message; userKind: 'user' | 'compact' | 'subagent'; subagentOk: boolean };

// Each sealed version goes in before the first message that came after it, ending any run of work it interrupts.
const NONE: Meta = [];
const NO_ARTIFACTS: SealedArtifact[] = [];
const NO_AUTO_APPROVED: AutoApproved[] = [];
const ignore = () => undefined;

function autoApprovedByCall(items: View['items'], autoApproved: readonly AutoApproved[]): Map<string, AutoApproved> {
  const byCall = new Map<string, AutoApproved>();
  if (!autoApproved.length) return byCall;
  const byTask = new Map(autoApproved.map((a) => [a.id, a] as const));
  for (const a of autoApproved) if (a.callId) byCall.set(a.callId, a);
  // Sessions recorded before `callId` was stored on Approvals still match via the tool-result entry's `byTaskId`.
  for (const it of items) {
    if (it.kind !== 'entry' || it.entry.byTaskId === undefined) continue;
    const hit = byTask.get(String(it.entry.byTaskId));
    if (hit) for (const m of it.entry.model ?? []) if (m.role === 'toolResult') byCall.set(m.toolCallId, hit);
  }
  return byCall;
}

function userKindOf(entry: { kind?: string; data?: unknown }): { userKind: Msg['userKind']; subagentOk: boolean } {
  if (entry.kind === 'pi.compaction') return { userKind: 'compact', subagentOk: true };
  if (entry.kind === 'subagent.result') return { userKind: 'subagent', subagentOk: (entry.data as { ok?: unknown } | undefined)?.ok !== false };
  return { userKind: 'user', subagentOk: true };
}

function build(view: Pick<View, 'items' | 'partial'>, artifacts: SealedArtifact[], autoApproved: readonly AutoApproved[]): Item[] {
  const autoByCall = autoApprovedByCall(view.items, autoApproved);
  const seq = view.items.flatMap((it, i): (Msg | Item)[] => {
    if (it.kind === 'earlier') return [{ k: 'earlier', key: 'earlier' }];
    if (it.kind === 'gap') return [{ k: 'gap', key: `gap:${i}`, after: it.after, upTo: it.upTo }];
    const meta = userKindOf(it.entry);
    return (it.entry.model ?? []).map((m, j) => ({ key: `${it.entry.id}:${j}`, m, ...meta }));
  });
  if (view.partial) seq.push({ key: 'partial', m: view.partial, userKind: 'user', subagentOk: true });
  const messages = seq.filter((x): x is Msg => 'userKind' in x);
  const results = new Map(messages.flatMap(({ m }) => (m.role === 'toolResult' ? [[m.toolCallId, m] as const] : [])));
  const called = new Set(messages.flatMap(({ m }) => (m.role === 'assistant' ? m.content.flatMap((b) => (b.type === 'toolCall' ? [b.id] : [])) : [])));
  const items: Item[] = [];
  // A work fold is keyed by its first message's timestamp, which a streamed message keeps on commit, so an open fold stays open.
  const add = (start: number, x: Item | Step) => {
    if ('k' in x) return void items.push(x);
    const last = items.at(-1);
    if (last?.k === 'work') last.steps.push(x);
    else items.push({ k: 'work', key: `work:${start}`, start, steps: [x] });
  };
  const waiting = ledger(artifacts);
  const seal = (until: number) => {
    while (waiting.length && waiting[0]!.a.sealedAt < until) {
      const { a, round, draft } = waiting.shift()!;
      items.push({ k: 'artifact', key: `artifact:${a.kind}:${a.version}`, a, round, draft });
    }
  };
  for (const x of seq) {
    if (!('userKind' in x)) {
      items.push(x);
      continue;
    }
    const { key, m, userKind, subagentOk } = x;
    seal(m.timestamp);
    if (m.role === 'user') items.push(userKind === 'subagent' ? { k: 'subagent', key, m, ok: subagentOk } : { k: userKind, key, m });
    else if (m.role === 'assistant') blocks(m, key, results, autoByCall).forEach((x) => add(m.timestamp, x));
    else if (m.role === 'toolResult' && !called.has(m.toolCallId)) {
      const hit = autoByCall.get(m.toolCallId);
      add(m.timestamp, { t: 'orphan', result: m, ...(hit && { autoApproved: hit }) });
    }
  }
  seal(Infinity);
  return items;
}

// Splits committed history from streaming partial so historical Item refs stay identical during streaming and Row's memo short-circuits in O(1).
function appendPartial(committed: Item[], partial: AssistantMessage, autoByCall: Map<string, AutoApproved>): Item[] {
  const extra = blocks(partial, 'partial', new Map(), autoByCall);
  if (!extra.length) return committed;
  const out = committed.slice();
  for (const x of extra) {
    if ('k' in x) { out.push(x); continue; }
    const last = out.at(-1);
    if (last?.k === 'work') out[out.length - 1] = { ...last, steps: [...last.steps, x] };
    else out.push({ k: 'work', key: `work:${partial.timestamp}`, start: partial.timestamp, steps: [x] });
  }
  return out;
}

export function Transcript({ view, meta = NONE, load, artifacts = NO_ARTIFACTS, autoApproved = NO_AUTO_APPROVED, running = false, viewingId, onOpen = ignore, markOf }: { view: View; meta?: Meta; load: Load; artifacts?: SealedArtifact[]; autoApproved?: readonly AutoApproved[]; running?: boolean; viewingId?: string; onOpen?: (a: SealedArtifact) => void; markOf?: MarkOf }) {
  const { items: viewItems, partial } = view;
  const committed = useMemo(() => build({ items: viewItems, partial: undefined }, artifacts, autoApproved), [viewItems, artifacts, autoApproved]);
  const autoByCall = useMemo(() => autoApprovedByCall(viewItems, autoApproved), [viewItems, autoApproved]);
  const items = useMemo(
    () => (partial ? (artifacts.length && partial.timestamp < artifacts.at(-1)!.sealedAt ? build({ items: viewItems, partial }, artifacts, autoApproved) : appendPartial(committed, partial, autoByCall)) : committed),
    [committed, viewItems, partial, artifacts, autoApproved, autoByCall],
  );
  // Busy while a message streams, so a screen reader announces it once complete rather than each partial line.
  return (
    <div role="log" aria-label="Transcript" aria-busy={view.partial !== undefined} className="flex min-w-0 flex-col gap-5">
      {items.map((item) => <Row key={item.key} item={item} meta={meta} load={load} running={item.k === 'artifact' && running} viewing={item.k === 'artifact' && viewingId === ledgerId(item.a)} onOpen={onOpen} markOf={markOf} />)}
    </div>
  );
}
