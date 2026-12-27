import { formatGitHubReviewDelivery, isGitHubReviewDelivery } from '@quack/sdk/review';
import type { SealedArtifact } from '../../api.ts';
import { plural } from '../../format.ts';
import {
  asJson, fields, jsonContent, operations, paramFields, parseSpec, resolve,
  type ContractSpec, type Field, type Json, type Operation,
} from '../contracts/spec.ts';
import { parseReview, type Item as ReviewItem } from '../review.ts';
import { JOB_META, jobTitle } from '../sleeper/meta.ts';
import type { BlindArtifact } from './api.ts';

export type SummaryTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';
export type FocusBullet = { label?: string; text: string; tone?: SummaryTone };
export type FocusSection = { title: string; badge?: { label: string; tone?: SummaryTone }; note?: string; fields?: Field[] };
export type FocusSide = {
  heading?: string; monoHeading?: boolean; badges?: Array<{ label: string; tone?: SummaryTone }>;
  lead?: string; markdown?: string; sections?: FocusSection[]; bullets?: FocusBullet[];
};
/** One shared point both models are communicating, isolated for apples-to-apples taste comparison. */
export type ArenaFocus = { topic?: string; compareHint?: string; hasFocus: boolean; sideA?: FocusSide; sideB?: FocusSide };

type Rec = Record<string, unknown>;
const SLEEPER_KINDS = new Set(Object.keys(JOB_META));
const CARD_ONLY_KINDS = new Set(['a2ui.surface', 'remarkable.transcript']);
const FULL_ONLY: ArenaFocus = { hasFocus: false };
const REST_STOP = new Set([
  'get', 'post', 'put', 'patch', 'delete', 'list', 'fetch', 'read', 'retrieve', 'return', 'returns',
  'create', 'update', 'remove', 'by', 'id', 'key', 'the', 'for', 'of', 'an', 'to', 'in', 'on',
  'with', 'from', 'api', 'v1', 'v2', 'all', 'one', 'single', 'item', 'items', 'record', 'data',
  'json', 'endpoint', 'request', 'response',
]);
const SCHEMA_STOP = new Set(['doc', 'document', 'schema', 'object', 'type', 'item', 'items', 'record', 'entry', 'data', 'value', 'quack']);

const asObj = (v: unknown): Rec | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : undefined);
const objList = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(asObj).filter((x): x is Rec => Boolean(x)) : []);
const strOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const clip = (text: string, max = 260): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};
const clipParagraphs = (md: string, max = 480): string => {
  const t = md.trim();
  return t.length <= max ? t : `${t.slice(0, max).replace(/\s+\S*$/, '')}…`;
};
const mkFocus = (topic: string, compareHint: string | undefined, sideA?: FocusSide, sideB?: FocusSide): ArenaFocus =>
  ({ topic, compareHint, hasFocus: true, sideA, sideB });

function tryParseObject(text: string | null | undefined): Rec | undefined {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith('{')) return undefined;
  try { return asObj(JSON.parse(trimmed)); } catch { return undefined; }
}

function wordTokens(text: string, stopwords?: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_/-]{2,}/g)) {
    if (!stopwords?.has(m[0])) out.add(m[0]);
    if (out.size >= 400) break;
  }
  return out;
}

function tokenJaccard(wA: Set<string>, wB: Set<string>): number {
  const shared = [...wA].filter((w) => wB.has(w)).length;
  if (shared === 0) return 0;
  const total = wA.size + wB.size - shared;
  return total > 0 ? shared / total : 0;
}

function textDiffScore(a: string, b: string): number {
  const [left, right] = [a.trim(), b.trim()];
  if (left === right) return 0;
  if (!left || !right) return 1;
  return 1 - tokenJaccard(wordTokens(left), wordTokens(right));
}

function pickBestPair<A, B>(xs: Iterable<A>, ys: Iterable<B>, scoreOf: (a: A, b: B) => number | null): { a: A; b: B; score: number } | undefined {
  const ysArr = Array.isArray(ys) ? ys : [...ys];
  let best: { a: A; b: B; score: number } | undefined;
  for (const a of xs) {
    for (const b of ysArr) {
      const score = scoreOf(a, b);
      if (score !== null && (!best || score > best.score)) best = { a, b, score };
    }
  }
  return best;
}

