import type { SealedArtifact } from '../../api.ts';
import {
  asJson,
  factText,
  fields,
  jsonContent,
  operations,
  paramFields,
  parseSpec,
  type ContractSpec,
  type Json,
  type Operation,
} from '../contracts/spec.ts';
import { parseReview, type Item as ReviewItem } from '../review.ts';
import { JOB_META, jobTitle } from '../sleeper/meta.ts';
import type { BlindArtifact } from './api.ts';

export type SummaryTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';

export type FocusBullet = { label?: string; text: string; tone?: SummaryTone };

export type FocusSide = {
  heading?: string;
  monoHeading?: boolean;
  badges?: Array<{ label: string; tone?: SummaryTone }>;
  lead?: string;
  markdown?: string;
  bullets?: FocusBullet[];
};

/** One shared point both models are communicating, isolated for apples-to-apples taste comparison. */
export type ArenaFocus = {
  topic?: string;
  compareHint?: string;
  hasFocus: boolean;
  sideA?: FocusSide;
  sideB?: FocusSide;
};

const SLEEPER_KINDS = new Set(Object.keys(JOB_META));
const CARD_ONLY_KINDS = new Set(['a2ui.surface', 'remarkable.transcript']);
const FULL_ONLY: ArenaFocus = { hasFocus: false };

function tryParseObject(text: string | null | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const clip = (text: string, max = 260): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const strOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function wordTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_/-]{2,}/g)) {
    out.add(m[0]);
    if (out.size >= 400) break;
  }
  return out;
}

function textDiffScore(a: string, b: string): number {
  const left = a.trim();
  const right = b.trim();
  if (left === right) return 0;
  if (!left || !right) return 1;
  const wordsA = wordTokens(left);
  const wordsB = wordTokens(right);
  const shared = [...wordsA].filter((w) => wordsB.has(w)).length;
  const total = wordsA.size + wordsB.size - shared;
  return total > 0 ? 1 - shared / total : 1;
}

function inferJsonArtifactKind(obj: Record<string, unknown>, text: string): string | null {
  if (typeof obj.kind === 'string' && SLEEPER_KINDS.has(obj.kind)) return 'sleeper.cards';
  if (parseSpec(text)) return 'contract.spec';
  if (typeof obj.title === 'string' && Array.isArray(obj.messages)) return 'a2ui.surface';
  if (typeof obj.overallStatus === 'string' && Array.isArray(obj.results)) return 'doctor.report';
  if ((typeof obj.headline === 'string' && Array.isArray(obj.sections)) || (typeof obj.reportId === 'string' && Array.isArray(obj.items))) {
    return 'news.report';
  }
  return null;
}

/** Infers the owning Quack artifact kind when a BlindArtifact carries no explicit artifactKind. */
export function inferArtifactKind(content: string | null | undefined, explicitKind?: string | null): string | null {
  if (explicitKind?.trim()) return explicitKind.trim();
  const text = content ?? '';
  if (!text.trim()) return null;
  const obj = tryParseObject(text);
  if (obj) return inferJsonArtifactKind(obj, text);
  return parseReview(text).verdict ? 'github.review' : null;
}

/** Builds a synthetic SealedArtifact so Quack's native read-only card renderers can draw a blind Arena output. */
export function toSealedArtifact(
  content: string,
  explicitKind: string | null | undefined,
  sideId: string,
): SealedArtifact {
  const kind = inferArtifactKind(content, explicitKind) ?? 'output';
  return { kind, version: 1, hash: `arena-${sideId}`, content, sealedAt: 0 };
}

type ContractChoice = { key: string; decision: string };

function safeChoices(spec: ContractSpec | undefined): ContractChoice[] {
  if (!spec || !Array.isArray(spec.choices)) return [];
  const out: ContractChoice[] = [];
  for (const raw of spec.choices as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const key = strOf(c.pointer) || strOf(c.id) || 'Choice';
    const decision = strOf(c.decision);
    if (decision) out.push({ key, decision });
  }
  return out;
}

function normRestPath(path: string): string {
  return path.replace(/^\/(?:api\/)?v\d+(?=\/)/i, '').replace(/\{[^}]+\}/g, '{}').replace(/\/+$/, '').toLowerCase();
}

const REST_GOAL_STOPWORDS = new Set([
  'get', 'post', 'put', 'patch', 'delete', 'list', 'fetch', 'read', 'retrieve', 'return', 'returns',
  'create', 'update', 'remove', 'by', 'id', 'key', 'the', 'for', 'of', 'an', 'to', 'in', 'on',
  'with', 'from', 'api', 'v1', 'v2', 'all', 'one', 'single', 'item', 'items', 'record', 'data',
  'json', 'endpoint', 'request', 'response',
]);

function filteredTokens(raw: string, stopwords: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const tok of wordTokens(raw)) {
    if (!stopwords.has(tok)) out.add(tok);
  }
  return out;
}

