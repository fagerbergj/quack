// A session's lifecycle event stream for the distributor's catalog, derived from its log and kept in it: the log is the outbox.
import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type Conversation, type Harness, type JsonObject, type UsageState } from '@earendil-works/pi-durable';
import { Alerts, approvalOpenedData, Approvals, artifactDeliveredData, artifactSealedData, Artifacts, eventBytes, EVENT_MAX_BYTES, Questions, SessionTitle, type Alert, type Approval, type Principal, type Question, type SealedArtifact } from '@quack/sdk';

/** One channel event as the lifecycle channel carries it. */
export type WireEvent = { seq: number; id: string; at: string; type: string; data: JsonObject };
type Logical = Omit<WireEvent, 'seq'>;

/** One run as the session recorded it when it started and ended. */
export type RunRecord = {
  n: number; startedAt: number; endedAt: number | null; failedSteps: Array<{ step: string; error: string }>; lastMessage: string | null; cancelled: string[];
  /** Each ended tool round, by the assistant entry that called its tools; absent in runs recorded before turn.ended. */
  turns?: Array<{ entry: string; at: number }>;
  /** When a process came up with this run still open; the distributor recorded the previous one stopped. */
  resumes?: number[];
};
export type Spend = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; at: number };

// Every revision of every event, append-only, so a replay from any watermark is contiguous; `signatures` finds what changed.
type StreamDoc = { events: WireEvent[]; signatures: Record<string, string>; acked: number; runs: RunRecord[]; direct?: Spend; /** When the process came up without a run. */ boots?: number[] };

export const LifecycleStream = defineDoc<StreamDoc>({
  kind: 'quack.lifecycle-stream', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ events: [], signatures: {}, acked: 0, runs: [] }), checkpointWhen: () => false,
});

type SetTitle = ReturnType<typeof SessionTitle.definition.initial>;

/** What the session knows about itself beyond its documents; read the same way by the session and by the distributor's backfill. */
export type SessionFacts = {
  agent: string;
  version: number | null;
  createdAt: number;
  title?: string;
  /** Where `title` came from: `'input'` yields to sealed artifact titles, while `'recorded'` (or omitted) beats them. */
  titleSource?: 'recorded' | 'input';
  /** A home: standing session, which no title names. */
  standing?: boolean;
};

/** A default session title derived from a sealed artifact. */
export type DerivedArtifactTitle = { kind: string; version: number; sealedAt: number; title: string };

