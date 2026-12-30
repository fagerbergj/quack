import { createHash } from 'node:crypto';
import { isPlainObject } from '@quack/sdk';
import type { SourceKind } from './db.ts';
import { DEFAULT_ELIGIBLE_AGENTS } from './settings.ts';

export type ExportedArtifact = { kind: string; version: number; content: string; sealedAt: number; verdict?: { passed?: boolean } | null };
export type ExportedTranscriptEntry = {
  kind: string; ts?: number | string; at?: number | string; timestamp?: number | string;
  model?: Array<{ role?: string; toolName?: string; isError?: boolean; content?: unknown; timestamp?: number | string }>;
};
export type ExportedSession = {
  session?: { key?: string; agent?: string; title?: string; state?: string; createdAt?: string; lastActivity?: string };
  transcript?: ExportedTranscriptEntry[];
  artifacts?: ExportedArtifact[];
};
export type ExtractedChunk = {
  id: string; sessionKey: string; chunkIdx: number; sourceKind: SourceKind; artifactKind: string | null;
  title: string; heading: string; date: string; text: string; context: string; urls: string[];
};
export type ExtractionResult =
  | { eligible: false; reason: string }
  | { eligible: true; sessionKey: string; agent: string; title: string; updatedAt: number; contentHash: string; chunks: ExtractedChunk[] };

const EXCLUDED_KEY_RE = /^(?:dogfood|smoke|canary|home:dogfood|ui:trace-check)/i;
const TRIVIAL_PING_RE = /^(?:reply with (?:just|exactly):|say ready\.?$|this is a scratch session|in one sentence and without searching, what is 2\+2)/i;
const SYSTEM_NOTICE_RE = /^(?:A session you started ended:|\[system\])/i;
const SLEEPER_CRON_RE = /^Run\s+(?:lineup|waivers|trends|digest|retro|trade-finder|history)\b/i;
const WEB_FETCH_SOURCE_RE = /^\[(s\d+)\]\s+(https?:\/\/\S+)/gm;
const INLINE_URL_RE = /https?:\/\/[^\s)\]>"]+/g;
const SOURCE_REF_RE = /\[(s\d+)\]/g;

const EXTRACT_SCHEMA_VERSION = 'extract_v4';
const MAX_CHUNK_CHARS = 1500;
const MAX_CONTEXT_CHARS = 1500;
const MAX_TURN_CHARS = 4000;
const MIN_TURN_CHARS = 25;
const MIN_SECTION_CHARS = 20;
const MIN_TOOL_RESULT_CHARS = 15;
const MAX_TOOL_RESULT_CHUNKS = 40;
// Skip raw file/page/archive dumps on non-error calls; errors from any tool are always indexed.
const SKIP_OK_TOOLS = new Set([
  'read', 'write', 'edit', 'read_source', 'read_guide', 'read_archive', 'read_session', 'load_skill',
  'artifact_schema', 'web_fetch', 'browser_fetch', 'browser_interact', 'list_sessions', 'search_sessions', 'search_artifacts', 'search_tool_results',
]);
const FETCH_SOURCE_TOOLS = new Set(['web_fetch', 'browser_fetch', 'browser_interact']);

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** Returns a deterministic exclusion reason for session metadata, or undefined if eligible. */
export function sessionExclusionReason(info: { key?: string; agent?: string; state?: string }, eligibleAgents: ReadonlySet<string> = new Set(DEFAULT_ELIGIBLE_AGENTS)): string | undefined {
  if (!info.key) return 'missing_key';
  if (!info.agent || !eligibleAgents.has(info.agent)) return 'ineligible_agent';
  if (info.state === 'running') return 'running';
  if (EXCLUDED_KEY_RE.test(info.key)) return 'excluded_key';
  return undefined;
}

/** Flattens string or pi-durable text content blocks into plain text. */
export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: string; text: string } => isPlainObject(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('\n');
}

function isoDate(msOrIso: number | string | undefined): string {
  if (typeof msOrIso === 'number' && Number.isFinite(msOrIso) && msOrIso > 0) return new Date(msOrIso).toISOString().slice(0, 10);
  if (typeof msOrIso === 'string' && !Number.isNaN(Date.parse(msOrIso))) return new Date(msOrIso).toISOString().slice(0, 10);
  return '';
}

const entryDate = (e: ExportedTranscriptEntry, fallback: string) =>
  isoDate(e.ts) || isoDate(e.at) || isoDate(e.timestamp) || isoDate(e.model?.[0]?.timestamp) || fallback;