function pickBestSharedKey<T>(mapA: Map<string, T>, mapB: Map<string, T>, textOf: (v: T) => string): { key: string; a: T; b: T; score: number } | undefined {
  let best: { key: string; a: T; b: T; score: number } | undefined;
  for (const [key, a] of mapA) {
    const b = mapB.get(key);
    if (!b) continue;
    const [tA, tB] = [textOf(a).trim(), textOf(b).trim()];
    if (!tA || !tB || tA === tB) continue;
    const score = textDiffScore(tA, tB);
    if (score > 0.05 && (!best || score > best.score)) best = { key, a, b, score };
  }
  return best;
}

function unwrapArtifactPayload(content: string, explicitKind?: string | null): { text: string; kind: string | null } {
  const obj = tryParseObject(content);
  if (obj && typeof obj.kind === 'string' && typeof obj.content === 'string' && obj.content.trim()) {
    return unwrapArtifactPayload(obj.content, obj.kind);
  }
  if (obj && isGitHubReviewDelivery(obj)) return { text: formatGitHubReviewDelivery(obj), kind: 'github.review' };
  return { text: content, kind: explicitKind?.trim() || null };
}

function inferJsonArtifactKind(obj: Rec, text: string): string | null {
  if (typeof obj.kind === 'string' && SLEEPER_KINDS.has(obj.kind)) return 'sleeper.cards';
  if (isGitHubReviewDelivery(obj)) return 'github.review';
  if (parseSpec(text)) return 'contract.spec';
  if (typeof obj.title === 'string' && Array.isArray(obj.messages)) return 'a2ui.surface';
  if (typeof obj.overallStatus === 'string' && Array.isArray(obj.results)) return 'doctor.report';
  if ((typeof obj.headline === 'string' && Array.isArray(obj.sections)) || (typeof obj.reportId === 'string' && Array.isArray(obj.items))) return 'news.report';
  return null;
}

/** Infers the owning Quack artifact kind when a BlindArtifact carries no explicit artifactKind. */
export function inferArtifactKind(content: string | null | undefined, explicitKind?: string | null): string | null {
  const { text, kind } = unwrapArtifactPayload(content ?? '', explicitKind);
  if (kind || !text.trim()) return kind;
  const obj = tryParseObject(text);
  return obj ? inferJsonArtifactKind(obj, text) : parseReview(text).verdict ? 'github.review' : null;
}

/** Builds a synthetic SealedArtifact so Quack's native read-only card renderers can draw a blind Arena output. */
export function toSealedArtifact(content: string, explicitKind: string | null | undefined, sideId: string): SealedArtifact {
  const { text, kind } = unwrapArtifactPayload(content, explicitKind);
  return { kind: inferArtifactKind(text, kind) ?? 'output', version: 1, hash: `arena-${sideId}`, content: text, sealedAt: 0 };
}

const safeChoices = (spec: ContractSpec | undefined): Array<{ key: string; decision: string }> =>
  objList(spec?.choices)
    .map((c) => ({ key: strOf(c.pointer) || strOf(c.id) || 'Choice', decision: strOf(c.decision) }))
    .filter((c) => Boolean(c.decision));

const normRestPath = (path: string) => path.replace(/^\/(?:api\/)?v\d+(?=\/)/i, '').replace(/\{[^}]+\}/g, '{}').replace(/\/+$/, '').toLowerCase();

const opGoalTokens = (op: Operation) => {
  const pathWords = op.path.replace(/\{[^}]+\}/g, ' ').replace(/[^a-zA-Z0-9]+/g, ' ');
  return wordTokens([strOf(op.op.operationId), strOf(op.op.summary), strOf(op.op.description), pathWords].filter(Boolean).join(' '), REST_STOP);
};

const endpointGoalSimilarity = (a: Operation, b: Operation) =>
  a.method !== b.method ? 0 : normRestPath(a.path) === normRestPath(b.path) ? 1 : tokenJaccard(opGoalTokens(a), opGoalTokens(b));

const METHOD_TONE: Record<string, SummaryTone> = { GET: 'info', POST: 'success', DELETE: 'danger' };
const responseCodeTone = (code: string): SummaryTone => (code.startsWith('2') ? 'success' : code.startsWith('4') || code.startsWith('5') ? 'warning' : 'neutral');