/** Per-million price of a `provider/modelId` key as the deployment configures it; omitted parts are free. */
export type PriceOf = (modelKey: string) => { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;

export const CURRENCY = 'USD';
const iso = (ms: number) => new Date(ms).toISOString();
const ev = (id: string, type: string, at: number, data: Record<string, unknown>): Logical => ({ id, type, at: iso(at), data: JSON.parse(JSON.stringify(data)) as JsonObject });

const principal = (by: Principal | string): JsonObject => {
  if (typeof by !== 'string') return by.kind === 'person' ? { kind: 'person', id: by.name } : { kind: by.kind };
  return by === 'tailnet' ? { kind: 'tailnet' } : { kind: 'person', id: by };
};

function runEvents(runs: RunRecord[]): Logical[] {
  return runs.flatMap((r) => [
    ev(`run:${r.n}:started`, 'run.started', r.startedAt, { run: r.n }),
    ...(r.turns ?? []).map((t, i) => ev(`run:${r.n}:turn:${i + 1}:ended`, 'turn.ended', t.at, { run: r.n, index: i + 1 })),
    ...(r.resumes ?? []).map((at, i) => ev(`state:run:${r.n}:resume:${i + 1}`, 'state.changed', at, { state: 'running' })),
    ...(r.endedAt === null ? [] : [
      // shortcut: an aborted run reads as failed or succeeded; report aborted once the harness exposes how a run ended.
      ev(`run:${r.n}:ended`, 'run.ended', r.endedAt, { run: r.n, outcome: r.failedSteps.length ? 'failed' : 'succeeded', failedSteps: r.failedSteps, ...(r.lastMessage && { lastMessage: r.lastMessage }) }),
      ev(`state:run:${r.n}:idle`, 'state.changed', r.endedAt, { state: 'idle' }),
    ]),
  ]);
}

// A withdrawn approval is cancelled under the same event id a run's end uses, dated when it was withdrawn and in the run open then.
// An approve the gates check holds the ask (`held`) until they end; it waits on no one meanwhile.
function approvalEvents(id: string, a: Approval, cancelledBy: Map<string, number>, runs: RunRecord[]): Logical[] {
  const checked = a.approving ?? a.checks;
  const opened = [ev(`ask:open:${id}`, 'ask.opened', a.requestedAt, approvalOpenedData(id, a.tool, a.args, a.requestedAt)), ...(checked ? [ev(`ask:hold:${id}`, 'ask.held', checked.at, { id, held: !!a.approving })] : [])];
  const v = a.verdict;
  if (v) {
    const decided = ev(`ask:resolve:${id}`, 'ask.resolved', v.at, { id, choice: v.decision, ...(v.reason !== null && { reason: v.reason }), by: principal(v.by) });
    if (!a.subject) return [...opened, decided];
    const type = v.decision === 'approve' ? 'artifact.approved' : 'artifact.changes_requested';
    const evId = v.decision === 'approve' ? `artifact:approved:${id}` : `artifact:changes:${id}`;
    return [...opened, decided, ev(evId, type, v.at, { kind: a.subject.kind, version: a.subject.version, approvalId: id, ...(v.reason !== null && { note: v.reason }), by: principal(v.by) })];
  }
  const w = a.withdrawn;
  const run = cancelledBy.get(id) ?? (w ? (runs.findLast((r) => r.startedAt <= w.at)?.n ?? 1) : undefined);
  return run === undefined ? opened : [...opened, ev(`ask:cancel:${id}`, 'ask.cancelled', cancelledBy.has(id) ? a.requestedAt : w!.at, { id, run })];
}

function questionEvents(id: string, q: Question, lastRun: number): Logical[] {
  const prompt = {
    question: q.question, options: q.options, freeText: q.freeText ?? false, evidence: q.evidence, header: q.header ?? null, title: q.title ?? null, detail: q.detail ?? null,
    suggested: q.suggested ?? null, ...(q.optionDescriptions && { optionDescriptions: q.optionDescriptions }),
  };
  const opened = ev(`ask:open:${id}`, 'ask.opened', q.askedAt, { id, type: 'question', createdAt: iso(q.askedAt), prompt });
  const a = q.answer;
  if (a) return [opened, ev(`ask:resolve:${id}`, 'ask.resolved', a.at, { id, choice: a.choice, ...(a.text && { text: a.text }), ...(a.note && { reason: a.note }), by: principal(a.by) })];
  return q.closed ? [opened, ev(`ask:cancel:${id}`, 'ask.cancelled', q.askedAt, { id, run: Math.max(1, lastRun) })] : [opened];
}

const ARTIFACT_TITLE_MAX = 120;
const SUMMARY_TITLE_MAX = 90;
const HTML_START_RE = /^\s*(?:<!doctype\s+html|<html\b|<head\b|<title\b)/i;
const HTML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&apos;': "'", '&nbsp;': ' ',
};
const GENERIC_HTML_TITLES = new Set(['document', 'mockup', 'ui mockup', 'untitled', 'page', 'index']);
const GENERIC_HEADINGS = new Set(['summary', 'report', 'assumptions', 'findings', 'overview', 'takeaway', 'verdict', 'research report']);
const OPEN_FENCE_RE = /^\s*(`{3,}|~{3,})/;
const CLOSE_FENCE_RE = /^\s*(`{3,}|~{3,})\s*$/;
const ABBREV_RE = /(?:\b(?:[A-Za-z]\.){2,}|\b[A-Z]\.|\b(?:etc|vs|cf|approx|e\.g|i\.e|Dr|Mr|Mrs|Ms|Jr|Sr|Inc|Ltd|St|Fig|No)\.)$/i;

