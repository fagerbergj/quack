import type { ArtifactKind } from '@quack/sdk';
import type { HomelabDigestEntry, HomelabDigestSkipped, HomelabUpdateDigest } from './types.ts';

export const HOMELAB_DIGEST_KIND = 'homelab.update_digest';
export const HOMELAB_DIGEST_PATH = 'artifacts/homelab-update-digest.json';

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isSafeHttpUrl = (v: unknown): boolean => typeof v === 'string' && /^https?:\/\/\S+$/i.test(v.trim());

/** Parses serialized `homelab.update_digest` JSON, returning undefined when malformed. */
export function parseHomelabUpdateDigest(text: string): HomelabUpdateDigest | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRec(parsed) ? (parsed as HomelabUpdateDigest) : undefined;
  } catch {
    return undefined;
  }
}

function validateEntry(item: unknown, prefix: string, requiredField: 'summary' | 'reason', issues: string[]): void {
  if (!isRec(item)) { issues.push(`${prefix} must be an object`); return; }
  if (!nonEmpty(item.stack)) issues.push(`${prefix}.stack must be non-empty`);
  if (!nonEmpty(item.service)) issues.push(`${prefix}.service must be non-empty`);
  if (!nonEmpty(item.image)) issues.push(`${prefix}.image must be non-empty`);
  if (!nonEmpty(item[requiredField])) issues.push(`${prefix}.${requiredField} must be non-empty`);
  if (item.releaseUrl !== undefined && !isSafeHttpUrl(item.releaseUrl)) {
    issues.push(`${prefix}.releaseUrl must be an http(s) URL`);
  }
}

function validateHighlights(raw: unknown, issues: string[]): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length > 5 || raw.some((h) => !nonEmpty(h))) {
    issues.push('highlights must be an array of at most 5 non-empty strings');
  }
}

function validateDigest(text: string): string[] {
  const d = parseHomelabUpdateDigest(text);
  if (!d) return ['homelab.update_digest must be valid JSON'];
  const issues: string[] = [];
  if (!nonEmpty(d.title)) issues.push('title must be non-empty');
  if (!nonEmpty(d.summary)) issues.push('summary must be non-empty');
  if (typeof d.checkedStacks !== 'number' || !Number.isInteger(d.checkedStacks) || d.checkedStacks < 0) {
    issues.push('checkedStacks must be a non-negative integer');
  }
  validateHighlights(d.highlights, issues);
  const updated = Array.isArray(d.updated) ? (d.updated as HomelabDigestEntry[]) : null;
  const skipped = Array.isArray(d.skipped) ? (d.skipped as HomelabDigestSkipped[]) : null;
  if (!updated) issues.push('updated must be an array');
  if (!skipped) issues.push('skipped must be an array');
  if (updated && skipped && updated.length === 0 && skipped.length === 0) {
    issues.push('digest must include at least one updated or skipped service (skip sealing when everything is up to date)');
  }
  updated?.forEach((item, idx) => validateEntry(item, `updated[${idx}]`, 'summary', issues));
  skipped?.forEach((item, idx) => validateEntry(item, `skipped[${idx}]`, 'reason', issues));
  return issues;
}

const DIGEST_SCHEMA = `JSON object:
{
  "title": "Homelab Updates — YYYY-MM-DD",
  "summary": "1-2 sentence plain-English overview of what changed.",
  "checkedStacks": 17,
  "highlights": ["Notable new feature or security fix worth knowing (optional, 0-5 bullets)"],
  "updated": [
    {
      "stack": "torrent",
      "service": "sonarr",
      "image": "lscr.io/linuxserver/sonarr:latest",
      "fromVersion": "4.0.10",
      "toVersion": "4.0.11",
      "summary": "Concise summary of release notes.",
      "releaseUrl": "https://github.com/..."
    }
  ],
  "skipped": [
    {
      "stack": "photos",
      "service": "immich-server",
      "image": "ghcr.io/immich-app/immich-server:release",
      "fromVersion": "1.123.0",
      "toVersion": "1.124.0",
      "reason": "Auto-update disabled (stateful photo DB) and release notes include a schema migration.",
      "actionNeeded": "Back up Immich DB and review migration steps before deploying.",
      "releaseUrl": "https://github.com/..."
    }
  ]
}
Only seal when at least one service was updated or skipped.`;

/** Sealed digest artifact summarizing nightly homelab container updates, release highlights, and skipped upgrades. */
export const homelabUpdateDigestKind: ArtifactKind = {
  kind: HOMELAB_DIGEST_KIND,
  path: HOMELAB_DIGEST_PATH,
  description: 'Structured digest of homelab container updates applied, notable release-note highlights, and skipped risky updates.',
  schema: DIGEST_SCHEMA,
  serialize: (input) => (typeof input === 'string' ? input : JSON.stringify(input, null, 2)),
  validate: validateDigest,
  summarize: (text) => {
    const d = parseHomelabUpdateDigest(text);
    if (!d) return 'Homelab Update Digest';
    const counts = `${d.updated.length} updated, ${d.skipped.length} skipped`;
    return `${counts} — ${d.summary}`.slice(0, 180);
  },
};