function endpointSections(spec: ContractSpec, op: Operation): FocusSection[] {
  const doc = spec.document as Json;
  const sections: FocusSection[] = [];
  const params = paramFields(doc, op);
  if (params.length) sections.push({ title: 'Parameters', fields: params });
  const body = resolve(doc, asJson(jsonContent(op.op.requestBody)?.schema), `${op.ptr}/requestBody/content/application~1json/schema`);
  const bodyFields = body ? fields(doc, body.schema, body.ptr) : [];
  if (bodyFields.length) sections.push({ title: 'Request body', fields: bodyFields });
  const responses = asJson(op.op.responses) ?? {};
  for (const code of Object.keys(responses).sort().slice(0, 4)) {
    const rawRes = asJson(responses[code]);
    if (!rawRes) continue;
    const at = `${op.ptr}/responses/${code}`;
    const resolved = resolve(doc, rawRes, at);
    const [res, resPtr] = [resolved?.schema ?? rawRes, resolved?.ptr ?? at];
    const schema = resolve(doc, asJson(jsonContent(res)?.schema), `${resPtr}/content/application~1json/schema`);
    const resFields = schema ? fields(doc, schema.schema, schema.ptr) : [];
    const desc = strOf(res.description);
    if (desc || resFields.length) {
      sections.push({ title: 'Response', badge: { label: code, tone: responseCodeTone(code) }, note: desc || undefined, fields: resFields.length ? resFields : undefined });
    }
  }
  return sections;
}

function endpointSide(spec: ContractSpec, op: Operation): FocusSide {
  const codes = Object.keys(asJson(op.op.responses) ?? {}).sort().slice(0, 4);
  const choice = safeChoices(spec).find((c) => c.key === op.ptr);
  return {
    heading: `${op.method} ${op.path}`,
    monoHeading: true,
    badges: [{ label: op.method, tone: METHOD_TONE[op.method] ?? 'warning' }, ...codes.map((code) => ({ label: code, tone: responseCodeTone(code) }))],
    lead: clip(strOf(op.op.summary) || strOf(op.op.description), 260) || undefined,
    sections: endpointSections(spec, op),
    bullets: choice ? [{ label: 'Design choice', text: clip(choice.decision, 240), tone: 'accent' }] : undefined,
  };
}

function matchRestEndpoint(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'rest' || b?.kind !== 'rest') return undefined;
  const sig = (spec: ContractSpec, op: Operation) => {
    const s = endpointSide(spec, op);
    return JSON.stringify([s.heading, s.badges, s.lead, s.sections, s.bullets]);
  };
  const best = pickBestPair(operations(a.document as Json), operations(b.document as Json), (opA, opB) => {
    const goal = endpointGoalSimilarity(opA, opB);
    if (goal < 0.35) return null;
    const [sigA, sigB] = [sig(a, opA), sig(b, opB)];
    return sigA === sigB ? null : goal * 0.7 + textDiffScore(sigA, sigB) * 0.3;
  });
  if (!best) return undefined;
  const label = normRestPath(best.a.path) === normRestPath(best.b.path)
    ? `${best.a.method} ${best.a.path}`
    : `${best.a.method} ${clip(strOf(best.a.op.summary) || best.a.path, 30)}`;
  return mkFocus(`Endpoint: ${clip(label, 38)}`, 'Same endpoint — compare path naming, status codes & payload shape', endpointSide(a, best.a), endpointSide(b, best.b));
}

function pickSharedTopic(topicPrefix: string, mapA: Map<string, string>, mapB: Map<string, string>, compareHint?: string, monoHeading = false): ArenaFocus | undefined {
  const best = pickBestSharedKey(mapA, mapB, (v) => v);
  if (!best) return undefined;
  return mkFocus(
    `${topicPrefix}: ${clip(best.key, 36)}`,
    compareHint,
    { heading: best.key, monoHeading, lead: clip(best.a, 340) },
    { heading: best.key, monoHeading, lead: clip(best.b, 340) },
  );
}

