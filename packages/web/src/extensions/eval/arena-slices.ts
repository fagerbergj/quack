import type { SealedArtifact } from '../../api.ts';
import { parseSpec, operations, type ContractSpec, type Json } from '../contracts/spec.ts';
import { parseReview } from '../review.ts';
import { JOB_META, jobTitle } from '../sleeper/meta.ts';
import type { BlindArtifact } from './api.ts';

export type SummaryTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';

export type FocusBullet = { label?: string; text: string; tone?: SummaryTone };

export type FocusSide = {
  heading?: string;
  badges?: Array<{ label: string; tone?: SummaryTone }>;
  lead?: string;
  markdown?: string;
  bullets?: FocusBullet[];
};

/** A single focused point of difference between Model A and Model B, or a full-card fallback. */
export type ArenaFocus = {
  topic?: string;
  hasFocus: boolean;
  sideA?: FocusSide;
  sideB?: FocusSide;
};

const SLEEPER_KINDS = new Set(Object.keys(JOB_META));
const CARD_ONLY_KINDS = new Set(['a2ui.surface', 'news.report', 'doctor.checkup', 'doctor.report', 'remarkable.transcript']);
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

/** Infers the owning Quack artifact kind when a BlindArtifact carries no explicit artifactKind. */
export function inferArtifactKind(content: string | null | undefined, explicitKind?: string | null): string | null {
  if (explicitKind?.trim()) return explicitKind.trim();
  const text = content ?? '';
  if (!text.trim()) return null;
  const obj = tryParseObject(text);
  if (obj) {
    if (typeof obj.kind === 'string' && SLEEPER_KINDS.has(obj.kind)) return 'sleeper.cards';
    if (parseSpec(text)) return 'contract.spec';
    if (typeof obj.title === 'string' && Array.isArray(obj.messages)) return 'a2ui.surface';
    if (typeof obj.headline === 'string' && Array.isArray(obj.sections)) return 'news.report';
    return null;
  }
  if (parseReview(text).verdict) return 'github.review';
  return null;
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

function restEndpointMap(spec: ContractSpec | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (spec?.kind !== 'rest' || typeof spec.document !== 'object' || spec.document === null) return map;
  for (const op of operations(spec.document as Json)) {
    const key = `${op.method} ${op.path}`;
    const desc = strOf(op.op.summary) || strOf(op.op.description) || 'Defined endpoint';
    map.set(key, desc);
  }
  return map;
}

function pickKeyedDiff(
  topicPrefix: string,
  mapA: Map<string, string>,
  mapB: Map<string, string>,
): ArenaFocus | undefined {
  const keys = [...new Set([...mapA.keys(), ...mapB.keys()])];
  let best: { key: string; a?: string; b?: string; score: number } | undefined;
  for (const key of keys) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    if ((a ?? '').trim() === (b ?? '').trim()) continue;
    const score = a && b ? textDiffScore(a, b) : 1.1;
    if (!best || score > best.score) best = { key, a, b, score };
  }
  if (!best) return undefined;
  return {
    topic: `${topicPrefix} · ${clip(best.key, 36)}`,
    hasFocus: true,
    sideA: { heading: best.key, lead: best.a ? clip(best.a, 320) : 'Not included in this spec.' },
    sideB: { heading: best.key, lead: best.b ? clip(best.b, 320) : 'Not included in this spec.' },
  };
}

function focusContract(a: ContractSpec | undefined, b: ContractSpec | undefined): ArenaFocus {
  const choicesA = new Map(safeChoices(a).map((c) => [c.key, c.decision]));
  const choicesB = new Map(safeChoices(b).map((c) => [c.key, c.decision]));
  const choiceDiff = pickKeyedDiff('Design choice', choicesA, choicesB);
  if (choiceDiff) return choiceDiff;

  const epDiff = pickKeyedDiff('Endpoint', restEndpointMap(a), restEndpointMap(b));
  if (epDiff) return epDiff;

  const pA = strOf((a?.intent as Record<string, unknown> | undefined)?.purpose);
  const pB = strOf((b?.intent as Record<string, unknown> | undefined)?.purpose);
  if (pA || pB) {
    return {
      topic: 'Spec purpose',
      hasFocus: true,
      sideA: { heading: strOf(a?.title) || 'Contract', lead: pA ? clip(pA, 320) : '(no purpose)' },
      sideB: { heading: strOf(b?.title) || 'Contract', lead: pB ? clip(pB, 320) : '(no purpose)' },
    };
  }
  return FULL_ONLY;
}