function followingAssistantContext(transcript: readonly ExportedTranscriptEntry[], userIdx: number): string {
  const replies: string[] = [];
  for (let j = userIdx + 1; j < transcript.length; j++) {
    const next = transcript[j]!;
    if (next.kind === 'pi.user') break;
    if (next.kind !== 'pi.assistant') continue;
    const text = (next.model ?? []).map((m) => extractText(m.content).trim()).filter(Boolean).join('\n').trim();
    if (text) replies.push(text);
  }
  if (!replies.length) return '';
  const combined = replies.join('\n\n');
  return combined.length <= MAX_CONTEXT_CHARS ? combined : clip(replies.at(-1)!, MAX_CONTEXT_CHARS);
}

function extractWebFetchUrls(transcript: readonly ExportedTranscriptEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    for (const msg of entry.model ?? []) {
      if (msg.toolName && !FETCH_SOURCE_TOOLS.has(msg.toolName)) continue;
      for (const m of extractText(msg.content).matchAll(WEB_FETCH_SOURCE_RE)) {
        if (!map.has(m[1]!)) map.set(m[1]!, m[2]!.replace(/[),.;>]+$/, ''));
      }
    }
  }
  return map;
}

function collectChunkUrls(text: string, sourceUrls?: ReadonlyMap<string, string>, groundedOnly = false): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (u: string | undefined) => { if (u && !seen.has(u)) { seen.add(u); urls.push(u); } };
  const fetched = groundedOnly && sourceUrls ? new Set(sourceUrls.values()) : undefined;
  if (sourceUrls?.size) for (const m of text.matchAll(SOURCE_REF_RE)) add(sourceUrls.get(m[1]!));
  for (const m of text.matchAll(INLINE_URL_RE)) {
    const u = m[0]!.replace(/[),.;>]+$/, '');
    if (!groundedOnly || fetched?.has(u)) add(u);
  }
  return urls;
}

function splitLongText(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean ? [clean] : [];
  const parts: string[] = [];
  for (let start = 0; start < clean.length;) {
    let end = Math.min(clean.length, start + maxChars);
    if (end < clean.length) {
      const para = clean.lastIndexOf('\n\n', end);
      const line = clean.lastIndexOf('\n', end);
      if (para > start + maxChars * 0.4) end = para;
      else if (line > start + maxChars * 0.4) end = line;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) parts.push(piece);
    start = end;
    while (start < clean.length && clean[start] === '\n') start++;
  }
  return parts;
}