const cleanTitle = (raw: string, max = ARTIFACT_TITLE_MAX): string | undefined => {
  const folded = raw.replace(/\s+/g, ' ').trim();
  return folded ? folded.slice(0, max) : undefined;
};

const stripMd = (raw: string): string => raw
  .replace(/\[(?:s\d+|repo:[^\]]+)\]/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[*_`#>]/g, '')
  .replace(/\s+/g, ' ')
  .replace(/\s+([.,!?;:])/g, '$1')
  .trim();

function htmlTitle(kind: string, content: string): string | undefined {
  if (!HTML_START_RE.test(content) && !kind.endsWith('.html') && !kind.includes('mockup')) return undefined;
  const raw = HTML_TITLE_RE.exec(content)?.[1];
  if (!raw) return undefined;
  const decoded = raw.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#x27);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m);
  const title = cleanTitle(decoded);
  return title && !GENERIC_HTML_TITLES.has(title.toLowerCase()) ? title : undefined;
}

function jsonTitle(content: string): string | undefined {
  if (!content.trimStart().startsWith('{')) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  for (const field of ['title', 'name'] as const) {
    const val = typeof rec[field] === 'string' ? cleanTitle(rec[field]) : undefined;
    if (val) return val;
  }
  return typeof rec.game === 'string' && rec.game.trim() ? cleanTitle(`Playtest: ${rec.game.trim()}`) : undefined;
}

function unfencedLines(content: string): string[] {
  const out: string[] = [];
  let fence = '';
  for (const line of content.replace(/\r\n/g, '\n').split('\n')) {
    if (fence) {
      const close = CLOSE_FENCE_RE.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = '';
      continue;
    }
    const open = OPEN_FENCE_RE.exec(line)?.[1];
    if (open) { fence = open; continue; }
    out.push(line);
  }
  return out;
}

function markdownH1(content: string): string | undefined {
  for (const line of unfencedLines(content)) {
    const match = /^#\s+(.+)$/.exec(line);
    if (!match) continue;
    const heading = cleanTitle(stripMd(match[1]!));
    if (heading && !GENERIC_HEADINGS.has(heading.toLowerCase().replace(/[:.!?]+$/, ''))) return heading;
  }
  return undefined;
}

function summarySectionLine(content: string): string | undefined {
  let inSummary = false;
  for (const line of unfencedLines(content)) {
    if (/^##\s+summary\s*$/i.test(line)) { inSummary = true; continue; }
    if (inSummary && /^#{1,6}\s+/.test(line)) break;
    if (!inSummary) continue;
    const cleaned = stripMd(line.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''));
    if (cleaned) return cleaned;
  }
  return undefined;
}

function crispSentence(text: string, max = SUMMARY_TITLE_MAX): string | undefined {
  const folded = text.replace(/\s+/g, ' ').trim();
  if (!folded) return undefined;
  const parts = folded.split(/(?<=[.!?]["')\]]*)\s+(?=["'(]?[A-Z0-9])/);
  let sent = parts[0] ?? '';
  for (let i = 1; i < parts.length && ABBREV_RE.test(sent); i++) sent += ` ${parts[i]}`;
  if (sent.length <= max) return sent;
  const slice = sent.slice(0, max - 1);
  const space = slice.lastIndexOf(' ');
  const trimmed = (space > max / 2 ? slice.slice(0, space) : slice).replace(/[\s,.;:(-]+$/, '');
  return trimmed ? `${trimmed}…` : `${slice}…`;
}

function researchSummaryTitle(v: SealedArtifact): string | undefined {
  const body = summarySectionLine(v.content);
  const stored = v.summary ? cleanTitle(v.summary, SUMMARY_TITLE_MAX) : undefined;
  if (stored && !stored.endsWith('…') && (!body || !body.startsWith(stored))) return crispSentence(stored);
  if (body) return crispSentence(body);
  return stored ? crispSentence(stored) : undefined;
}

function titleFromArtifact(kind: string, v: SealedArtifact): string | undefined {
  return htmlTitle(kind, v.content)
    ?? jsonTitle(v.content)
    ?? markdownH1(v.content)
    ?? (kind === 'research.report' ? researchSummaryTitle(v) : undefined);
}

type ArtifactsLike = Readonly<{ kinds: Record<string, { versions: SealedArtifact[] }> }> | null | undefined;
type LatestArtifact = { kind: string; v: SealedArtifact };

function latestArtifacts(artifacts: ArtifactsLike): LatestArtifact[] {
  return Object.entries(artifacts?.kinds ?? {})
    .flatMap(([kind, { versions }]) => {
      const v = versions.at(-1);
      return v ? [{ kind, v }] : [];
    })
    .sort((a, b) => (b.v.sealedAt - a.v.sealedAt) || a.kind.localeCompare(b.kind));
}

function derivedFromLatest(latest: LatestArtifact[]): DerivedArtifactTitle | undefined {
  for (const { kind, v } of latest) {
    const title = titleFromArtifact(kind, v);
    if (title) return { kind, version: v.version, sealedAt: v.sealedAt, title };
  }
  return undefined;
}

/** Derives a deterministic default session title from the most recently sealed artifact that yields one. */
export function artifactTitle(artifacts: ArtifactsLike): DerivedArtifactTitle | undefined {
  return derivedFromLatest(latestArtifacts(artifacts));
}

// Precedence: extension setDefaultSessionTitle > recorded caller title > sealed artifact title > cleaned first input.
function titleEvents(facts: SessionFacts, set: Readonly<SetTitle> | null | undefined, artifacts: ArtifactsLike): Logical[] {
  if (facts.standing) return [];
  if (set?.title) return [ev(`title:${set.changes}`, 'title.set', set.at, { title: set.title })];
  if (facts.title && facts.titleSource !== 'input') {
    return [ev('title', 'title.set', facts.createdAt, { title: facts.title.slice(0, ARTIFACT_TITLE_MAX) })];
  }
  const latest = latestArtifacts(artifacts);
  const derived = derivedFromLatest(latest);
  if (derived) return [ev(`title:artifact:${derived.kind}:${derived.version}`, 'title.set', derived.sealedAt, { title: derived.title })];
  if (!facts.title) return [];
  const newest = latest[0];
  const id = newest ? `title:fallback:${newest.kind}:${newest.v.version}:${newest.v.sealedAt}` : 'title';
  return [ev(id, 'title.set', newest?.v.sealedAt ?? facts.createdAt, { title: facts.title.slice(0, ARTIFACT_TITLE_MAX) })];
}

// shortcut: a link stands in for a delivery, dated at the seal, until the SDK's deliver records where and when.
const artifactEvents = (kind: string, v: SealedArtifact): Logical[] => [
  ev(`artifact:${kind}:${v.version}`, 'artifact.sealed', v.sealedAt, artifactSealedData(kind, v)),
  ...(v.links ?? []).map((l) => ev(`artifact:${kind}:${v.version}:delivered:${l.url}`, 'artifact.delivered', v.sealedAt, artifactDeliveredData(kind, v, l))),
];

const MARKER = ' … [truncated]';
const cut = (text: string, chars: number) => (text.length <= chars ? text : `${text.slice(0, Math.max(0, chars))}${MARKER}`);
const sizeOf = (e: Logical) => eventBytes(e.id, e.type, e.data);

// The free text an over-cap event may lose, longest first, cut until the event fits; the gate and the seal refuse the rest.
function fitted(e: Logical): Logical | undefined {
  const d = e.data as Record<string, unknown>;
  const texts: Array<[get: () => string, set: (t: string) => void]> = [];
  if (e.type === 'run.ended') {
    if (typeof d.lastMessage === 'string') texts.push([() => d.lastMessage as string, (t) => (d.lastMessage = t)]);
    for (const step of d.failedSteps as Array<{ error: string }>) texts.push([() => step.error, (t) => (step.error = t)]);
  }
  const prompt = d.prompt as Record<string, unknown> | undefined;
  for (const k of ['evidence', 'detail'] as const) if (typeof prompt?.[k] === 'string') texts.push([() => prompt[k] as string, (t) => (prompt[k] = t)]);
  for (let over = sizeOf(e) - EVENT_MAX_BYTES; over > 0 && texts.some(([get]) => !get().endsWith(MARKER) && get().length > 0); over = sizeOf(e) - EVENT_MAX_BYTES) {
    const [get, set] = texts.filter(([g]) => !g().endsWith(MARKER)).sort(([a], [b]) => b().length - a().length)[0]!;
    set(cut(get(), get().length - over - Buffer.byteLength(MARKER)));
  }
  return sizeOf(e) <= EVENT_MAX_BYTES ? e : undefined;
}

// Cost is tokens at today's price, so a price set or changed later reaches old calls; tool and direct spend stay as stored.
export function spendOf(usage: Readonly<UsageState>, direct: Spend | undefined, priceOf: PriceOf): Spend {
  const t: Spend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, at: 0, ...direct };
  const add = (u: Readonly<UsageState['tools'][string]>, p?: ReturnType<PriceOf>) => {
    t.input += u.input; t.output += u.output; t.cacheRead += u.cacheRead; t.cacheWrite += u.cacheWrite;
    t.cost += p ? (u.input * (p.input ?? 0) + u.output * (p.output ?? 0) + u.cacheRead * (p.cacheRead ?? 0) + u.cacheWrite * (p.cacheWrite ?? 0)) / 1e6 : u.cost?.total ?? 0;
  };
  for (const [key, u] of Object.entries(usage.models)) add(u, priceOf(key));
  for (const u of Object.values(usage.tools)) add(u);
  return t;
}

// The micros never shrink: a price cut must not read as spend going backwards, which the catalog refuses.
const spendEvent = (s: Spend, createdAt: number, floor: bigint): Logical => {
  const micros = BigInt(Math.round(s.cost * 1e6));
  return ev('spend', 'spend.recorded', s.at || createdAt, {
    cost: { currencyCode: CURRENCY, amountMicros: String(micros > floor ? micros : floor) },
    tokens: { input: s.input, output: s.output, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite },
  });
};

const alertEvent = (a: Alert): Logical =>
  ev(`alert:${a.id}`, a.type, a.at, { title: a.title, body: a.body, ...(a.dedupeKey && { dedupeKey: a.dedupeKey }), ...(a.url && { url: a.url }) });

/** The session's events at their latest revision, in a fixed order: a pure function of its documents and facts. */
export function currentEvents(rootId: string, facts: SessionFacts, docs: {
  approvals?: Readonly<{ items: Record<string, Approval> }> | null; questions?: Readonly<{ items: Record<string, Question> }> | null;
  artifacts?: Readonly<{ kinds: Record<string, { versions: SealedArtifact[] }> }> | null; alerts?: Readonly<{ items: Alert[] }> | null;
  runs: RunRecord[]; boots?: number[]; spend: Spend; spentMicros: bigint;
  title?: Readonly<SetTitle> | null;
}): Logical[] {
  const cancelledBy = new Map(docs.runs.flatMap((r) => r.cancelled.map((id) => [id, r.n] as const)));
  const lastRun = docs.runs.at(-1)?.n ?? 1;
  return [
    ev(`session:${rootId}`, 'session.created', facts.createdAt, { agent: facts.agent, version: facts.version, createdAt: iso(facts.createdAt) }),
    ...titleEvents(facts, docs.title, docs.artifacts),
    ...runEvents(docs.runs),
    // A process that comes up without a run is idle, whatever the catalog last held.
    ...(docs.boots ?? []).map((at, i) => ev(`state:boot:${i + 1}`, 'state.changed', at, { state: 'idle' })),
    ...Object.entries(docs.approvals?.items ?? {}).flatMap(([id, a]) => approvalEvents(id, a, cancelledBy, docs.runs)),
    ...Object.entries(docs.questions?.items ?? {}).flatMap(([id, q]) => questionEvents(id, q, lastRun)),
    ...Object.entries(docs.artifacts?.kinds ?? {}).flatMap(([kind, { versions }]) => versions.flatMap((v) => artifactEvents(kind, v))),
    ...(docs.alerts?.items ?? []).map(alertEvent),
    ...((docs.spend.input + docs.spend.output + docs.spend.cacheRead + docs.spend.cacheWrite > 0 || docs.spend.cost > 0) ? [spendEvent(docs.spend, facts.createdAt, docs.spentMicros)] : []),
  ];
}

const signature = (e: Logical) => JSON.stringify([e.type, e.at, e.data]);

/** The revisions to append: every event that is new or changed since the stream last recorded it, numbered on from its end. */
export function revisions(stream: Readonly<StreamDoc>, current: Logical[], log = (m: string) => console.error(m)): WireEvent[] {
  let seq = stream.events.length;
  return current.flatMap((raw) => {
    const e = fitted(raw);
    if (!e) { log(`lifecycle: event ${raw.id} is over the ${EVENT_MAX_BYTES}-byte cap and was not recorded`); return []; }
    return stream.signatures[e.id] === signature(e) ? [] : [{ seq: ++seq, ...e }];
  });
}

/** Records the revisions in the stream document; the caller commits it. */
export function append(doc: StreamDoc, fresh: WireEvent[]): void {
  for (const e of fresh) {
    doc.events.push(e);
    doc.signatures[e.id] = signature(e);
  }
}

/** Opens the next run unless one is open; the sender on a run start, and a turn that ends before the sender saw its run. */
export function openRun(doc: StreamDoc, at: number): RunRecord {
  const open = doc.runs.at(-1)?.endedAt === null ? doc.runs.at(-1)! : undefined;
  if (open) return open;
  const run: RunRecord = { n: doc.runs.length + 1, startedAt: at, endedAt: null, failedSteps: [], lastMessage: null, cancelled: [] };
  doc.runs.push(run);
  return run;
}

/** Records a tool round's end in the open run, once per assistant entry, so a hook re-run on recovery adds nothing. */
export function recordTurn(doc: StreamDoc, entry: string, at: number): void {
  if (doc.runs.some((r) => r.turns?.some((t) => t.entry === entry))) return;
  const run = openRun(doc, at);
  run.turns = [...(run.turns ?? []), { entry, at }];
}

/** The highest spend the stream has already reported, so a later revision never reports less. */
export function reportedMicros(stream: Readonly<StreamDoc>): bigint {
  const last = [...stream.events].reverse().find((e) => e.type === 'spend.recorded');
  return last ? BigInt(String((last.data.cost as { amountMicros: string }).amountMicros)) : 0n;
}

/** Reads every input of the derivation from the log, for the sender and for the distributor's backfill alike. */
export async function readStream(harness: Harness, root: Conversation, facts: SessionFacts, priceOf: PriceOf, ctx: Context) {
  const id = root.id;
  const stream = await harness.snapshot(LifecycleStream, id, ctx);
  const [approvals, questions, artifacts, alerts, title] = await Promise.all([
    harness.snapshot(Approvals, id, ctx), harness.snapshot(Questions, id, ctx), harness.snapshot(Artifacts, id, ctx),
    harness.snapshot(Alerts, id, ctx), harness.snapshot(SessionTitle, id, ctx),
  ]);
  // A document never written reads as its initial value, so a stream is recorded once it holds its session.created.
  const recorded = (stream?.events.length ?? 0) > 0;
  const doc: StreamDoc = recorded ? stream! : { events: [], signatures: {}, acked: 0, runs: stream?.runs ?? [], ...(stream?.direct && { direct: stream.direct }) };
  const spend = spendOf(await harness.usage(ctx), doc.direct, priceOf);
  const current = currentEvents(String(root.id), facts, { approvals, questions, artifacts, alerts, title, runs: doc.runs, boots: doc.boots, spend, spentMicros: reportedMicros(doc) });
  return { doc, recorded, fresh: revisions(doc, current) };
}