function sleeperStarterText(s: Record<string, unknown>): string {
  const name = strOf((s.player as Record<string, unknown> | undefined)?.name) || 'Starter';
  const action = strOf(s.action);
  const why = strOf(s.why);
  return `${name}${action && action !== 'keep' ? ` (${action})` : ''}${why ? ` — ${why}` : ''}`;
}

function sleeperSlotMap(card: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!card || !Array.isArray(card.starters)) return map;
  for (const raw of card.starters as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const slot = strOf(s.slot);
    if (slot) map.set(slot, sleeperStarterText(s));
  }
  return map;
}

function sleeperClaimText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const c = raw as Record<string, unknown>;
  const add = strOf((c.add as Record<string, unknown> | undefined)?.name);
  const drop = strOf((c.drop as Record<string, unknown> | undefined)?.name);
  const why = strOf(c.why);
  return `${add ? `Add ${add}` : 'Claim'}${drop ? ` / drop ${drop}` : ''}${why ? ` — ${why}` : ''}`;
}

function focusSleeperClaims(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus | undefined {
  const claimA = Array.isArray(a?.claims) ? a.claims.map(sleeperClaimText).find(Boolean) : undefined;
  const claimB = Array.isArray(b?.claims) ? b.claims.map(sleeperClaimText).find(Boolean) : undefined;
  if ((!claimA && !claimB) || claimA === claimB) return undefined;
  return {
    topic: 'Top waiver claim',
    hasFocus: true,
    sideA: { lead: claimA ? clip(claimA, 320) : 'No claim recommended.' },
    sideB: { lead: claimB ? clip(claimB, 320) : 'No claim recommended.' },
  };
}

function focusSleeper(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus {
  const slotDiff = pickKeyedDiff('Lineup call', sleeperSlotMap(a), sleeperSlotMap(b));
  if (slotDiff) return slotDiff;
  const claimDiff = focusSleeperClaims(a, b);
  if (claimDiff) return claimDiff;
  const sumA = strOf(a?.summary) || strOf(a?.note);
  const sumB = strOf(b?.summary) || strOf(b?.note);
  if (!sumA || !sumB || sumA === sumB) return FULL_ONLY;
  const kind = strOf(a?.kind) || strOf(b?.kind);
  const week = typeof a?.week === 'number' ? a.week : typeof b?.week === 'number' ? b.week : 0;
  return {
    topic: week > 0 ? jobTitle(kind, week, a ?? b) : 'Summary',
    hasFocus: true,
    sideA: { lead: clip(sumA, 320) },
    sideB: { lead: clip(sumB, 320) },
  };
}

function reviewSideSummary(text: string): FocusSide {
  const r = parseReview(text);
  const verdict = r.verdict?.toUpperCase() || 'REVIEW';
  const tone: SummaryTone = verdict.includes('APPROVE') ? 'success' : verdict.includes('REQUEST') ? 'danger' : 'info';
  const top = r.items.slice(0, 3).map((f) => ({
    label: [f.label, f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : ''].filter(Boolean).join(' · ') || undefined,
    text: clip(f.title, 140),
    tone: (f.label === 'blocking' ? 'danger' : f.label === 'suggestion' ? 'warning' : 'neutral') as SummaryTone,
  }));
  return {
    badges: [{ label: verdict, tone }, { label: `${r.items.length} finding${r.items.length === 1 ? '' : 's'}`, tone: 'neutral' }],
    lead: r.takeaway ? clip(r.takeaway, 260) : undefined,
    bullets: top,
  };
}

function verdictTone(verdict: string): SummaryTone {
  const lower = verdict.toLowerCase();
  if (lower.includes('pass') || lower.includes('approve') || lower === 'ok') return 'success';
  if (lower.includes('fail') || lower.includes('reject')) return 'danger';
  return 'info';
}

function defectBullet(d: Record<string, unknown>): FocusBullet {
  const label = [strOf(d.severity), strOf(d.category) || strOf(d.component)].filter(Boolean).join(' · ') || undefined;
  const text = clip(strOf(d.summary) || strOf(d.description) || strOf(d.message) || strOf(d.title), 140);
  return { label, text };
}

function defectSide(obj?: Record<string, unknown>): FocusSide | undefined {
  if (!obj) return undefined;
  const list = [obj.defects, obj.issues, obj.findings].find(Array.isArray) as unknown[] | undefined;
  if (!list && typeof obj.verdict !== 'string') return undefined;
  const verdict = strOf(obj.verdict) || 'Inspection';
  const items = (list ?? []).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
  return {
    badges: [{ label: verdict, tone: verdictTone(verdict) }, { label: `${items.length} finding${items.length === 1 ? '' : 's'}`, tone: 'neutral' }],
    lead: strOf(obj.summary) ? clip(strOf(obj.summary), 240) : undefined,
    bullets: items.slice(0, 3).map(defectBullet),
  };
}

function focusDefectJson(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): ArenaFocus | undefined {
  const sideA = defectSide(a);
  const sideB = defectSide(b);
  if (!sideA && !sideB) return undefined;
  return { topic: 'Inspection verdict', hasFocus: true, sideA, sideB };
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

function focusMarkdownParagraphs(textA: string, textB: string): ArenaFocus {
  const parasA = textA.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const parasB = textB.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const maxLen = Math.max(parasA.length, parasB.length);
  let firstDiff = -1;
  for (let i = 0; i < maxLen; i++) {
    if ((parasA[i] ?? '') !== (parasB[i] ?? '')) { firstDiff = i; break; }
  }
  if (firstDiff < 0) return FULL_ONLY;
  return {
    topic: 'Key difference',
    hasFocus: true,
    sideA: { markdown: parasA[firstDiff] ? clipParagraphs(parasA[firstDiff]!) : '_Not included._' },
    sideB: { markdown: parasB[firstDiff] ? clipParagraphs(parasB[firstDiff]!) : '_Not included._' },
  };
}

function focusMarkdown(textA: string, textB: string): ArenaFocus {
  if (Math.max(textA.length, textB.length) <= 520) return FULL_ONLY;
  const sA = splitMarkdownSections(textA);
  const sB = splitMarkdownSections(textB);
  if (sA.length > 0 && sB.length > 0) {
    const mapA = new Map(sA.map((s) => [s.title, s.body]));
    const mapB = new Map(sB.map((s) => [s.title, s.body]));
    let best: { title: string; a?: string; b?: string; score: number } | undefined;
    for (const sec of sA) {
      const matchB = sB.find((x) => x.norm === sec.norm);
      const bodyB = matchB?.body;
      const score = bodyB !== undefined ? textDiffScore(sec.body, bodyB) : 1.05;
      if (!best || score > best.score) best = { title: sec.title, a: sec.body, b: bodyB, score };
    }
    if (best && best.score > 0.05) {
      return {
        topic: clip(best.title, 40),
        hasFocus: true,
        sideA: { heading: best.title, markdown: best.a ? clipParagraphs(best.a) : '_Not covered._' },
        sideB: { heading: best.title, markdown: best.b ? clipParagraphs(best.b) : '_Not covered._' },
      };
    }
    const fallback = pickKeyedDiff('Section', mapA, mapB);
    if (fallback) return fallback;
  }
  return focusMarkdownParagraphs(textA, textB);
}

function focusByKind(kind: string | null, textA: string, textB: string): ArenaFocus | undefined {
  if (kind === 'contract.spec') {
    const sA = parseSpec(textA);
    const sB = parseSpec(textB);
    return sA || sB ? focusContract(sA, sB) : undefined;
  }
  if (kind === 'sleeper.cards') return focusSleeper(tryParseObject(textA), tryParseObject(textB));
  if (kind === 'github.review') {
    return {
      topic: 'Review verdict & findings',
      hasFocus: true,
      sideA: reviewSideSummary(textA),
      sideB: reviewSideSummary(textB),
    };
  }
  if (kind && CARD_ONLY_KINDS.has(kind)) return FULL_ONLY;
  return focusDefectJson(tryParseObject(textA), tryParseObject(textB));
}

/** Isolates one singular, easily identifiable difference between Model A and Model B for fast comparison. */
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