function chunkMarkdownSections(markdown: string, fallbackHeading: string, maxChars = MAX_CHUNK_CHARS): Array<{ heading: string; text: string }> {
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let cur = { heading: fallbackHeading, lines: [] as string[] };
  const flush = () => { if (cur.lines.join('\n').trim().length >= MIN_SECTION_CHARS) sections.push(cur); };
  for (const line of markdown.split('\n')) {
    if (/^#{1,3}\s+/.test(line)) {
      flush();
      cur = { heading: line.replace(/^#+\s+/, '').trim() || fallbackHeading, lines: [] };
    } else cur.lines.push(line);
  }
  flush();
  return sections.flatMap((s) =>
    splitLongText(s.lines.join('\n'), maxChars).filter((p) => p.length >= MIN_SECTION_CHARS).map((text) => ({ heading: s.heading, text })),
  );
}

function latestArtifact(artifacts: readonly ExportedArtifact[], kind: string, requirePassed: boolean): ExportedArtifact | undefined {
  let best: ExportedArtifact | undefined;
  for (const a of artifacts) {
    if (a.kind === kind && (!requirePassed || a.verdict?.passed === true) && (!best || a.version > best.version)) best = a;
  }
  return best;
}

type CardRecord = Record<string, unknown>;
const asRecords = (v: unknown, max: number): CardRecord[] => (Array.isArray(v) ? (v.slice(0, max) as CardRecord[]) : []);
const strOf = (v: unknown, fallback = ''): string => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback);
const nestedName = (obj: unknown): string => strOf((obj as CardRecord | undefined)?.name);

const CARD_FORMATTERS: Record<string, (card: CardRecord) => string[]> = {
  lineup: (c) => asRecords(c.starters, 10).flatMap((s) => { const n = nestedName(s.player); return n ? [`- ${strOf(s.slot)}: ${n} (${strOf(s.action, 'start')}) — ${strOf(s.why)}`] : []; }),
  waivers: (c) => asRecords(c.candidates, 6).flatMap((x) => { const n = nestedName(x.player); const d = nestedName((x.drop as CardRecord | undefined)?.player); return n ? [`- #${strOf(x.rank)} Add ${n}${d ? ` (drop ${d})` : ''} — ${strOf(x.why)}`] : []; }),
  retro: (c) => (Array.isArray(c.lessons) ? c.lessons.map((l) => `- Lesson: ${String(l)}`) : []),
  'trade-finder': (c) => asRecords(c.suggestions, 3).flatMap((s) => { const a = nestedName(s.give); const b = nestedName(s.get); return a || b ? [`- Trade ${a || '?'} for ${b || '?'}: ${strOf(s.note)}`] : []; }),
  trends: (c) => asRecords(c.items, 8).flatMap((it) => (it.text ? [`- [${strOf(it.kind, 'news')}] ${strOf(it.text)}`] : [])),
  digest: (c) => asRecords(c.games, 6).flatMap((g) => (g.note ? [`- ${strOf(g.note)}`] : [])),
  history: (c) => asRecords(c.seasons, 6).map((sn) => `- ${strOf(sn.season)}: ${strOf(sn.wins, '0')}-${strOf(sn.losses, '0')}${sn.note ? ` — ${strOf(sn.note)}` : ''}`),
};

function summarizeSleeperCard(content: string, fallbackHeading: string): { heading: string; text: string; urls: string[] } {
  try {
    const card = JSON.parse(content) as CardRecord;
    const kind = typeof card.kind === 'string' ? card.kind : 'cards';
    const heading = [typeof card.league === 'string' ? card.league : '', typeof card.week === 'number' ? `Week ${card.week}` : '', kind].filter(Boolean).join(' · ') || fallbackHeading;
    const header = [typeof card.team === 'string' ? `Team: ${card.team}` : '', typeof card.summary === 'string' ? card.summary : ''].filter(Boolean);
    const lines = CARD_FORMATTERS[kind]?.(card) ?? [];
    const body = [...header, ...lines].join('\n').trim();
    return { heading, text: clip(body || content, MAX_CHUNK_CHARS), urls: collectChunkUrls(content) };
  } catch {
    return { heading: fallbackHeading, text: clip(content.trim(), MAX_CHUNK_CHARS), urls: collectChunkUrls(content) };
  }
}

function isAutomatedSleeperTrigger(text: string): boolean {
  if (SLEEPER_CRON_RE.test(text)) return true;
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  try { return isPlainObject(JSON.parse(text)); } catch { return false; }
}

function isEligibleOwnerTurn(text: string, agent: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < MIN_TURN_CHARS || trimmed.length > MAX_TURN_CHARS) return false;
  if (SYSTEM_NOTICE_RE.test(trimmed) || TRIVIAL_PING_RE.test(trimmed)) return false;
  return !(agent.startsWith('sleeper-') && isAutomatedSleeperTrigger(trimmed));
}

type DraftChunk = Omit<ExtractedChunk, 'id' | 'sessionKey' | 'chunkIdx'>;

function extractRemarkableTranscript(content: string, fallbackHeading: string): Array<{ heading: string; text: string }> {
  try {
    const parsed = JSON.parse(content) as { document?: { name?: unknown }; topic?: unknown; pages?: unknown };
    if (!isPlainObject(parsed) || !Array.isArray(parsed.pages)) return chunkMarkdownSections(content, fallbackHeading);
    const topic = typeof parsed.topic === 'string' ? parsed.topic.trim() : '';
    const docName = typeof parsed.document?.name === 'string' && parsed.document.name.trim() ? parsed.document.name.trim() : fallbackHeading;
    const prefix = topic || docName;
    const out: Array<{ heading: string; text: string }> = [];
    parsed.pages.forEach((raw, idx) => {
      const p = raw as { page?: unknown; text?: unknown };
      const body = typeof p?.text === 'string' ? p.text.trim() : '';
      if (!body) return;
      const pageHeading = `${prefix ? `${prefix} · ` : ''}Page ${typeof p.page === 'number' ? p.page : idx + 1}`;
      for (const s of chunkMarkdownSections(body, pageHeading)) {
        out.push({ heading: s.heading === pageHeading ? pageHeading : `${pageHeading} · ${s.heading}`, text: s.text });
      }
    });
    return out;
  } catch {
    return chunkMarkdownSections(content, fallbackHeading);
  }
}

