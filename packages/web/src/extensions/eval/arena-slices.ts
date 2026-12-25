import type { SealedArtifact } from '../../api.ts';
import { parseSpec, operations, factText, type ContractSpec, type Json } from '../contracts/spec.ts';
import { parseReview } from '../review.ts';
import { JOB_META, jobTitle } from '../sleeper/meta.ts';
import type { BlindArtifact } from './api.ts';

export type SummaryTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';

export type GutCheckSummary = {
  headline: string;
  badges: Array<{ label: string; tone?: SummaryTone }>;
  lead?: string;
  bullets: Array<{ label?: string; text: string; tone?: SummaryTone }>;
};

export type ArenaSlice = {
  id: string;
  label: string;
  mode: 'card' | 'summary' | 'markdown';
  contentA?: string | null;
  contentB?: string | null;
  summaryA?: GutCheckSummary;
  summaryB?: GutCheckSummary;
};

export type SlicePlan = {
  slices: ArenaSlice[];
  defaultSliceId: string;
};

const SLEEPER_KINDS = new Set(Object.keys(JOB_META));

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

const clip = (text: string, max = 160): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const strOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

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

/** Builds a synthetic SealedArtifact so Quack's native extension card renderers can draw a blind Arena output. */
export function toSealedArtifact(
  content: string,
  explicitKind: string | null | undefined,
  sideId: string,
): SealedArtifact {
  const kind = inferArtifactKind(content, explicitKind) ?? 'output';
  return { kind, version: 1, hash: `arena-${sideId}`, content, sealedAt: 0 };
}

function safeChoices(spec: ContractSpec): Array<{ id: string; pointer: string; decision: string }> {
  if (!Array.isArray(spec.choices)) return [];
  const out: Array<{ id: string; pointer: string; decision: string }> = [];
  for (const raw of spec.choices as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    out.push({ id: strOf(c.id), pointer: strOf(c.pointer), decision: strOf(c.decision) });
  }
  return out;
}

function safeFactLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' || (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string')
      ? factText(item as string | { id: string; text: string })
      : ''))
    .filter(Boolean);
}

function contractSummaryBullets(
  spec: ContractSpec,
  choices: Array<{ id: string; pointer: string; decision: string }>,
): { bullets: GutCheckSummary['bullets']; endpointCount?: number } {
  if (spec.kind === 'rest' && typeof spec.document === 'object' && spec.document !== null) {
    const ops = operations(spec.document as Json);
    return {
      endpointCount: ops.length,
      bullets: ops.slice(0, 6).map((op) => ({
        label: `${op.method} ${op.path}`,
        text: clip(strOf(op.op.summary) || strOf(op.op.description) || 'Endpoint', 110),
      })),
    };
  }
  return {
    bullets: choices.slice(0, 5).map((c) => ({ label: c.pointer || c.id || 'Choice', text: clip(c.decision, 120) })),
  };
}

function summarizeContract(spec: ContractSpec): GutCheckSummary {
  const choices = safeChoices(spec);
  const { bullets, endpointCount } = contractSummaryBullets(spec, choices);
  const badges: GutCheckSummary['badges'] = [{ label: spec.kind.toUpperCase(), tone: 'info' }];
  if (endpointCount !== undefined) badges.push({ label: `${endpointCount} endpoint${endpointCount === 1 ? '' : 's'}`, tone: 'neutral' });
  badges.push({ label: `${choices.length} choice${choices.length === 1 ? '' : 's'}`, tone: 'neutral' });
  const breaking = Array.isArray(spec.compatibility?.breaking) ? spec.compatibility.breaking.length : 0;
  if (breaking > 0) badges.push({ label: `${breaking} breaking`, tone: 'warning' });
  const purpose = strOf((spec.intent as Record<string, unknown> | undefined)?.purpose);
  return {
    headline: strOf(spec.title) || 'Contract spec',
    badges,
    lead: purpose ? clip(purpose, 220) : undefined,
    bullets,
  };
}

