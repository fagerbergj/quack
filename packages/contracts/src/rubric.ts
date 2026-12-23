import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import ts from 'typescript-compiler';
import { registerSelector, registerSplitter, type Chunk, type CodeResult, type Declaration, type Evidence, factsOf, type Inputs, type SplitDecl, type Rubric } from '@quack/judge';
import { Approvals, Artifacts, sealedVersions, type Approval, type ArtifactsView, type RecordedSession, type SealedArtifact } from '@quack/sdk';
import { approvedSpec } from './approval.ts';
import type { Definition } from './definitions.ts';
import { kinds } from './kinds.ts';
import { exportsOf } from './typescript-rules.ts';
import { safeClaims, unnamedBreaks } from './breaks.ts';
import { FACT_LIMIT, type Fact } from './facts.ts';
import { CONTRACT_KIND, parseSpec, type ContractSpec, type Intent } from './spec.ts';

const slug = (heading: string) => heading.trim().toLowerCase();
/** Each guide rule's text by its anchor (a ### heading), up to the next heading. */
export const guideRules = (skill: string) => new Map([...skill.matchAll(/^###\s+(.+)\n([\s\S]*?)(?=^##|(?![\s\S]))/gm)].map((m) => [slug(m[1]), m[2].trim()]));
export const guideAnchors = (skill: string) => new Set(guideRules(skill).keys());

// A JSON pointer resolves when every segment names a key or index on the way down.
function pointerResolves(doc: unknown, pointer: string): boolean {
  if (pointer === '') return true;
  // A TypeScript document is source text; its pointer is "/" plus the name of an export.
  if (typeof doc === 'string') return exportsOf(ts.createSourceFile('contract.d.ts', doc, ts.ScriptTarget.ES2022, true)).some((e) => `/${e.name}` === pointer);
  let at: unknown = doc;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return false;
    at = (at as Record<string, unknown>)[key];
  }
  return true;
}

// A choice's pointer names the part of the document it decides; one into nothing decides nothing. Its whys are the writer's own account.
const strayPointers = (spec: ContractSpec) => spec.choices.filter((c) => !pointerResolves(spec.document, c.pointer)).map((c) => `${c.id}: pointer \`${c.pointer}\` is not in the document`);

type SpecState = { unresolved: string[]; breaking: Array<{ id: string; text: string; operation?: string; path?: string }>; expected: number; version: number; compatibility?: ContractSpec['compatibility']; baseline?: ContractSpec['baseline']; approved?: number };

/** What the judge reads beside the spec: the session's artifacts and approvals. */
type World = { kinds: NonNullable<ArtifactsView>['kinds']; approvals: Record<string, Approval> };

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (name: string) => new RegExp(`(?<![\\w$])${escRe(name)}(?![\\w$])`);
const textOf = (d: Definition) => (typeof d.definition === 'string' ? d.definition : JSON.stringify(d.definition));

/** `label` is a fact's id; `at` is where the entry sits, naming an item when it has no id. */
type Entry = { label?: string; at: string; text: string };
type IntentList = 'consumers' | 'guarantees' | 'nonGoals';
// An entry is matched as one fact; a pre-v7 string entry over the fact limit holds several, so each of its sentences is matched alone.
function entriesOf(intent: Partial<Intent>, lists: IntentList[]): Entry[] {
  return lists.flatMap((list) => (intent[list] ?? []).flatMap((f: Fact, i): Entry[] => {
    if (typeof f !== 'string') return [{ label: f.id, at: `${list}[${i}]`, text: f.text }];
    const parts = f.length <= FACT_LIMIT ? [f] : f.split(/(?<=[.;])\s+(?=[A-Z`"(])/);
    return parts.map((text, n) => ({ at: parts.length > 1 ? `${list}[${i}].${n + 1}` : `${list}[${i}]`, text }));
  }));
}

const STOP = new Set([
  'that', 'this', 'with', 'from', 'have', 'which', 'what', 'when', 'will', 'does', 'into', 'also', 'than', 'then', 'there', 'their',
  'each', 'only', 'more', 'over', 'such', 'both', 'been', 'they', 'them', 'where', 'while', 'about', 'after', 'before', 'never', 'other',
  'same', 'must', 'every', 'none', 'unless', 'through', 'string', 'number', 'boolean', 'type', 'export', 'readonly', 'true', 'false',
  'null', 'undefined', 'description', 'properties', 'required', 'object', 'array', 'items',
  'the', 'and', 'for', 'not', 'are', 'but', 'all', 'any', 'can', 'has', 'was', 'one', 'our', 'out', 'its', 'may', 'via', 'use', 'per', 'non',
]);
const ID_STOP = new Set(['components', 'schemas', 'responses', 'parameters', 'headers', 'requestbodies', 'defs', 'definitions', 'properties', 'choice', 'paths', 'webhooks', 'api', 'rest']);
const termRe = /[a-z][a-z0-9]{2,}|[1-5]\d{2}/g;
// Whole identifiers, their camelCase parts, and 3-digit HTTP status codes all count; a plural meets its singular.
const termsOf = (s: string) => new Set([...(s.toLowerCase().match(termRe) ?? []), ...(s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(termRe) ?? [])].filter((w) => !STOP.has(w)).map((w) => w.replace(/(?<!s)s$/, '')));
const idTermsOf = (s: string) => new Set([...termsOf(s)].filter((t) => !ID_STOP.has(t)));

// A guarantee's group key: its fact id, or for a grandfathered string its first words and a hash of its text, which an insert does not move.
const guaranteeKey = (e: Entry) => e.label ?? `${e.text.split(/\s+/).slice(0, 6).join(' ')} #${createHash('sha256').update(e.text).digest('hex').slice(0, 6)}`;

/** A part of the spec a guarantee may hold in: a definition, the rest of the document, or a decided choice. */
type Part = { id: string; name?: string; pointer?: string; isOp?: boolean; idTerms: Set<string>; text: string; evidence: unknown; root?: true };
type ResolvedPart = { id: string; pointer: string; evidence: unknown };

const MAX_RESOLVED_REFS = 32;

function collectLocalRefs(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value !== 'object' || value === null) return out;
  const ref = (value as { $ref?: unknown }).$ref;
  if (typeof ref === 'string' && ref.startsWith('#/')) out.add(ref.slice(1));
  for (const child of Object.values(value)) collectLocalRefs(child, out);
  return out;
}

function resolveDef(ptr: string, byPointer: Map<string, Definition>): Definition | undefined {
  const exact = byPointer.get(ptr);
  if (exact) return exact;
  for (const [k, def] of byPointer) if (ptr.startsWith(`${k}/`)) return def;
  return undefined;
}

function refClosure(seeds: Array<{ pointer?: string; evidence: unknown }>, byPointer: Map<string, Definition>, limit = MAX_RESOLVED_REFS): ResolvedPart[] {
  const seen = new Set(seeds.map((s) => s.pointer).filter((p): p is string => !!p));
  const queue: unknown[] = seeds.map((s) => s.evidence);
  const resolved: ResolvedPart[] = [];
  while (queue.length && resolved.length < limit) {
    for (const ptr of collectLocalRefs(queue.shift())) {
      const def = resolveDef(ptr, byPointer);
      const key = def?.pointer ?? ptr;
      if (!def || seen.has(key)) continue;
      seen.add(key);
      resolved.push({ id: def.id, pointer: key, evidence: def.definition });
      queue.push(def.definition);
      if (resolved.length >= limit) break;
    }
  }
  return resolved;
}

function opTitleText(def: unknown): string {
  if (typeof def !== 'object' || def === null) return '';
  const out: string[] = [];
  for (const v of [def, ...Object.values(def)]) {
    if (typeof v !== 'object' || v === null) continue;
    const o = v as { operationId?: unknown; summary?: unknown };
    if (typeof o.operationId === 'string') out.push(o.operationId);
    if (typeof o.summary === 'string') out.push(o.summary);
  }
  return out.join(' ');
}

// The parts a guarantee is checked against, best first: exact id/name mentions, then identity-term matches, then body overlap.
// Components already reachable via $ref from a selected part do not consume top slots; the root is always kept.
function partsFor(entry: Entry, parts: Part[], byPointer: Map<string, Definition>, top: number, minShared: number): Array<{ id: string; evidence: unknown }> {
  const terms = termsOf(`${entry.label ?? ''} ${entry.text}`);
  const scored = parts.map((p, i) => {
    const idShared = [...p.idTerms].filter((t) => terms.has(t)).length;
    const shared = [...termsOf(p.text)].filter((t) => terms.has(t)).length;
    const exact = (mentions(p.id).test(entry.text) ? 2000 : 0) + (p.name && mentions(p.name).test(entry.text) ? 1000 : 0);
    const idPrecision = idShared / Math.max(1, p.idTerms.size);
    return { p, i, rank: idShared * 10 + shared, s: exact + idShared * 10 + Math.round(idPrecision * 5) + shared };
  });
  const ranked = [...scored].sort((a, b) => b.s - a.s || Number(!!b.p.isOp) - Number(!!a.p.isOp) || a.i - b.i);
  const kept = ranked.filter((x) => x.s >= minShared);
  const picked: typeof scored = [];
  const covered = new Set<string>();
  for (const x of kept.length ? kept : ranked) {
    if (picked.length >= top) break;
    if (x.p.pointer && covered.has(x.p.pointer)) continue;
    picked.push(x);
    if (x.p.pointer) covered.add(x.p.pointer);
    for (const r of refClosure([x.p], byPointer)) covered.add(r.pointer);
  }
  const root = scored.find((x) => x.p.root);
  const base = (root && !picked.includes(root) ? [...picked, root] : picked).sort((a, b) => b.rank - a.rank).map((x) => x.p);
  return [...base, ...refClosure(base, byPointer)];
}

// The definitions, the rest of the document and the decided choices: a guarantee the code cannot show, such as layering or a
// budget the judge measures, is carried by the choice that decides it.
function partsOf(spec: Pick<ContractSpec, 'document' | 'choices'>, kind: ContractSpec['kind']): { parts: Part[]; byPointer: Map<string, Definition> } {
  const defs = kinds[kind].definitions(spec.document).filter((d) => /[\p{L}\p{N}]/u.test(textOf(d)));
  const byPointer = new Map(defs.filter((d) => d.pointer).map((d) => [d.pointer!, d]));
  const choices = (spec.choices ?? []).map((c): Part => {
    const evidence = { decision: c.decision, why: c.why.map((w) => w.text) };
    return { id: `choice ${c.id}`, idTerms: idTermsOf(c.id), text: JSON.stringify(evidence), evidence };
  });
  // The root goes with every promise, so its examples, which make nothing hold, stay out of the evidence.
  const shown = (d: Definition) => (d.rest && typeof d.definition === 'object' && d.definition !== null ? { ...d.definition, examples: undefined } : d.definition);
  const defParts = defs.map((d): Part => {
    const isOp = Boolean(d.pointer?.startsWith('/paths/') || d.pointer?.startsWith('/webhooks/'));
    const refText = refClosure([{ pointer: d.pointer, evidence: d.definition }], byPointer, 12).map((r) => `${r.id}\n${typeof r.evidence === 'string' ? r.evidence : JSON.stringify(r.evidence)}`).join('\n');
    const idSource = isOp ? `${d.id} ${opTitleText(d.definition)}` : d.id;
    return { id: d.id, name: d.name, pointer: d.pointer, isOp, idTerms: idTermsOf(idSource), text: `${d.id}\n${textOf(d)}${refText ? `\n${refText}` : ''}`, evidence: shown(d), ...(d.rest && { root: true as const }) };
  });
  return { parts: [...defParts, ...choices], byPointer };
}

// One item per promise; its evidence is the parts that may make it hold plus their local $ref closure,
// most relevant first, so one judge-model question per promise reads them together.
function promiseItems(inputs: Inputs, o: SplitDecl, promisesOf: (intent: Partial<Intent> & { purpose: string }) => Entry[]): Chunk[] {
  const [specInput, kindInput] = [o.from].flat();
  const spec = JSON.parse(inputs[specInput]) as Pick<ContractSpec, 'intent' | 'document' | 'choices'>;
  const { parts, byPointer } = partsOf(spec, inputs[kindInput] as ContractSpec['kind']);
  return promisesOf(spec.intent).map((g) => {
    const evidence = partsFor(g, parts, byPointer, o.top ?? 8, o.minShared ?? 2).map((p) => ({ part: p.id, text: p.evidence }));
    return { id: guaranteeKey(g), text: g.text, meta: { evidence } };
  });
}
registerSelector('contract.evidence', (_i, c) => JSON.stringify((c.meta as { evidence: unknown[] }).evidence));

// A grandfathered guarantee over the fact limit holds several facts, and no one part may give them all: each sentence is a guarantee.
// With none, the check has no items and counts toward neither side.
registerSplitter('contract.guarantees', (inputs, o) => promiseItems(inputs, o, (intent) => entriesOf(intent, ['guarantees'])));

// The named texts the judge reads: the facts code found, the spec and its kind.
async function inputsIn(sealed: SealedArtifact, w: World): Promise<Inputs> {
  const spec = parseSpec(sealed.content) as ContractSpec;
  const kind = kinds[spec.kind];
  // A revision of a failing attempt is a new sealed version but the same spec version; only passed ones can be proposed, so only they count.
  const cleared = sealedVersions(w, CONTRACT_KIND).slice(0, sealed.version - 1).filter((v) => (v.verdict as { passed?: boolean } | null)?.passed);
  // Breaks are against the approved spec only: a rejected draft is not a baseline, and shipped code has no earlier spec to diff.
  const base = approvedSpec(w.kinds, w.approvals, sealed.version);
  const prev = base && (parseSpec(base.content) as ContractSpec);
  const breaking = prev ? await kind.diff(prev.document, spec.document) : [];
  const { intent, choices, document, version, compatibility, baseline } = spec;
  const facts = { unresolved: strayPointers(spec), breaking: breaking.map(({ id, text, operation, path }) => ({ id, text, operation, path })), expected: cleared.length + 1, version, compatibility, baseline, approved: prev?.version };
  return {
    facts: JSON.stringify(facts),
    spec: JSON.stringify({ intent, choices, document }),
    kind: spec.kind,
  };
}

export const contractDeclaration: Declaration = {
  scopes: {
    facts: { split: { name: 'whole', from: 'facts' }, piece: 'facts' },
    // One item per guarantee; the evidence is the top parts it may hold in, plus the root and local $ref closure.
    guarantee: { split: { name: 'contract.guarantees', from: ['spec', 'kind'], top: 8, minShared: 2 }, piece: 'guarantee', context: { evidence: { name: 'contract.evidence' } } },
  },
  checks: {
    // Share with threshold 1 checks every guarantee in one pass and reports fractional score while still requiring 100% to pass.
    meets_intent: { scope: 'guarantee', aggregate: { name: 'share', pass: ['yes'] }, decisionModel: false, question: { type: 'bool', instructions: 'Does the evidence shown make this guarantee hold, through a field, type, operation, header, status code or schema rule it defines, or a behaviour its own text states?' } },
  },
};

/** What the checks read: the pointers that do not resolve, the breaking changes since the approved version, and the spec. */
export function specInputs() {
  return async (api: ToolExecutionApi, sealed: SealedArtifact, ctx: Context): Promise<Inputs> => {
    return inputsIn(sealed, {
      kinds: (await api.snapshot(Artifacts, api.conversationId, ctx))?.kinds ?? {},
      approvals: (await api.snapshot(Approvals, api.conversationId, ctx))?.items ?? {},
    });
  };
}

/** The same inputs from a recording, as the session stood when the spec was sealed: later versions and approvals did not exist yet. */
export async function recordedSpecInputs(session: RecordedSession, content: string): Promise<Inputs> {
  const sealed = session.artifacts[CONTRACT_KIND]?.findLast((v) => v.content === content);
  if (!sealed) throw new Error('the spec is not a version this session sealed, so what stood when it was judged is unknown');
  const kinds = Object.fromEntries(Object.entries(session.artifacts).map(([k, vs]) => [k, { versions: vs.filter((v) => v.sealedAt <= sealed.sealedAt) }]));
  const all = (session.docs['quack.approvals']?.items ?? {}) as unknown as Record<string, Approval>;
  const approvals = Object.fromEntries(Object.entries(all).filter(([, a]) => !a.verdict || a.verdict.at <= sealed.sealedAt));
  return inputsIn(sealed, { kinds, approvals });
}

const list = (items: string[]) => items.slice(0, 6).join('; ');

function versionMatches(_a: string, ev: Evidence): CodeResult {
  const { version, expected } = factsOf<SpecState>(ev);
  return { met: version === expected ? 1 : 0, detail: version === expected ? undefined : `version is ${version}; this is spec version ${expected} (one more than the last delivered), so set version to ${expected}` };
}

// The seal checks the baseline's shape; only here are the approvals known. "shipped" is the author's claim, which the reviewer checks.
function baselineMatches(_a: string, ev: Evidence): CodeResult {
  const { baseline, approved } = factsOf<SpecState>(ev);
  if (approved !== undefined) return baseline === approved ? { met: 1 } : { met: 0, detail: `version ${approved} of this contract is approved, so set baseline to ${approved} and write changes and compatibility against it` };
  if (typeof baseline !== 'number') return { met: 1 };
  return { met: 0, detail: `baseline is ${baseline}, but no version of this contract is approved: set it to "shipped" if the surface is already in use, else leave baseline, changes and compatibility out` };
}

function pointersResolve(_a: string, ev: Evidence): CodeResult {
  const { unresolved } = factsOf<SpecState>(ev);
  return { met: unresolved.length ? 0 : 1, detail: unresolved.length ? `${list(unresolved)}. Point each choice at the part of the document it decides.` : undefined };
}

// Break by break: an entry must name each place the kind's diff found, and a safe note that names an unnamed one is reported with it.
function breakingNamed(_a: string, ev: Evidence): CodeResult {
  const { breaking, compatibility } = factsOf<SpecState>(ev);
  if (!breaking.length) return { met: 1 };
  const named = compatibility?.breaking ?? [];
  const unnamed = unnamedBreaks(named, breaking);
  const out: string[] = [];
  if (!named.length || named.some((b) => !b.callers?.length)) out.push(`the kind's diff found breaking changes (${list(breaking.map((b) => b.text))}); compatibility.breaking must list each with the callers it breaks, found by reading the code that calls it`);
  else if (unnamed.length) out.push(`the kind's diff found breaks no compatibility.breaking entry names: ${unnamed.join(', ')}. Name each as a whole word in the what, callers or migration of the entry whose change causes it (one entry may name several), or add an entry for it`);
  for (const c of safeClaims(compatibility?.safe ?? [], breaking, unnamed)) out.push(`compatibility.safe[${c.note}] calls ${c.places.join(', ')} safe, but the kind's diff found ${c.places.length > 1 ? 'them' : 'it'} breaking`);
  return out.length ? { met: 0, detail: `${out.join('. ')}.` } : { met: 1 };
}

export const contractRubric: Rubric = {
  name: 'contract.spec',
  version: 16,
  // meets_intent is the one scored check and reports the share of guarantees that held; threshold 1 requires every guarantee to hold.
  // It runs when a person approves, so a draft's score counts the gates alone.
  threshold: 1,
  criteria: [
    { id: 'sound', checks: [
      { id: 'version_matches', label: 'The version number is wrong', weight: 'gate', code: versionMatches },
      { id: 'baseline_matches', label: 'The baseline is not the approved version', weight: 'gate', code: baselineMatches },
    ] },
    { id: 'justified', checks: [
      { id: 'pointers_resolve', label: "A choice's pointer isn't in the document", weight: 'gate', code: pointersResolve },
    ] },
    { id: 'compatible', checks: [
      { id: 'breaking_named', label: 'A breaking change names no caller', weight: 'gate', code: breakingNamed },
    ] },
    { id: 'matches_intent', checks: [
      { id: 'meets_intent', label: 'A guarantee has no mechanism in the document', weight: 1, when: 'approval' },
    ] },
  ],
};