function extractTsDecls(code: string): Map<string, string> {
  const re = /^(?:\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?export\s+(?:declare\s+)?(?:type|interface|enum|function|const)\s+([A-Za-z_]\w*)/gm;
  const starts = [...code.matchAll(re)].map((m) => ({ name: m[1]!, index: m.index! }));
  const map = new Map<string, string>();
  starts.forEach((s, i) => {
    const block = code.slice(s.index, starts[i + 1]?.index ?? code.length).trim();
    if (block) map.set(s.name, block);
  });
  return map;
}

function matchTsDecl(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'typescript' || b?.kind !== 'typescript' || typeof a.document !== 'string' || typeof b.document !== 'string') return undefined;
  const best = pickBestSharedKey(extractTsDecls(a.document), extractTsDecls(b.document), (v) => v);
  if (!best) return undefined;
  const side = (spec: ContractSpec, code: string): FocusSide => {
    const choice = safeChoices(spec).find((c) => c.key === best.key || c.key.endsWith(`/${best.key}`) || c.key.endsWith(`.${best.key}`));
    return {
      heading: best.key, monoHeading: true,
      markdown: `\`\`\`ts\n${clipParagraphs(code, 2400)}\n\`\`\``,
      bullets: choice ? [{ label: 'Design choice', text: clip(choice.decision, 240), tone: 'accent' }] : undefined,
    };
  };
  return mkFocus(`Type: ${clip(best.key, 36)}`, 'Same TypeScript type — compare field naming, strictness & ergonomics', side(a, best.a), side(b, best.b));
}

function schemaNameSimilarity(a: string, b: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm(a) && norm(a) === norm(b)) return 1;
  const split = (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^a-zA-Z0-9]+/g, ' ');
  return tokenJaccard(wordTokens(split(a), SCHEMA_STOP), wordTokens(split(b), SCHEMA_STOP));
}

function schemaEntries(doc: unknown): Map<string, Json> {
  const out = new Map<string, Json>();
  const obj = asJson(doc);
  if (!obj) return out;
  for (const bucket of [obj.properties, obj.$defs, obj.definitions]) {
    for (const [k, v] of Object.entries(asJson(bucket) ?? {})) {
      const def = asJson(v);
      if (def && !out.has(k)) out.set(k, def);
    }
  }
  return out;
}

function schemaTypeLabel(d: Json): string {
  if (typeof d.type === 'string') return d.type;
  if (Array.isArray(d.type)) return d.type.filter((x): x is string => typeof x === 'string').join(' | ') || 'schema';
  if (Array.isArray(d.oneOf)) return `oneOf (${d.oneOf.length})`;
  if (Array.isArray(d.anyOf)) return `anyOf (${d.anyOf.length})`;
  return 'schema';
}

function schemaDefSide(doc: Json, name: string, d: Json): FocusSide {
  const rows = fields(doc, d, `#/$defs/${name}`);
  const badges: Array<{ label: string; tone?: SummaryTone }> = [{ label: schemaTypeLabel(d), tone: 'info' }];
  const topCount = rows.filter((r) => r.depth === 0).length;
  if (topCount > 0) badges.push({ label: plural(topCount, 'field'), tone: 'neutral' });
  const bullets: FocusBullet[] = [];
  if (Array.isArray(d.enum) && d.enum.length) bullets.push({ label: 'Values', text: clip(d.enum.map(String).join(', '), 200) });
  if (d.additionalProperties === false) bullets.push({ label: 'Strict', text: 'Rejects unknown fields (additionalProperties: false)' });
  const desc = strOf(d.description);
  return {
    heading: name, monoHeading: true, badges,
    lead: desc ? clip(desc, 260) : !rows.length && !bullets.length ? clip(JSON.stringify(d), 260) : undefined,
    sections: rows.length ? [{ title: 'Fields', fields: rows }] : undefined,
    bullets: bullets.length ? bullets : undefined,
  };
}

function matchJsonSchemaDef(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'json-schema' || b?.kind !== 'json-schema') return undefined;
  const best = pickBestPair(schemaEntries(a.document), schemaEntries(b.document), ([nameA, dA], [nameB, dB]) => {
    const sim = schemaNameSimilarity(nameA, nameB);
    if (sim < 0.5) return null;
    const [sA, sB] = [JSON.stringify(dA), JSON.stringify(dB)];
    return sA === sB ? null : sim * 0.7 + textDiffScore(sA, sB) * 0.3;
  });
  if (!best) return undefined;
  return mkFocus(
    `Schema: ${clip(best.a[0], 36)}`,
    'Same schema — compare field names, types & constraints',
    schemaDefSide(asJson(a.document) ?? {}, best.a[0], best.a[1]),
    schemaDefSide(asJson(b.document) ?? {}, best.b[0], best.b[1]),
  );
}