function contractSurfaceMarkdown(spec: ContractSpec): string {
  if (spec.kind === 'rest' && typeof spec.document === 'object' && spec.document !== null) {
    const ops = operations(spec.document as Json);
    if (!ops.length) return '_No endpoints defined._';
    return ops.map((op) => {
      const summary = strOf(op.op.summary) || strOf(op.op.description);
      return `- \`${op.method} ${op.path}\`${summary ? ` — ${summary}` : ''}`;
    }).join('\n');
  }
  if (spec.kind === 'typescript' && typeof spec.document === 'string') {
    return `\`\`\`ts\n${spec.document.slice(0, 2400)}\n\`\`\``;
  }
  const keys = typeof spec.document === 'object' && spec.document !== null ? Object.keys(spec.document as Json) : [];
  return keys.length ? keys.map((k) => `- \`${k}\``).join('\n') : '_Empty schema document._';
}

function contractChoicesMarkdown(spec: ContractSpec): string {
  const choices = safeChoices(spec);
  if (!choices.length) return '_No explicit design choices recorded._';
  return choices.map((c) => `- **${c.pointer || c.id || 'Choice'}**: ${c.decision}`).join('\n');
}

function contractIntentMarkdown(spec: ContractSpec): string {
  const intent = spec.intent as Record<string, unknown> | undefined;
  const parts: string[] = [];
  const purpose = strOf(intent?.purpose);
  const guarantees = safeFactLines(intent?.guarantees);
  const nonGoals = safeFactLines(intent?.nonGoals);
  if (purpose) parts.push(`**Purpose**\n\n${purpose}`);
  if (guarantees.length) parts.push(`**Guarantees**\n\n${guarantees.map((g) => `- ${g}`).join('\n')}`);
  if (nonGoals.length) parts.push(`**Non-goals**\n\n${nonGoals.map((g) => `- ${g}`).join('\n')}`);
  return parts.join('\n\n') || '_No intent section._';
}

function buildContractSlices(a: ContractSpec | undefined, b: ContractSpec | undefined): SlicePlan {
  const slices: ArenaSlice[] = [
    {
      id: 'gut-check',
      label: 'Gut Check',
      mode: 'summary',
      summaryA: a ? summarizeContract(a) : undefined,
      summaryB: b ? summarizeContract(b) : undefined,
    },
    {
      id: 'surface',
      label: a?.kind === 'rest' || b?.kind === 'rest' ? 'Endpoints' : 'Surface',
      mode: 'markdown',
      contentA: a ? contractSurfaceMarkdown(a) : null,
      contentB: b ? contractSurfaceMarkdown(b) : null,
    },
    {
      id: 'choices',
      label: 'Choices',
      mode: 'markdown',
      contentA: a ? contractChoicesMarkdown(a) : null,
      contentB: b ? contractChoicesMarkdown(b) : null,
    },
    {
      id: 'intent',
      label: 'Intent',
      mode: 'markdown',
      contentA: a ? contractIntentMarkdown(a) : null,
      contentB: b ? contractIntentMarkdown(b) : null,
    },
    { id: 'full', label: 'Full Card', mode: 'card' },
  ];
  return { slices, defaultSliceId: 'gut-check' };
}