function tokenJaccard(wA: Set<string>, wB: Set<string>): number {
  const shared = [...wA].filter((w) => wB.has(w)).length;
  if (shared === 0) return 0;
  const total = wA.size + wB.size - shared;
  return total > 0 ? shared / total : 0;
}

function opGoalTokens(op: Operation): Set<string> {
  const pathWords = op.path.replace(/\{[^}]+\}/g, ' ').replace(/[^a-zA-Z0-9]+/g, ' ');
  const raw = [strOf(op.op.operationId), strOf(op.op.summary), strOf(op.op.description), pathWords].filter(Boolean).join(' ');
  return filteredTokens(raw, REST_GOAL_STOPWORDS);
}

function endpointGoalSimilarity(a: Operation, b: Operation): number {
  if (a.method !== b.method) return 0;
  if (normRestPath(a.path) === normRestPath(b.path)) return 1;
  return tokenJaccard(opGoalTokens(a), opGoalTokens(b));
}

function methodTone(method: string): SummaryTone {
  if (method === 'GET') return 'info';
  if (method === 'POST') return 'success';
  if (method === 'DELETE') return 'danger';
  return 'warning';
}

function endpointBullets(spec: ContractSpec, op: Operation): FocusBullet[] {
  const doc = spec.document as Json;
  const bullets: FocusBullet[] = [];
  const params = paramFields(doc, op).map((p) => `${p.name}${p.where ? ` (${p.where})` : ''}`);
  if (params.length) bullets.push({ label: 'Params', text: clip(params.join(', '), 140) });
  const bodySchema = asJson(jsonContent(op.op.requestBody)?.schema);
  const bodyProps = fields(doc, bodySchema, `${op.ptr}/requestBody/content/application~1json/schema`)
    .filter((f) => f.depth === 0)
    .map((f) => f.name);
  if (bodyProps.length) bullets.push({ label: 'Body', text: clip(bodyProps.join(', '), 140) });
  const responses = asJson(op.op.responses) ?? {};
  const okCode = Object.keys(responses).find((c) => c.startsWith('2'));
  const okDesc = okCode ? strOf(asJson(responses[okCode])?.description) : '';
  if (okCode && okDesc) bullets.push({ label: `${okCode} response`, text: clip(okDesc, 140) });
  const choice = safeChoices(spec).find((c) => c.key === op.ptr);
  if (choice) bullets.push({ label: 'Design choice', text: clip(choice.decision, 160), tone: 'accent' });
  return bullets.slice(0, 4);
}

function endpointSide(spec: ContractSpec, op: Operation): FocusSide {
  const responses = asJson(op.op.responses) ?? {};
  const codes = Object.keys(responses).sort().slice(0, 4);
  const badges: Array<{ label: string; tone?: SummaryTone }> = [
    { label: op.method, tone: methodTone(op.method) },
    ...codes.map((code) => ({
      label: code,
      tone: (code.startsWith('2') ? 'success' : code.startsWith('4') || code.startsWith('5') ? 'warning' : 'neutral') as SummaryTone,
    })),
  ];
  return {
    heading: `${op.method} ${op.path}`,
    monoHeading: true,
    badges,
    lead: clip(strOf(op.op.summary) || strOf(op.op.description), 260) || undefined,
    bullets: endpointBullets(spec, op),
  };
}

function endpointSignature(spec: ContractSpec, op: Operation): string {
  const s = endpointSide(spec, op);
  return JSON.stringify([s.heading, s.badges, s.lead, s.bullets]);
}

function matchRestEndpoint(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'rest' || b?.kind !== 'rest') return undefined;
  const opsA = operations(a.document as Json);
  const opsB = operations(b.document as Json);
  let best: { opA: Operation; opB: Operation; goal: number; diff: number } | undefined;
  for (const opA of opsA) {
    for (const opB of opsB) {
      const goal = endpointGoalSimilarity(opA, opB);
      if (goal < 0.35) continue;
      const sigA = endpointSignature(a, opA);
      const sigB = endpointSignature(b, opB);
      if (sigA === sigB) continue;
      const diff = textDiffScore(sigA, sigB);
      const rank = goal * 0.7 + diff * 0.3;
      const bestRank = best ? best.goal * 0.7 + best.diff * 0.3 : -1;
      if (rank > bestRank) best = { opA, opB, goal, diff };
    }
  }
  if (!best) return undefined;
  const label = normRestPath(best.opA.path) === normRestPath(best.opB.path)
    ? `${best.opA.method} ${best.opA.path}`
    : `${best.opA.method} · ${clip(strOf(best.opA.op.summary) || best.opA.path, 30)}`;
  return {
    topic: `Endpoint · ${clip(label, 38)}`,
    compareHint: 'Same endpoint — compare path naming, status codes & payload shape',
    hasFocus: true,
    sideA: endpointSide(a, best.opA),
    sideB: endpointSide(b, best.opB),
  };
}