function focusContract(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus {
  return (
    matchRestEndpoint(a, b) ??
    matchTsDecl(a, b) ??
    matchJsonSchemaDef(a, b) ??
    pickSharedTopic('Design choice', new Map(safeChoices(a).map((c) => [c.key, c.decision])), new Map(safeChoices(b).map((c) => [c.key, c.decision])), 'Same contract decision — compare clarity & trade-offs', true) ??
    FULL_ONLY
  );
}

function sleeperSameCallWhyMap(card?: Rec): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of objList(card?.starters)) {
    const [slot, name, why] = [strOf(s.slot), strOf(asObj(s.player)?.name), strOf(s.why)];
    if (slot && name && why) map.set(`${slot} (${name})`, why);
  }
  return map;
}

function sleeperClaimMap(card?: Rec): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of [...objList(card?.claims), ...objList(card?.candidates)]) {
    const name = strOf(asObj(item.add ?? item.player)?.name);
    const why = strOf(item.why) || strOf(item.note) || strOf(item.text);
    if (name && why && !map.has(name)) map.set(name, why);
  }
  return map;
}

function sleeperScoutItems(card?: Rec): Map<string, { label: string; side: FocusSide; text: string }> {
  const map = new Map<string, { label: string; side: FocusSide; text: string }>();
  for (const item of objList(card?.items)) {
    const label = strOf(asObj(item.player)?.name) || strOf(item.title);
    const text = strOf(item.text) || strOf(item.summary) || strOf(item.why);
    if (!label || !text || map.has(label.toLowerCase())) continue;
    const badges = [strOf(item.kind), strOf(item.source)].filter(Boolean).map((b) => ({ label: b, tone: 'neutral' as SummaryTone }));
    map.set(label.toLowerCase(), { label, text, side: { heading: label, badges, lead: clip(text, 340) } });
  }
  return map;
}

function sleeperSummaryFocus(a?: Rec, b?: Rec): ArenaFocus {
  const sumA = strOf(a?.summary) || strOf(a?.note) || strOf(a?.headline);
  const sumB = strOf(b?.summary) || strOf(b?.note) || strOf(b?.headline);
  if (!sumA || !sumB || sumA === sumB) return FULL_ONLY;
  const kind = strOf(a?.kind) || strOf(b?.kind);
  const week = typeof a?.week === 'number' ? a.week : typeof b?.week === 'number' ? b.week : 0;
  return mkFocus(week > 0 ? `${jobTitle(kind, week, a ?? b)} summary` : 'Summary', 'Same fantasy brief — compare reasoning & scannability', { lead: clip(sumA, 340) }, { lead: clip(sumB, 340) });
}

function focusSleeper(a?: Rec, b?: Rec): ArenaFocus {
  const sharedScout = pickBestSharedKey(sleeperScoutItems(a), sleeperScoutItems(b), (it) => it.text);
  return (
    pickSharedTopic('Same call', sleeperSameCallWhyMap(a), sleeperSameCallWhyMap(b), 'Same lineup call — compare reasoning & usefulness') ??
    pickSharedTopic('Same claim', sleeperClaimMap(a), sleeperClaimMap(b), 'Same waiver target — compare rationale & clarity') ??
    (sharedScout ? mkFocus(`Scout note: ${clip(sharedScout.a.label, 34)}`, 'Same player update — compare clarity & signal', sharedScout.a.side, sharedScout.b.side) : undefined) ??
    sleeperSummaryFocus(a, b)
  );
}

const FINDING_TONE: Record<string, SummaryTone> = { blocking: 'danger', suggestion: 'warning' };

function findingSide(f: ReviewItem): FocusSide {
  const badges: Array<{ label: string; tone?: SummaryTone }> = [{ label: f.label || 'finding', tone: FINDING_TONE[f.label ?? ''] ?? 'neutral' }];
  if (f.path) badges.push({ label: f.line ? `${f.path}:${f.line}` : f.path, tone: 'neutral' });
  return { badges, markdown: clipParagraphs(f.text, 560) };
}

function reviewFindingMatchScore(fA: ReviewItem, fB: ReviewItem): number | null {
  if (fB.path !== fA.path || fA.text.trim() === fB.text.trim()) return null;
  const diff = textDiffScore(fA.text, fB.text);
  if (diff < 0.08) return null;
  const closeLines = Boolean(fA.line && fB.line && Math.abs(fA.line - fB.line) <= 25);
  const overlap = 1 - diff;
  if (!closeLines && overlap < 0.25) return null;
  const lineProximity = fA.line && fB.line ? Math.max(0, 1 - Math.abs(fA.line - fB.line) / 40) : 0.35;
  return lineProximity * 0.5 + overlap * 0.3 + Math.min(diff, 0.7) * 0.2;
}