function sleeperBullets(card: Record<string, unknown>): GutCheckSummary['bullets'] {
  const bullets: GutCheckSummary['bullets'] = [];
  const starters = Array.isArray(card.starters) ? (card.starters as Array<Record<string, unknown>>) : [];
  for (const s of starters.filter((x) => x.action && x.action !== 'keep').slice(0, 5)) {
    const player = (s.player as Record<string, unknown> | undefined)?.name;
    bullets.push({ label: `${strOf(s.slot)} · ${strOf(s.action)}`, text: clip(`${strOf(player)}${s.why ? ` — ${strOf(s.why)}` : ''}`, 120), tone: 'warning' });
  }
  const claims = Array.isArray(card.claims) ? (card.claims as Array<Record<string, unknown>>) : [];
  for (const c of claims.slice(0, 5)) {
    const add = (c.add as Record<string, unknown> | undefined)?.name;
    const drop = (c.drop as Record<string, unknown> | undefined)?.name;
    bullets.push({ label: strOf(add) || 'Claim', text: clip(`${drop ? `Drop ${strOf(drop)} · ` : ''}${strOf(c.why)}`, 120) });
  }
  const alerts = Array.isArray(card.alerts) ? (card.alerts as Array<Record<string, unknown>>) : [];
  for (const al of alerts.slice(0, 5)) {
    bullets.push({ label: strOf(al.player) || strOf(al.kind), text: clip(strOf(al.note) || strOf(al.why), 120) });
  }
  return bullets;
}

function summarizeSleeper(card: Record<string, unknown>): GutCheckSummary {
  const kind = strOf(card.kind);
  const week = typeof card.week === 'number' ? card.week : 0;
  const headline = week > 0 ? jobTitle(kind, week, card) : kind || 'Sleeper card';
  const badges: GutCheckSummary['badges'] = [];
  if (typeof card.projected === 'number') badges.push({ label: `${card.projected.toFixed(1)} proj`, tone: 'info' });
  if (Array.isArray(card.starters)) {
    const swaps = (card.starters as Array<Record<string, unknown>>).filter((s) => s.action && s.action !== 'keep').length;
    badges.push({ label: swaps ? `${swaps} swap${swaps === 1 ? '' : 's'}` : 'No swaps', tone: swaps ? 'accent' : 'neutral' });
  }
  if (Array.isArray(card.claims)) badges.push({ label: `${card.claims.length} claim${card.claims.length === 1 ? '' : 's'}`, tone: 'accent' });
  const lead = strOf(card.summary) || strOf(card.note) || undefined;
  return { headline, badges, lead: lead ? clip(lead, 220) : undefined, bullets: sleeperBullets(card) };
}

function summarizeReview(text: string): GutCheckSummary {
  const r = parseReview(text);
  const verdict = r.verdict?.toUpperCase() || 'REVIEW';
  const tone: SummaryTone = verdict.includes('APPROVE') ? 'success' : verdict.includes('REQUEST') ? 'danger' : 'info';
  const badges: GutCheckSummary['badges'] = [
    { label: verdict, tone },
    { label: `${r.items.length} finding${r.items.length === 1 ? '' : 's'}`, tone: 'neutral' },
  ];
  if (r.verified.length) badges.push({ label: `${r.verified.length} verified`, tone: 'success' });
  const bullets = r.items.slice(0, 6).map((f) => ({
    label: [f.label, f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : ''].filter(Boolean).join(' · ') || undefined,
    text: clip(f.title, 130),
    tone: (f.label === 'blocking' ? 'danger' : f.label === 'suggestion' ? 'warning' : 'neutral') as SummaryTone,
  }));
  return { headline: 'Code Review', badges, lead: r.takeaway ? clip(r.takeaway, 220) : undefined, bullets };
}

function summarizeDefectJson(obj: Record<string, unknown>): GutCheckSummary | undefined {
  const list = Array.isArray(obj.defects) ? obj.defects : Array.isArray(obj.issues) ? obj.issues : Array.isArray(obj.findings) ? obj.findings : undefined;
  if (!list && typeof obj.verdict !== 'string') return undefined;
  const verdict = strOf(obj.verdict) || 'Inspection';
  const lower = verdict.toLowerCase();
  const tone: SummaryTone = lower.includes('pass') || lower.includes('approve') || lower === 'ok' ? 'success' : lower.includes('fail') || lower.includes('reject') ? 'danger' : 'info';
  const items = (list ?? []).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
  const badges: GutCheckSummary['badges'] = [{ label: verdict, tone }, { label: `${items.length} finding${items.length === 1 ? '' : 's'}`, tone: 'neutral' }];
  const bullets = items.slice(0, 6).map((d) => ({
    label: [strOf(d.severity), strOf(d.category) || strOf(d.area) || strOf(d.component)].filter(Boolean).join(' · ') || undefined,
    text: clip(strOf(d.summary) || strOf(d.description) || strOf(d.message) || strOf(d.title) || JSON.stringify(d), 140),
    tone: (strOf(d.severity).toLowerCase() === 'critical' || strOf(d.severity).toLowerCase() === 'high' ? 'danger' : 'neutral') as SummaryTone,
  }));
  return { headline: 'UI / Inspection Report', badges, lead: strOf(obj.summary) ? clip(strOf(obj.summary), 220) : undefined, bullets };
}

