import { isPlainObject } from '@quack/sdk';
import { formatGitHubReviewDelivery, isGitHubReviewDelivery } from '@quack/sdk/review';
import type { SessionRecord } from './record.ts';
import type { EvalCase } from './types.ts';

const PRIMARY_ARTIFACT_KINDS = new Set([
  'contract.spec', 'github.review', 'research.report', 'sleeper.cards',
  'news.report', 'doctor.report', 'doctor.checkup', 'remarkable.transcript',
]);

const isPrimaryUiKey = (k: string) => { const l = k.toLowerCase(); return l.includes('mockup') || l.includes('html') || l.includes('a2ui'); };
export const isSecondaryArtifactKey = (k: string) => { const l = k.toLowerCase(); return l.endsWith('.changes') || l.endsWith('.audit') || l.endsWith('.meta'); };

function isArtifactEnvelope(d: unknown): d is { kind: string; content: string } {
  return isPlainObject(d) && typeof d.kind === 'string' && d.kind.trim().length > 0 && typeof d.content === 'string' && d.content.trim().length > 0;
}

/** Selects the primary artifact from a preserved eval session record, ignoring secondary audit/changes envelopes. */
export function selectSessionArtifact(rec: SessionRecord, evalCase: EvalCase | undefined): { rawContent: string; artifactKey?: string } | undefined {
  const nonEmpty: Array<[string, string]> = [];
  for (const [k, vs] of Object.entries(rec.artifacts)) {
    const content = vs.at(-1)?.content;
    if (content?.trim()) nonEmpty.push([k, content]);
  }
  if (!nonEmpty.length) return undefined;
  const preferredKind = evalCase && 'artifactKind' in evalCase.body ? evalCase.body.artifactKind : undefined;
  const tagSet = new Set((evalCase?.tags ?? []).map((t) => t.toLowerCase()));
  const primary = nonEmpty.filter(([k]) => !isSecondaryArtifactKey(k));
  const pool = primary.length > 0 ? primary : nonEmpty;
  const matched = (preferredKind && pool.find(([k]) => k === preferredKind))
    ?? pool.find(([k]) => isPrimaryUiKey(k))
    ?? pool.find(([k]) => PRIMARY_ARTIFACT_KINDS.has(k.toLowerCase()))
    ?? pool.find(([k]) => tagSet.has(k.toLowerCase()));
  if (matched) return { artifactKey: matched[0], rawContent: matched[1] };
  if (pool.length === 1) return { artifactKey: pool[0]![0], rawContent: pool[0]![1] };
  return { artifactKey: pool[0]![0], rawContent: pool.map(([k, c]) => `### ${k}\n\n${c}`).join('\n\n') };
}

/** Unwraps primary artifacts or GitHub review deliveries stored in `trial.delivered`. */
export function extractDeliveredArtifact(delivered: unknown[]): { rawContent: string; artifactKey?: string } | undefined {
  if (!delivered.length) return undefined;
  const envelopes = delivered.filter(isArtifactEnvelope);
  if (envelopes.length > 0) {
    const primary = envelopes.filter((e) => !isSecondaryArtifactKey(e.kind));
    const pool = primary.length > 0 ? primary : envelopes;
    const picked = pool.findLast((e) => isPrimaryUiKey(e.kind))
      ?? pool.findLast((e) => PRIMARY_ARTIFACT_KINDS.has(e.kind.toLowerCase()))
      ?? pool.at(-1)!;
    return { artifactKey: picked.kind, rawContent: picked.content };
  }
  const ghReview = delivered.find(isGitHubReviewDelivery);
  if (ghReview) return { artifactKey: 'github.review', rawContent: formatGitHubReviewDelivery(ghReview) };
  const text = delivered.map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join('\n\n');
  return text.trim() ? { rawContent: text } : undefined;
}