/** Picks a topic present in BOTH models where their explanation/phrasing differs most (apples-to-apples). */
function pickSharedTopic(
  topicPrefix: string,
  mapA: Map<string, string>,
  mapB: Map<string, string>,
  compareHint?: string,
  monoHeading = false,
): ArenaFocus | undefined {
  let best: { key: string; a: string; b: string; score: number } | undefined;
  for (const [key, a] of mapA) {
    const b = mapB.get(key);
    if (!b || a.trim() === b.trim()) continue;
    const score = textDiffScore(a, b);
    if (score > 0.05 && (!best || score > best.score)) best = { key, a, b, score };
  }
  if (!best) return undefined;
  return {
    topic: `${topicPrefix} · ${clip(best.key, 36)}`,
    compareHint,
    hasFocus: true,
    sideA: { heading: best.key, monoHeading, lead: clip(best.a, 340) },
    sideB: { heading: best.key, monoHeading, lead: clip(best.b, 340) },
  };
}

function extractTsDecls(code: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /^export\s+(?:declare\s+)?(?:type|interface|enum|function|const)\s+([A-Za-z_]\w*)/gm;
  const starts: Array<{ name: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) starts.push({ name: m[1]!, index: m.index });
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1]!.index : code.length;
    const block = code.slice(starts[i]!.index, end).trim();
    if (block) map.set(starts[i]!.name, block);
  }
  return map;
}

function matchTsDecl(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'typescript' || b?.kind !== 'typescript') return undefined;
  if (typeof a.document !== 'string' || typeof b.document !== 'string') return undefined;
  const mapA = extractTsDecls(a.document);
  const mapB = extractTsDecls(b.document);
  let best: { name: string; a: string; b: string; score: number } | undefined;
  for (const [name, codeA] of mapA) {
    const codeB = mapB.get(name);
    if (!codeB || codeA === codeB) continue;
    const score = textDiffScore(codeA, codeB);
    if (score > 0.05 && (!best || score > best.score)) best = { name, a: codeA, b: codeB, score };
  }
  if (!best) return undefined;
  return {
    topic: `Type · ${clip(best.name, 36)}`,
    compareHint: 'Same TypeScript type — compare field naming, strictness & ergonomics',
    hasFocus: true,
    sideA: { heading: best.name, monoHeading: true, markdown: `\`\`\`ts\n${clipParagraphs(best.a, 420)}\n\`\`\`` },
    sideB: { heading: best.name, monoHeading: true, markdown: `\`\`\`ts\n${clipParagraphs(best.b, 420)}\n\`\`\`` },
  };
}

const SCHEMA_STOPWORDS = new Set(['doc', 'document', 'schema', 'object', 'type', 'item', 'items', 'record', 'entry', 'data', 'value', 'quack']);

function schemaNameSimilarity(a: string, b: string): number {
  const nA = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const nB = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (nA && nA === nB) return 1;
  const split = (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^a-zA-Z0-9]+/g, ' ');
  return tokenJaccard(filteredTokens(split(a), SCHEMA_STOPWORDS), filteredTokens(split(b), SCHEMA_STOPWORDS));
}