type MdSection = { title: string; norm: string; body: string };

function splitMarkdownSections(text: string): { lead: string; sections: MdSection[] } {
  const lines = text.split('\n');
  const leadLines: string[] = [];
  const sections: MdSection[] = [];
  let curTitle: string | null = null;
  let curLines: string[] = [];
  let fenced = false;
  const flush = () => {
    if (curTitle === null) return;
    sections.push({ title: curTitle, norm: curTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), body: curLines.join('\n').trim() });
  };
  for (const line of lines) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const m = !fenced ? /^#{1,3}\s+(.+?)\s*#*$/.exec(line) : null;
    if (m) {
      flush();
      curTitle = m[1]!.trim();
      curLines = [];
    } else if (curTitle === null) {
      leadLines.push(line);
    } else {
      curLines.push(line);
    }
  }
  flush();
  return { lead: leadLines.join('\n').trim(), sections };
}

function summarizeMarkdown(text: string, parsed: { lead: string; sections: MdSection[] }): GutCheckSummary {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const badges: GutCheckSummary['badges'] = [{ label: `${words}w`, tone: 'neutral' }];
  if (parsed.sections.length) badges.push({ label: `${parsed.sections.length} section${parsed.sections.length === 1 ? '' : 's'}`, tone: 'info' });
  const firstPara = (parsed.lead || parsed.sections[0]?.body || text).split(/\n\s*\n/).find((p) => p.trim()) ?? '';
  const bullets = parsed.sections.slice(0, 6).map((s) => ({
    label: clip(s.title, 44),
    text: clip(s.body.split('\n').find((l) => l.trim()) ?? '(empty)', 110),
  }));
  return { headline: parsed.sections[0]?.title ? clip(parsed.sections[0].title, 64) : 'Response', badges, lead: clip(firstPara, 220), bullets };
}

function matchSectionB(sA: MdSection | undefined, sectionsB: MdSection[], usedB: Set<number>, idx: number): MdSection | undefined {
  const byTitle = sA ? sectionsB.findIndex((s, i) => !usedB.has(i) && s.norm === sA.norm) : -1;
  const pick = byTitle >= 0 ? byTitle : !usedB.has(idx) && sectionsB[idx] ? idx : -1;
  if (pick < 0) return undefined;
  usedB.add(pick);
  return sectionsB[pick];
}

function buildMarkdownSlices(textA: string, textB: string): SlicePlan {
  const pA = splitMarkdownSections(textA);
  const pB = splitMarkdownSections(textB);
  const isLong = Math.max(textA.length, textB.length) > 650 || Math.max(pA.sections.length, pB.sections.length) >= 2;
  if (!isLong) return { slices: [{ id: 'full', label: 'Full Card', mode: 'card' }], defaultSliceId: 'full' };

  const slices: ArenaSlice[] = [{
    id: 'gut-check',
    label: 'Gut Check',
    mode: 'summary',
    summaryA: summarizeMarkdown(textA, pA),
    summaryB: summarizeMarkdown(textB, pB),
  }];

  const usedB = new Set<number>();
  const maxSlices = Math.min(5, Math.max(pA.sections.length, pB.sections.length));
  for (let i = 0; i < maxSlices; i++) {
    const sA = pA.sections[i];
    const sB = matchSectionB(sA, pB.sections, usedB, i);
    if (!sA && !sB) continue;
    slices.push({
      id: `sec-${i}`,
      label: clip(sA?.title ?? sB?.title ?? `Section ${i + 1}`, 24),
      mode: 'markdown',
      contentA: sA ? `### ${sA.title}\n\n${sA.body}` : '_Section not present in Model A._',
      contentB: sB ? `### ${sB.title}\n\n${sB.body}` : '_Section not present in Model B._',
    });
  }
  slices.push({ id: 'full', label: 'Full Card', mode: 'card' });
  return { slices, defaultSliceId: 'gut-check' };
}