function reviewSummarySide(text: string): FocusSide {
  const r = parseReview(text);
  const verdict = r.verdict?.toUpperCase() || 'REVIEW';
  const tone: SummaryTone = verdict.includes('APPROVE') ? 'success' : verdict.includes('REQUEST') ? 'danger' : 'info';
  return {
    badges: [{ label: verdict, tone }, { label: plural(r.items.length, 'finding'), tone: 'neutral' }],
    markdown: r.takeaway ? clipParagraphs(r.takeaway, 560) : undefined,
  };
}

function focusReview(textA: string, textB: string): ArenaFocus {
  const [rA, rB] = [parseReview(textA), parseReview(textB)];
  const shared = pickBestPair(rA.items.filter((f) => Boolean(f.path)), rB.items, reviewFindingMatchScore);
  if (shared) {
    const loc = shared.a.line ? `${shared.a.path}:${shared.a.line}` : shared.a.path!;
    return mkFocus(`Finding: ${clip(loc, 36)}`, 'Same review finding — compare clarity, precision & actionability', findingSide(shared.a), findingSide(shared.b));
  }
  if (!rA.verdict || rA.verdict !== rB.verdict || !rA.takeaway || !rB.takeaway || rA.takeaway === rB.takeaway) return FULL_ONLY;
  return mkFocus(`Review summary: ${rA.verdict.toUpperCase()}`, 'Same verdict — compare takeaway clarity & conciseness', reviewSummarySide(textA), reviewSummarySide(textB));
}

const verdictTone = (v: string): SummaryTone => {
  const l = v.toLowerCase();
  return l.includes('pass') || l.includes('approve') || l === 'ok' ? 'success' : l.includes('fail') || l.includes('reject') ? 'danger' : 'info';
};
const defectList = (obj?: Rec): Rec[] => objList(obj ? [obj.defects, obj.issues, obj.findings].find(Array.isArray) : undefined);
const defectKey = (d: Rec) => (strOf(d.id) || strOf(d.component) || strOf(d.category) || strOf(d.area)).toLowerCase();
const defectText = (d: Rec) => strOf(d.summary) || strOf(d.description) || strOf(d.message) || strOf(d.title);

function matchDefectFinding(a?: Rec, b?: Rec): ArenaFocus | undefined {
  const byKeyB = new Map<string, Rec>();
  for (const d of defectList(b)) {
    const k = defectKey(d);
    if (k && !byKeyB.has(k)) byKeyB.set(k, d);
  }
  for (const dA of defectList(a)) {
    const k = defectKey(dA);
    const dB = k ? byKeyB.get(k) : undefined;
    const [tA, tB] = [defectText(dA), dB ? defectText(dB) : ''];
    if (!dB || !tA || !tB || tA === tB) continue;
    const toSide = (d: Rec, t: string): FocusSide => ({
      badges: [strOf(d.severity), strOf(d.component) || strOf(d.category)].filter(Boolean).map((label) => ({ label, tone: 'neutral' })),
      heading: strOf(d.title) || undefined,
      lead: clip(t, 360),
    });
    return mkFocus(`Finding: ${clip(k, 32)}`, 'Same inspection finding — compare clarity, severity & actionability', toSide(dA, tA), toSide(dB, tB));
  }
  return undefined;
}

function focusDefectJson(a?: Rec, b?: Rec): ArenaFocus | undefined {
  const shared = matchDefectFinding(a, b);
  if (shared) return shared;
  const toSide = (obj?: Rec): FocusSide | undefined => {
    if (!obj) return undefined;
    const items = defectList(obj);
    if (!items.length && typeof obj.verdict !== 'string') return undefined;
    const verdict = strOf(obj.verdict) || 'Inspection';
    return {
      badges: [{ label: verdict, tone: verdictTone(verdict) }, { label: plural(items.length, 'finding'), tone: 'neutral' }],
      lead: strOf(obj.summary) ? clip(strOf(obj.summary), 360) : undefined,
    };
  };
  const [sideA, sideB] = [toSide(a), toSide(b)];
  return sideA || sideB ? mkFocus('Inspection summary', 'Same inspection — compare verdict, findings & summary clarity', sideA, sideB) : undefined;
}