function extractArtifacts(artifacts: readonly ExportedArtifact[], sourceUrls: ReadonlyMap<string, string>, title: string, fallbackDate: string): DraftChunk[] {
  const out: DraftChunk[] = [];
  const push = (artifactKind: string, date: string, heading: string, text: string, urls: string[]) =>
    out.push({ sourceKind: 'artifact', artifactKind, title, heading, date, text, context: '', urls });
  const report = latestArtifact(artifacts, 'research.report', true);
  if (report) {
    const date = isoDate(report.sealedAt) || fallbackDate;
    for (const s of chunkMarkdownSections(report.content, title)) push('research.report', date, s.heading, s.text, collectChunkUrls(s.text, sourceUrls, true));
  }
  const transcript = latestArtifact(artifacts, 'remarkable.transcript', false);
  if (transcript) {
    const date = isoDate(transcript.sealedAt) || fallbackDate;
    for (const s of extractRemarkableTranscript(transcript.content, title)) push('remarkable.transcript', date, s.heading, s.text, collectChunkUrls(s.text));
  }
  const cards = latestArtifact(artifacts, 'sleeper.cards', true);
  if (cards) {
    const summary = summarizeSleeperCard(cards.content, title);
    if (summary.text.length >= MIN_SECTION_CHARS) push('sleeper.cards', isoDate(cards.sealedAt) || fallbackDate, summary.heading, summary.text, summary.urls);
  }
  return out;
}

function extractOwnerTurns(transcript: readonly ExportedTranscriptEntry[], agent: string, title: string, fallbackDate: string): DraftChunk[] {
  if (agent !== 'quack' && !agent.startsWith('sleeper-')) return [];
  const out: DraftChunk[] = [];
  let turnNum = 0;
  for (let i = 0; i < transcript.length; i++) {
    const entry = transcript[i]!;
    if (entry.kind !== 'pi.user') continue;
    const text = extractText(entry.model?.[0]?.content).trim();
    if (!isEligibleOwnerTurn(text, agent)) continue;
    turnNum++;
    const date = entryDate(entry, fallbackDate);
    const context = followingAssistantContext(transcript, i);
    const parts = splitLongText(text, MAX_CHUNK_CHARS);
    parts.forEach((part, idx) => out.push({
      sourceKind: 'session', artifactKind: null, title, heading: `Owner turn ${turnNum}`, date,
      text: part, context: idx === parts.length - 1 ? context : '', urls: collectChunkUrls(part),
    }));
  }
  return out;
}

function extractToolResults(transcript: readonly ExportedTranscriptEntry[], title: string, fallbackDate: string): DraftChunk[] {
  const errs: DraftChunk[] = [];
  const ok: DraftChunk[] = [];
  const seen = new Set<string>();
  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    const date = entryDate(entry, fallbackDate);
    for (const msg of entry.model ?? []) {
      const tool = msg.toolName || 'tool';
      const isError = msg.isError === true;
      if (!isError && SKIP_OK_TOOLS.has(tool)) continue;
      const body = extractText(msg.content).trim();
      if (body.length < MIN_TOOL_RESULT_CHARS) continue;
      const text = clip(body, MAX_CHUNK_CHARS);
      const dedupe = `${tool}\0${isError ? 1 : 0}\0${text}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      (isError ? errs : ok).push({
        sourceKind: 'tool_result', artifactKind: tool, title, heading: isError ? `Tool ${tool} [error]` : `Tool ${tool}`,
        date, text, context: '', urls: collectChunkUrls(text),
      });
    }
  }
  return [...errs, ...ok].slice(0, MAX_TOOL_RESULT_CHUNKS);
}

/** Deterministically filters and chunks an exported Quack session into L1 search chunks with zero LLM calls. */
export function extractSession(exported: ExportedSession, eligibleAgents: ReadonlySet<string> = new Set(DEFAULT_ELIGIBLE_AGENTS)): ExtractionResult {
  const info = exported.session ?? {};
  const excluded = sessionExclusionReason(info, eligibleAgents);
  if (excluded) return { eligible: false, reason: excluded };
  const sessionKey = info.key!;
  const agent = info.agent!;
  const title = (info.title || sessionKey).trim();
  const updatedAt = Date.parse(info.lastActivity ?? info.createdAt ?? '') || 0;
  const fallbackDate = isoDate(info.lastActivity ?? info.createdAt);
  const transcript = exported.transcript ?? [];
  const drafts = [
    ...extractArtifacts(exported.artifacts ?? [], extractWebFetchUrls(transcript), title, fallbackDate),
    ...extractOwnerTurns(transcript, agent, title, fallbackDate),
    ...extractToolResults(transcript, title, fallbackDate),
  ];
  const chunks: ExtractedChunk[] = drafts.map((d, chunkIdx) => ({ ...d, id: `${sessionKey}#c${chunkIdx}`, sessionKey, chunkIdx }));
  const contentHash = createHash('sha256').update(JSON.stringify({
    version: EXTRACT_SCHEMA_VERSION, agent, title,
    chunks: chunks.map((c) => [c.sourceKind, c.artifactKind, c.heading, c.date, c.text, c.context, c.urls]),
  })).digest('hex');
  return { eligible: true, sessionKey, agent, title, updatedAt, contentHash, chunks };
}