function buildSleeperSlices(textA: string, textB: string): SlicePlan | undefined {
  const oA = tryParseObject(textA);
  const oB = tryParseObject(textB);
  if (!oA && !oB) return undefined;
  return {
    slices: [
      { id: 'full', label: 'Full Card', mode: 'card' },
      { id: 'gut-check', label: 'Gut Check', mode: 'summary', summaryA: oA ? summarizeSleeper(oA) : undefined, summaryB: oB ? summarizeSleeper(oB) : undefined },
    ],
    defaultSliceId: 'full',
  };
}

function buildDefectSlices(textA: string, textB: string): SlicePlan | undefined {
  const oA = tryParseObject(textA);
  const oB = tryParseObject(textB);
  const dA = oA ? summarizeDefectJson(oA) : undefined;
  const dB = oB ? summarizeDefectJson(oB) : undefined;
  if (!dA && !dB) return undefined;
  return {
    slices: [
      { id: 'gut-check', label: 'Gut Check', mode: 'summary', summaryA: dA, summaryB: dB },
      { id: 'full', label: 'Full Card', mode: 'card' },
    ],
    defaultSliceId: 'gut-check',
  };
}

const FULL_CARD_PLAN: SlicePlan = { slices: [{ id: 'full', label: 'Full Card', mode: 'card' }], defaultSliceId: 'full' };
const CARD_ONLY_KINDS = new Set(['a2ui.surface', 'news.report', 'doctor.checkup', 'doctor.report', 'remarkable.transcript']);

function tryStructuredSlices(kind: string | null, textA: string, textB: string): SlicePlan | undefined {
  if (kind === 'contract.spec') {
    const sA = parseSpec(textA);
    const sB = parseSpec(textB);
    return sA || sB ? buildContractSlices(sA, sB) : undefined;
  }
  if (kind === 'sleeper.cards') return buildSleeperSlices(textA, textB);
  if (kind === 'github.review') {
    return {
      slices: [
        { id: 'gut-check', label: 'Gut Check', mode: 'summary', summaryA: summarizeReview(textA), summaryB: summarizeReview(textB) },
        { id: 'full', label: 'Full Card', mode: 'card' },
      ],
      defaultSliceId: 'gut-check',
    };
  }
  if (kind && CARD_ONLY_KINDS.has(kind)) return FULL_CARD_PLAN;
  return buildDefectSlices(textA, textB);
}

/** Builds a synced slice plan (Gut Check → aligned section/item slices → Full Card) for an Arena pair. */
export function buildArenaSlicePlan(artifactA: BlindArtifact, artifactB: BlindArtifact): SlicePlan {
  if (artifactA.renderModality === 'html' || artifactB.renderModality === 'html' || artifactA.renderModality === 'a2ui' || artifactB.renderModality === 'a2ui') {
    return { slices: [{ id: 'full', label: 'Preview', mode: 'card' }], defaultSliceId: 'full' };
  }
  try {
    const textA = artifactA.content ?? '';
    const textB = artifactB.content ?? '';
    const kind = inferArtifactKind(textA, artifactA.artifactKind) ?? inferArtifactKind(textB, artifactB.artifactKind);
    return tryStructuredSlices(kind, textA, textB) ?? buildMarkdownSlices(textA, textB);
  } catch {
    return FULL_CARD_PLAN;
  }
}