function splitMarkdownSections(text: string): Array<{ title: string; norm: string; body: string }> {
  const sections: Array<{ title: string; norm: string; body: string }> = [];
  let curTitle: string | null = null;
  let curLines: string[] = [];
  let fenced = false;
  const flush = () => {
    if (curTitle !== null) sections.push({ title: curTitle, norm: curTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), body: curLines.join('\n').trim() });
  };
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const m = !fenced ? /^#{1,3}\s+(.+?)\s*#*$/.exec(line) : null;
    if (m) { flush(); curTitle = m[1]!.trim(); curLines = []; }
    else if (curTitle !== null) curLines.push(line);
  }
  flush();
  return sections;
}

type NewsStory = { key: string; title: string; summary: string; source: string };
function newsStories(report?: Rec): NewsStory[] {
  const raw = [...objList(report?.items), ...objList(report?.sections).flatMap((sec) => objList(sec.items))];
  const out: NewsStory[] = [];
  for (const it of raw) {
    const title = strOf(it.title);
    const summary = strOf(it.whyItMatters) || strOf(it.summary) || strOf(it.why) || strOf(it.takeaway);
    if (!title || !summary) continue;
    const url = strOf(it.url).toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');
    out.push({ key: url || title.toLowerCase(), title, summary, source: strOf(it.sourceName) || strOf(it.source) });
  }
  return out;
}

function focusNews(a?: Rec, b?: Rec): ArenaFocus {
  const [sA, sB] = [newsStories(a), newsStories(b)];
  for (const itemA of sA) {
    const itemB = sB.find((x) => x.key === itemA.key || textDiffScore(x.title, itemA.title) < 0.6);
    if (!itemB || itemA.summary === itemB.summary) continue;
    const side = (s: NewsStory): FocusSide => ({ heading: s.title, badges: s.source ? [{ label: s.source, tone: 'neutral' }] : undefined, lead: clip(s.summary, 340) });
    return mkFocus(`Story: ${clip(itemA.title, 34)}`, 'Same news story — compare signal, framing & conciseness', side(itemA), side(itemB));
  }
  const [hA, hB] = [strOf(a?.title) || strOf(a?.headline), strOf(b?.title) || strOf(b?.headline)];
  const [sumA, sumB] = [strOf(a?.summary), strOf(b?.summary)];
  if ((!sumA && !sumB) || (hA === hB && sumA === sumB)) return FULL_ONLY;
  return mkFocus('Digest summary', 'Same digest — compare headline clarity & overview', { heading: hA || undefined, lead: clip(sumA || hA, 340) }, { heading: hB || undefined, lead: clip(sumB || hB, 340) });
}

const doctorOutcomeTone = (o: string): SummaryTone =>
  o === 'cleared' || o === 'healthy' ? 'success' : o === 'still_failing' || o === 'unhealthy' ? 'danger' : 'warning';

function doctorResultSide(r: Rec): FocusSide {
  const outcome = strOf(r.outcome) || 'check';
  const rec = strOf(r.recommendation);
  return {
    heading: strOf(r.name) || strOf(r.subjectId) || 'Check',
    badges: [{ label: outcome.replace(/_/g, ' '), tone: doctorOutcomeTone(outcome) }],
    lead: strOf(r.summary) ? clip(strOf(r.summary), 300) : undefined,
    bullets: rec ? [{ label: 'Recommendation', text: clip(rec, 200) }] : undefined,
  };
}

function matchDoctorResult(a?: Rec, b?: Rec): ArenaFocus | undefined {
  const index = (rep?: Rec) => objList(rep?.results).map((item) => [strOf(item.subjectId), item] as const).filter(([id]) => Boolean(id));
  const byIdB = new Map(index(b));
  for (const [id, rA] of index(a)) {
    const rB = byIdB.get(id);
    if (!rB || !strOf(rA.outcome) || strOf(rA.outcome) !== strOf(rB.outcome)) continue;
    const [textA, textB] = [`${strOf(rA.summary)} ${strOf(rA.recommendation)}`.trim(), `${strOf(rB.summary)} ${strOf(rB.recommendation)}`.trim()];
    if (textA && textB && textA !== textB) {
      return mkFocus(`Diagnosis: ${clip(strOf(rA.name) || id, 34)}`, 'Same health check — compare diagnosis clarity & recommended action', doctorResultSide(rA), doctorResultSide(rB));
    }
  }
  return undefined;
}