function schemaEntries(doc: unknown): Map<string, Json> {
  const out = new Map<string, Json>();
  const obj = asJson(doc);
  if (!obj) return out;
  for (const bucket of [obj.properties, obj.$defs, obj.definitions]) {
    const rec = asJson(bucket);
    if (!rec) continue;
    for (const [k, v] of Object.entries(rec)) {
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

function schemaDefBullets(d: Json): FocusBullet[] {
  const bullets: FocusBullet[] = [];
  const props = asJson(d.properties);
  const req = new Set(Array.isArray(d.required) ? (d.required as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  if (props) {
    const entries = Object.entries(props);
    const list = entries.slice(0, 6).map(([k, v]) => `${k}${req.has(k) ? '*' : ''} (${schemaTypeLabel(asJson(v) ?? {})})`);
    if (entries.length > 6) list.push(`+${entries.length - 6} more`);
    if (list.length) bullets.push({ label: 'Fields', text: clip(list.join(', '), 180) });
  }
  if (Array.isArray(d.enum) && d.enum.length) {
    bullets.push({ label: 'Values', text: clip(d.enum.map((v) => String(v)).join(' · '), 150) });
  }
  if (d.additionalProperties === false) {
    bullets.push({ label: 'Strict', text: 'Rejects unknown fields (additionalProperties: false)' });
  }
  return bullets.slice(0, 3);
}

function schemaDefSide(name: string, d: Json): FocusSide {
  const props = asJson(d.properties);
  const propCount = props ? Object.keys(props).length : 0;
  const badges: Array<{ label: string; tone?: SummaryTone }> = [{ label: schemaTypeLabel(d), tone: 'info' }];
  if (propCount > 0) badges.push({ label: `${propCount} field${propCount === 1 ? '' : 's'}`, tone: 'neutral' });
  const desc = strOf(d.description);
  const bullets = schemaDefBullets(d);
  return {
    heading: name,
    monoHeading: true,
    badges,
    lead: desc ? clip(desc, 260) : bullets.length === 0 ? clip(JSON.stringify(d), 260) : undefined,
    bullets,
  };
}

function matchJsonSchemaDef(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus | undefined {
  if (a?.kind !== 'json-schema' || b?.kind !== 'json-schema') return undefined;
  const mapA = schemaEntries(a.document);
  const mapB = schemaEntries(b.document);
  let best: { nameA: string; nameB: string; dA: Json; dB: Json; rank: number } | undefined;
  for (const [nameA, dA] of mapA) {
    for (const [nameB, dB] of mapB) {
      const sim = schemaNameSimilarity(nameA, nameB);
      if (sim < 0.5) continue;
      const sA = JSON.stringify(dA);
      const sB = JSON.stringify(dB);
      if (sA === sB) continue;
      const rank = sim * 0.7 + textDiffScore(sA, sB) * 0.3;
      if (!best || rank > best.rank) best = { nameA, nameB, dA, dB, rank };
    }
  }
  if (!best) return undefined;
  return {
    topic: `Schema · ${clip(best.nameA, 36)}`,
    compareHint: 'Same schema — compare field names, types & constraints',
    hasFocus: true,
    sideA: schemaDefSide(best.nameA, best.dA),
    sideB: schemaDefSide(best.nameB, best.dB),
  };
}

function contractSurfaceItems(spec: ContractSpec | undefined): string[] {
  if (!spec) return [];
  if (spec.kind === 'rest' && typeof spec.document === 'object' && spec.document !== null) {
    return operations(spec.document as Json).map((o) => `${o.method} ${o.path}`);
  }
  if (spec.kind === 'typescript' && typeof spec.document === 'string') {
    return [...extractTsDecls(spec.document).keys()];
  }
  if (spec.kind === 'json-schema') return [...schemaEntries(spec.document).keys()];
  return [];
}

function contractOverviewSide(spec: ContractSpec | undefined): FocusSide {
  const surface = contractSurfaceItems(spec);
  const choices = safeChoices(spec);
  const guarantees = Array.isArray(spec?.intent?.guarantees)
    ? spec.intent.guarantees.map((g) => (typeof g === 'string' || (g && typeof g === 'object' && 'text' in g) ? factText(g) : '')).filter(Boolean)
    : [];
  const badges: Array<{ label: string; tone?: SummaryTone }> = [];
  if (spec?.kind) badges.push({ label: spec.kind, tone: 'info' });
  const unit = spec?.kind === 'rest' ? 'endpoint' : spec?.kind === 'typescript' ? 'type' : 'schema';
  if (surface.length) badges.push({ label: `${surface.length} ${unit}${surface.length === 1 ? '' : 's'}`, tone: 'neutral' });
  if (choices.length) badges.push({ label: `${choices.length} choice${choices.length === 1 ? '' : 's'}`, tone: 'neutral' });
  const bullets: FocusBullet[] = [];
  if (surface.length) bullets.push({ label: 'Defines', text: clip(surface.slice(0, 6).join(', '), 170) });
  if (guarantees.length) bullets.push({ label: 'Guarantees', text: clip(guarantees.slice(0, 2).join(' · '), 190) });
  if (choices[0]) bullets.push({ label: 'Key choice', text: clip(choices[0].decision, 170), tone: 'accent' });
  return {
    heading: strOf(spec?.title) || 'Contract',
    badges,
    lead: clip(strOf((spec?.intent as Record<string, unknown> | undefined)?.purpose), 280) || undefined,
    bullets,
  };
}

function focusContract(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus {
  const sharedEp = matchRestEndpoint(a, b);
  if (sharedEp) return sharedEp;
  const sharedTs = matchTsDecl(a, b);
  if (sharedTs) return sharedTs;
  const sharedSchema = matchJsonSchemaDef(a, b);
  if (sharedSchema) return sharedSchema;

  const choicesA = new Map(safeChoices(a).map((c) => [c.key, c.decision]));
  const choicesB = new Map(safeChoices(b).map((c) => [c.key, c.decision]));
  const sharedChoice = pickSharedTopic('Design choice', choicesA, choicesB, 'Same contract decision — compare clarity & trade-offs', true);
  if (sharedChoice) return sharedChoice;

  const pA = strOf((a?.intent as Record<string, unknown> | undefined)?.purpose);
  const pB = strOf((b?.intent as Record<string, unknown> | undefined)?.purpose);
  if (pA && pB && pA !== pB) {
    return {
      topic: 'Contract overview',
      compareHint: 'Same contract — compare scope, structure & key design choices',
      hasFocus: true,
      sideA: contractOverviewSide(a),
      sideB: contractOverviewSide(b),
    };
  }
  return FULL_ONLY;
}

function sleeperSameCallWhyMap(card: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!card || !Array.isArray(card.starters)) return map;
  for (const raw of card.starters as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const slot = strOf(s.slot);
    const name = strOf((s.player as Record<string, unknown> | undefined)?.name);
    const why = strOf(s.why);
    if (slot && name && why) map.set(`${slot} (${name})`, why);
  }
  return map;
}

function sleeperClaimMap(card: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const list of [card?.claims, card?.candidates]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list as unknown[]) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const target = (item.add ?? item.player) as Record<string, unknown> | undefined;
      const name = strOf(target?.name);
      const why = strOf(item.why) || strOf(item.note) || strOf(item.text);
      if (name && why && !map.has(name)) map.set(name, why);
    }
  }
  return map;
}

function sleeperScoutItems(card: Record<string, unknown> | undefined): Map<string, { label: string; side: FocusSide; text: string }> {
  const map = new Map<string, { label: string; side: FocusSide; text: string }>();
  if (!card || !Array.isArray(card.items)) return map;
  for (const raw of card.items as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const player = strOf((item.player as Record<string, unknown> | undefined)?.name);
    const label = player || strOf(item.title);
    const text = strOf(item.text) || strOf(item.summary) || strOf(item.why);
    if (!label || !text) continue;
    const key = label.toLowerCase();
    if (map.has(key)) continue;
    const badges = [strOf(item.kind), strOf(item.source)]
      .filter(Boolean)
      .map((b) => ({ label: b, tone: 'neutral' as SummaryTone }));
    map.set(key, { label, text, side: { heading: label, badges, lead: clip(text, 340) } });
  }
  return map;
}

function sleeperSharedScout(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus | undefined {
  const mapA = sleeperScoutItems(a);
  const mapB = sleeperScoutItems(b);
  let best: { label: string; sideA: FocusSide; sideB: FocusSide; score: number } | undefined;
  for (const [k, itemA] of mapA) {
    const itemB = mapB.get(k);
    if (!itemB || itemA.text === itemB.text) continue;
    const score = textDiffScore(itemA.text, itemB.text);
    if (score > 0.05 && (!best || score > best.score)) best = { label: itemA.label, sideA: itemA.side, sideB: itemB.side, score };
  }
  return best
    ? {
        topic: `Scout note · ${clip(best.label, 34)}`,
        compareHint: 'Same player update — compare clarity & signal',
        hasFocus: true,
        sideA: best.sideA,
        sideB: best.sideB,
      }
    : undefined;
}

function sleeperSummaryFocus(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus {
  const sumA = strOf(a?.summary) || strOf(a?.note) || strOf(a?.headline);
  const sumB = strOf(b?.summary) || strOf(b?.note) || strOf(b?.headline);
  if (!sumA || !sumB || sumA === sumB) return FULL_ONLY;
  const kind = strOf(a?.kind) || strOf(b?.kind);
  const week = typeof a?.week === 'number' ? a.week : typeof b?.week === 'number' ? b.week : 0;
  return {
    topic: week > 0 ? `${jobTitle(kind, week, a ?? b)} summary` : 'Summary',
    compareHint: 'Same fantasy brief — compare reasoning & scannability',
    hasFocus: true,
    sideA: { lead: clip(sumA, 340) },
    sideB: { lead: clip(sumB, 340) },
  };
}

function focusSleeper(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus {
  return (
    pickSharedTopic('Same call', sleeperSameCallWhyMap(a), sleeperSameCallWhyMap(b), 'Same lineup call — compare reasoning & usefulness') ??
    pickSharedTopic('Same claim', sleeperClaimMap(a), sleeperClaimMap(b), 'Same waiver target — compare rationale & clarity') ??
    sleeperSharedScout(a, b) ??
    sleeperSummaryFocus(a, b)
  );
}

function findingTone(label: string | undefined): SummaryTone {
  if (label === 'blocking') return 'danger';
  if (label === 'suggestion') return 'warning';
  return 'neutral';
}

function findingSide(f: ReviewItem): FocusSide {
  const badges: Array<{ label: string; tone?: SummaryTone }> = [
    { label: f.label || 'finding', tone: findingTone(f.label) },
  ];
  if (f.path) badges.push({ label: f.line ? `${f.path}:${f.line}` : f.path, tone: 'neutral' });
  return {
    badges,
    markdown: clipParagraphs(f.text, 560),
  };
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

function matchReviewFinding(itemsA: ReviewItem[], itemsB: ReviewItem[]): { a: ReviewItem; b: ReviewItem } | undefined {
  let best: { a: ReviewItem; b: ReviewItem; score: number } | undefined;
  for (const fA of itemsA) {
    if (!fA.path) continue;
    for (const fB of itemsB) {
      const score = reviewFindingMatchScore(fA, fB);
      if (score !== null && (!best || score > best.score)) best = { a: fA, b: fB, score };
    }
  }
  return best ? { a: best.a, b: best.b } : undefined;
}

function reviewSummarySide(text: string): FocusSide {
  const r = parseReview(text);
  const verdict = r.verdict?.toUpperCase() || 'REVIEW';
  const tone: SummaryTone = verdict.includes('APPROVE') ? 'success' : verdict.includes('REQUEST') ? 'danger' : 'info';
  return {
    badges: [{ label: verdict, tone }, { label: `${r.items.length} finding${r.items.length === 1 ? '' : 's'}`, tone: 'neutral' }],
    markdown: r.takeaway ? clipParagraphs(r.takeaway, 560) : undefined,
  };
}

function focusReview(textA: string, textB: string): ArenaFocus {
  const rA = parseReview(textA);
  const rB = parseReview(textB);
  const shared = matchReviewFinding(rA.items, rB.items);
  if (shared) {
    const loc = shared.a.line ? `${shared.a.path}:${shared.a.line}` : shared.a.path!;
    return {
      topic: `Finding · ${clip(loc, 36)}`,
      compareHint: 'Same review finding — compare clarity, precision & actionability',
      hasFocus: true,
      sideA: findingSide(shared.a),
      sideB: findingSide(shared.b),
    };
  }
  const sameVerdict = Boolean(rA.verdict && rA.verdict === rB.verdict);
  if (!sameVerdict || !rA.takeaway || !rB.takeaway || rA.takeaway === rB.takeaway) return FULL_ONLY;
  return {
    topic: `Review summary · ${rA.verdict!.toUpperCase()}`,
    compareHint: 'Same verdict — compare takeaway clarity & conciseness',
    hasFocus: true,
    sideA: reviewSummarySide(textA),
    sideB: reviewSummarySide(textB),
  };
}

function verdictTone(verdict: string): SummaryTone {
  const lower = verdict.toLowerCase();
  if (lower.includes('pass') || lower.includes('approve') || lower === 'ok') return 'success';
  if (lower.includes('fail') || lower.includes('reject')) return 'danger';
  return 'info';
}

function defectList(obj?: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!obj) return [];
  const raw = [obj.defects, obj.issues, obj.findings].find(Array.isArray) as unknown[] | undefined;
  return (raw ?? []).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
}

function defectKey(d: Record<string, unknown>): string {
  return (strOf(d.id) || strOf(d.component) || strOf(d.category) || strOf(d.area)).toLowerCase();
}

function defectText(d: Record<string, unknown>): string {
  return strOf(d.summary) || strOf(d.description) || strOf(d.message) || strOf(d.title);
}

function matchDefectFinding(a?: Record<string, unknown>, b?: Record<string, unknown>): ArenaFocus | undefined {
  const byKeyB = new Map<string, Record<string, unknown>>();
  for (const d of defectList(b)) {
    const k = defectKey(d);
    if (k && !byKeyB.has(k)) byKeyB.set(k, d);
  }
  for (const dA of defectList(a)) {
    const k = defectKey(dA);
    const dB = k ? byKeyB.get(k) : undefined;
    if (!dB) continue;
    const tA = defectText(dA);
    const tB = defectText(dB);
    if (!tA || !tB || tA === tB) continue;
    const toSide = (d: Record<string, unknown>, t: string): FocusSide => ({
      badges: [strOf(d.severity), strOf(d.component) || strOf(d.category)]
        .filter(Boolean)
        .map((label) => ({ label, tone: 'neutral' as SummaryTone })),
      heading: strOf(d.title) || undefined,
      lead: clip(t, 360),
    });
    return {
      topic: `Finding · ${clip(k, 32)}`,
      compareHint: 'Same inspection finding — compare clarity, severity & actionability',
      hasFocus: true,
      sideA: toSide(dA, tA),
      sideB: toSide(dB, tB),
    };
  }
  return undefined;
}

function defectSide(obj?: Record<string, unknown>): FocusSide | undefined {
  if (!obj) return undefined;
  const items = defectList(obj);
  if (!items.length && typeof obj.verdict !== 'string') return undefined;
  const verdict = strOf(obj.verdict) || 'Inspection';
  return {
    badges: [{ label: verdict, tone: verdictTone(verdict) }, { label: `${items.length} finding${items.length === 1 ? '' : 's'}`, tone: 'neutral' }],
    lead: strOf(obj.summary) ? clip(strOf(obj.summary), 360) : undefined,
  };
}

function focusDefectJson(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus | undefined {
  const shared = matchDefectFinding(a, b);
  if (shared) return shared;
  const sideA = defectSide(a);
  const sideB = defectSide(b);
  if (!sideA && !sideB) return undefined;
  return {
    topic: 'Inspection summary',
    compareHint: 'Same inspection — compare verdict, findings & summary clarity',
    hasFocus: true,
    sideA,
    sideB,
  };
}

type MdSection = { title: string; norm: string; body: string };

function splitMarkdownSections(text: string): MdSection[] {
  const sections: MdSection[] = [];
  let curTitle: string | null = null;
  let curLines: string[] = [];
  let fenced = false;
  const flush = () => {
    if (curTitle === null) return;
    sections.push({ title: curTitle, norm: curTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), body: curLines.join('\n').trim() });
  };
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const m = !fenced ? /^#{1,3}\s+(.+?)\s*#*$/.exec(line) : null;
    if (m) {
      flush();
      curTitle = m[1]!.trim();
      curLines = [];
    } else if (curTitle !== null) {
      curLines.push(line);
    }
  }
  flush();
  return sections;
}

function clipParagraphs(md: string, maxChars = 480): string {
  const trimmed = md.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = trimmed.slice(0, maxChars).replace(/\s+\S*$/, '');
  return `${cut}…`;
}

type NewsStory = { key: string; title: string; summary: string; source: string };

function rawNewsItems(report?: Record<string, unknown>): unknown[] {
  if (!report) return [];
  const flat = Array.isArray(report.items) ? (report.items as unknown[]) : [];
  const sectioned = Array.isArray(report.sections)
    ? (report.sections as unknown[]).flatMap((sec) => {
        const items = sec && typeof sec === 'object' ? (sec as Record<string, unknown>).items : undefined;
        return Array.isArray(items) ? items : [];
      })
    : [];
  return [...flat, ...sectioned];
}

function newsStories(report?: Record<string, unknown>): NewsStory[] {
  const out: NewsStory[] = [];
  for (const raw of rawNewsItems(report)) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const title = strOf(it.title);
    const summary = strOf(it.whyItMatters) || strOf(it.summary) || strOf(it.why) || strOf(it.takeaway);
    const url = strOf(it.url).toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');
    const source = strOf(it.sourceName) || strOf(it.source);
    if (title && summary) out.push({ key: url || title.toLowerCase(), title, summary, source });
  }
  return out;
}

function focusNews(a?: Record<string, unknown>, b?: Record<string, unknown>): ArenaFocus {
  const sA = newsStories(a);
  const sB = newsStories(b);
  for (const itemA of sA) {
    const itemB = sB.find((x) => x.key === itemA.key || textDiffScore(x.title, itemA.title) < 0.6);
    if (!itemB || itemA.summary === itemB.summary) continue;
    const toSide = (s: NewsStory): FocusSide => ({
      heading: s.title,
      badges: s.source ? [{ label: s.source, tone: 'neutral' }] : undefined,
      lead: clip(s.summary, 340),
    });
    return {
      topic: `Story · ${clip(itemA.title, 34)}`,
      compareHint: 'Same news story — compare signal, framing & conciseness',
      hasFocus: true,
      sideA: toSide(itemA),
      sideB: toSide(itemB),
    };
  }
  const hA = strOf(a?.title) || strOf(a?.headline);
  const hB = strOf(b?.title) || strOf(b?.headline);
  const sumA = strOf(a?.summary);
  const sumB = strOf(b?.summary);
  if ((!sumA && !sumB) || (hA === hB && sumA === sumB)) return FULL_ONLY;
  return {
    topic: 'Digest summary',
    compareHint: 'Same digest — compare headline clarity & overview',
    hasFocus: true,
    sideA: { heading: hA || undefined, lead: clip(sumA || hA, 340) },
    sideB: { heading: hB || undefined, lead: clip(sumB || hB, 340) },
  };
}

function doctorOutcomeTone(outcome: string): SummaryTone {
  if (outcome === 'cleared' || outcome === 'healthy') return 'success';
  if (outcome === 'still_failing' || outcome === 'unhealthy') return 'danger';
  return 'warning';
}

function doctorResultSide(r: Record<string, unknown>): FocusSide {
  const outcome = strOf(r.outcome) || 'check';
  const rec = strOf(r.recommendation);
  return {
    heading: strOf(r.name) || strOf(r.subjectId) || 'Check',
    badges: [{ label: outcome.replace(/_/g, ' '), tone: doctorOutcomeTone(outcome) }],
    lead: strOf(r.summary) ? clip(strOf(r.summary), 300) : undefined,
    bullets: rec ? [{ label: 'Recommendation', text: clip(rec, 200) }] : undefined,
  };
}

function indexDoctorResults(report?: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
  if (!Array.isArray(report?.results)) return [];
  const entries: Array<[string, Record<string, unknown>]> = [];
  for (const raw of report.results as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = strOf(item.subjectId);
    if (id) entries.push([id, item]);
  }
  return entries;
}

function matchDoctorResult(a?: Record<string, unknown>, b?: Record<string, unknown>): ArenaFocus | undefined {
  const byIdB = new Map(indexDoctorResults(b));
  for (const [id, rA] of indexDoctorResults(a)) {
    const rB = byIdB.get(id);
    if (!rB || !strOf(rA.outcome) || strOf(rA.outcome) !== strOf(rB.outcome)) continue;
    const textA = `${strOf(rA.summary)} ${strOf(rA.recommendation)}`.trim();
    const textB = `${strOf(rB.summary)} ${strOf(rB.recommendation)}`.trim();
    if (!textA || !textB || textA === textB) continue;
    return {
      topic: `Diagnosis · ${clip(strOf(rA.name) || id, 34)}`,
      compareHint: 'Same health check — compare diagnosis clarity & recommended action',
      hasFocus: true,
      sideA: doctorResultSide(rA),
      sideB: doctorResultSide(rB),
    };
  }
  return undefined;
}

function focusDoctor(a?: Record<string, unknown>, b?: Record<string, unknown>): ArenaFocus {
  const shared = matchDoctorResult(a, b);
  if (shared) return shared;
  const statusA = strOf(a?.overallStatus);
  const statusB = strOf(b?.overallStatus);
  const sumA = strOf(a?.summary);
  const sumB = strOf(b?.summary);
  if (!statusA || statusA !== statusB || !sumA || !sumB || sumA === sumB) return FULL_ONLY;
  return {
    topic: `Checkup summary · ${statusA.toUpperCase()}`,
    compareHint: 'Same health status — compare executive summary clarity',
    hasFocus: true,
    sideA: { badges: [{ label: statusA, tone: doctorOutcomeTone(statusA) }], lead: clip(sumA, 360) },
    sideB: { badges: [{ label: statusB, tone: doctorOutcomeTone(statusB) }], lead: clip(sumB, 360) },
  };
}

function headingMatchScore(a: string, b: string): number {
  if (a === b) return 1;
  const wA = wordTokens(a);
  const wB = wordTokens(b);
  const shared = [...wA].filter((w) => wB.has(w)).length;
  const total = wA.size + wB.size - shared;
  return total > 0 ? shared / total : 0;
}

function focusSharedMarkdownSection(textA: string, textB: string): ArenaFocus | undefined {
  const sA = splitMarkdownSections(textA);
  const sB = splitMarkdownSections(textB);
  let best: { titleA: string; titleB: string; a: string; b: string; score: number } | undefined;
  for (const secA of sA) {
    if (!secA.body) continue;
    for (const secB of sB) {
      if (!secB.body || secA.body === secB.body) continue;
      const headSim = headingMatchScore(secA.norm, secB.norm);
      if (headSim < 0.4) continue;
      const diff = textDiffScore(secA.body, secB.body);
      if (diff <= 0.05) continue;
      const score = headSim * 0.65 + diff * 0.35;
      if (!best || score > best.score) best = { titleA: secA.title, titleB: secB.title, a: secA.body, b: secB.body, score };
    }
  }
  if (!best) return undefined;
  return {
    topic: `Same section · ${clip(best.titleA, 32)}`,
    compareHint: 'Same section — compare clarity, structure & conciseness',
    hasFocus: true,
    sideA: { heading: best.titleA, markdown: clipParagraphs(best.a, 440) },
    sideB: { heading: best.titleB, markdown: clipParagraphs(best.b, 440) },
  };
}

function focusMarkdown(textA: string, textB: string): ArenaFocus {
  if (Math.max(textA.length, textB.length) <= 520) return FULL_ONLY;
  const shared = focusSharedMarkdownSection(textA, textB);
  if (shared) return shared;
  const leadA = textA.split(/\n\s*\n/).map((p) => p.trim()).find(Boolean) ?? '';
  const leadB = textB.split(/\n\s*\n/).map((p) => p.trim()).find(Boolean) ?? '';
  if (!leadA || !leadB || leadA === leadB) return FULL_ONLY;
  return {
    topic: 'Opening takeaway',
    compareHint: 'Same prompt opening — compare directness, structure & clarity',
    hasFocus: true,
    sideA: { markdown: clipParagraphs(leadA, 440) },
    sideB: { markdown: clipParagraphs(leadB, 440) },
  };
}

function focusByKind(kind: string | null, textA: string, textB: string): ArenaFocus | undefined {
  if (kind === 'contract.spec') {
    const sA = parseSpec(textA);
    const sB = parseSpec(textB);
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
  if (artifactA.renderModality === 'html' || artifactB.renderModality === 'html' || artifactA.renderModality === 'a2ui' || artifactB.renderModality === 'a2ui') {
    return FULL_ONLY;
  }
  try {
    const textA = artifactA.content ?? '';
    const textB = artifactB.content ?? '';
    const kind = inferArtifactKind(textA, artifactA.artifactKind) ?? inferArtifactKind(textB, artifactB.artifactKind);
    return focusByKind(kind, textA, textB) ?? focusMarkdown(textA, textB);
  } catch {
    return FULL_ONLY;
  }
}