function focusDoctor(a?: Rec, b?: Rec): ArenaFocus {
  const shared = matchDoctorResult(a, b);
  if (shared) return shared;
  const [statusA, statusB, sumA, sumB] = [strOf(a?.overallStatus), strOf(b?.overallStatus), strOf(a?.summary), strOf(b?.summary)];
  if (!statusA || statusA !== statusB || !sumA || !sumB || sumA === sumB) return FULL_ONLY;
  return mkFocus(
    `Checkup summary: ${statusA.toUpperCase()}`,
    'Same health status — compare executive summary clarity',
    { badges: [{ label: statusA, tone: doctorOutcomeTone(statusA) }], lead: clip(sumA, 360) },
    { badges: [{ label: statusB, tone: doctorOutcomeTone(statusB) }], lead: clip(sumB, 360) },
  );
}

function focusMarkdown(textA: string, textB: string): ArenaFocus {
  if (/^\s*[[{]/.test(textA) || /^\s*[[{]/.test(textB) || Math.max(textA.length, textB.length) <= 520) return FULL_ONLY;
  const best = pickBestPair(
    splitMarkdownSections(textA).filter((s) => Boolean(s.body)),
    splitMarkdownSections(textB).filter((s) => Boolean(s.body)),
    (secA, secB) => {
      if (secA.body === secB.body) return null;
      const headSim = secA.norm === secB.norm ? 1 : tokenJaccard(wordTokens(secA.norm), wordTokens(secB.norm));
      if (headSim < 0.4) return null;
      const diff = textDiffScore(secA.body, secB.body);
      return diff <= 0.05 ? null : headSim * 0.65 + diff * 0.35;
    },
  );
  if (best) {
    return mkFocus(
      `Same section: ${clip(best.a.title, 32)}`,
      'Same section — compare clarity, structure & conciseness',
      { heading: best.a.title, markdown: clipParagraphs(best.a.body, 440) },
      { heading: best.b.title, markdown: clipParagraphs(best.b.body, 440) },
    );
  }
  const leadOf = (t: string) => t.split(/\n\s*\n/).map((p) => p.trim()).find(Boolean) ?? '';
  const [leadA, leadB] = [leadOf(textA), leadOf(textB)];
  return !leadA || !leadB || leadA === leadB
    ? FULL_ONLY
    : mkFocus('Opening takeaway', 'Same prompt opening — compare directness, structure & clarity', { markdown: clipParagraphs(leadA, 440) }, { markdown: clipParagraphs(leadB, 440) });
}

function focusByKind(kind: string | null, textA: string, textB: string): ArenaFocus | undefined {
  if (kind === 'contract.spec') {
    const [sA, sB] = [parseSpec(textA), parseSpec(textB)];
    return sA || sB ? focusContract(sA, sB) : undefined;
  }
  if (kind === 'sleeper.cards') return focusSleeper(tryParseObject(textA), tryParseObject(textB));
  if (kind === 'github.review') return focusReview(textA, textB);
  if (kind === 'news.report') return focusNews(tryParseObject(textA), tryParseObject(textB));
  if (kind === 'doctor.report' || kind === 'doctor.checkup') return focusDoctor(tryParseObject(textA), tryParseObject(textB));
  if (kind && CARD_ONLY_KINDS.has(kind)) return FULL_ONLY;
  return focusDefectJson(tryParseObject(textA), tryParseObject(textB));
}

/** Isolates one shared point both models are trying to communicate for apples-to-apples taste comparison. */
export function extractArenaFocus(artifactA: BlindArtifact, artifactB: BlindArtifact): ArenaFocus {
  if (artifactA.renderModality === 'html' || artifactB.renderModality === 'html' || artifactA.renderModality === 'a2ui' || artifactB.renderModality === 'a2ui') return FULL_ONLY;
  try {
    const a = unwrapArtifactPayload(artifactA.content ?? '', artifactA.artifactKind);
    const b = unwrapArtifactPayload(artifactB.content ?? '', artifactB.artifactKind);
    const kind = inferArtifactKind(a.text, a.kind) ?? inferArtifactKind(b.text, b.kind);
    return focusByKind(kind, a.text, b.text) ?? focusMarkdown(a.text, b.text);
  } catch {
    return FULL_ONLY;
  }
}
