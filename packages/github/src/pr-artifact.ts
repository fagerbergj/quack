import type { ArtifactKind } from '@quack/sdk';

export const PR_KIND = 'github.pr';

export type PrDeliveryPolicy = {
  /** `'on_rubric_pass'` pushes and opens/updates the PR as soon as `prRubric` passes; `'on_approval'` asks a human first (default). */
  pushMode?: 'on_rubric_pass' | 'on_approval';
  /** Open newly created issue PRs as GitHub draft PRs (default false). */
  draft?: boolean;
  /** Labels automatically applied to newly opened PRs (e.g. `['quack:review']`). */
  autoLabel?: string[];
};

export type PrArtifactState = 'draft' | 'open' | 'updated';

export type PrArtifactPayload = {
  title: string;
  body: string;
  repository: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  commits: string[];
  diffStat: string;
  issueNumber?: number;
  planVersion?: number;
  prNumber?: number;
  prUrl?: string;
  state: PrArtifactState;
  verification?: string;
};

export type PrRubricCheck = { id: string; label: string; passed: boolean; notes: string[] };
export type PrRubricVerdict = { passed: boolean; checks: PrRubricCheck[] };

const VALID_STATES = new Set<PrArtifactState>(['draft', 'open', 'updated']);
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/** Parses a sealed `github.pr` JSON string; returns undefined if malformed. */
export function parsePrArtifact(text: string): PrArtifactPayload | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    if (typeof raw.title !== 'string' || typeof raw.body !== 'string' || typeof raw.repository !== 'string') return undefined;
    if (typeof raw.baseRef !== 'string' || typeof raw.headRef !== 'string' || typeof raw.headSha !== 'string') return undefined;
    if (!Array.isArray(raw.commits) || !VALID_STATES.has(raw.state as PrArtifactState)) return undefined;
    return raw as unknown as PrArtifactPayload;
  } catch {
    return undefined;
  }
}

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function prFieldProblems(o: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const field of ['title', 'body', 'baseRef', 'headRef', 'headSha'] as const) {
    if (!nonBlank(o[field])) problems.push(`${field} must be a non-empty string`);
  }
  if (!nonBlank(o.repository) || !REPO_RE.test(o.repository)) problems.push('repository must be owner/repo');
  if (!Array.isArray(o.commits) || !o.commits.length || !o.commits.every(nonBlank)) problems.push('commits must be a non-empty list of commit lines');
  if (!VALID_STATES.has(o.state as PrArtifactState)) problems.push('state must be draft, open, or updated');
  return problems;
}

/** Validates a serialized `github.pr` artifact JSON string and returns every schema issue in one pass. */
export function validatePrArtifact(text: string): string[] {
  if (!text.trim()) return ['github.pr artifact is empty'];
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return ['github.pr must be valid JSON']; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['github.pr must be a JSON object'];
  return prFieldProblems(raw as Record<string, unknown>);
}

/** One-line summary stored on the sealed `github.pr` artifact version. */
export const summarizePrArtifact = (text: string): string => parsePrArtifact(text)?.title || 'Pull request';

const PR_SCHEMA = [
  'Structured pull request artifact (JSON) sealed by `deliver` with commits, diffstat, branch metadata, rubric verdict, and GitHub link.',
  'Fields: title, body, repository (owner/repo), baseRef, headRef, baseSha, headSha, commits[], diffStat, state ("draft" | "open" | "updated"), optional issueNumber, planVersion, prNumber, prUrl, verification.',
].join('\n');

export const prKind: ArtifactKind = {
  kind: PR_KIND,
  path: '',
  description: 'Structured GitHub pull request artifact with commits, diffstat, rubric checks, and delivery link.',
  schema: PR_SCHEMA,
  serialize: (input) => JSON.stringify(input, null, 2),
  validate: validatePrArtifact,
  outcome: (text) => parsePrArtifact(text)?.state,
  summarize: summarizePrArtifact,
};

export type PrRubricInput = {
  commitProblems: string[];
  dirtyTree: boolean;
  branchProblem?: string;
  descriptionProblems: string[];
  claimProblems: string[];
  remoteBranchProblem?: string;
};

/** Evaluates code-level PR quality gates and produces a structured verdict for the `github.pr` artifact. */
export function evaluatePrRubric(input: PrRubricInput): PrRubricVerdict {
  const checks: PrRubricCheck[] = [
    { id: 'conventional_commits', label: 'Conventional commits', passed: input.commitProblems.length === 0, notes: input.commitProblems },
    { id: 'clean_tree', label: 'Clean working tree', passed: !input.dirtyTree, notes: input.dirtyTree ? ['the working tree has uncommitted changes; commit or discard them'] : [] },
    { id: 'branch_match', label: 'Target branch', passed: !input.branchProblem, notes: input.branchProblem ? [input.branchProblem] : [] },
    { id: 'description_complete', label: 'PR description', passed: input.descriptionProblems.length === 0, notes: input.descriptionProblems },
    { id: 'claims_verified', label: 'Diff & run claims verified', passed: input.claimProblems.length === 0, notes: input.claimProblems },
  ];
  if (input.remoteBranchProblem !== undefined) {
    checks.push({ id: 'remote_branch_clean', label: 'Remote branch clean', passed: !input.remoteBranchProblem, notes: input.remoteBranchProblem ? [input.remoteBranchProblem] : [] });
  }
  return { passed: checks.every((c) => c.passed), checks };
}

/** Validates a `PrDeliveryPolicy` object from deployment or agent config. */
export function prDeliveryProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['prDelivery must be an object'];
  const o = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const k of Object.keys(o)) {
    if (!['pushMode', 'draft', 'autoLabel'].includes(k)) problems.push(`prDelivery.${k} is not a known setting`);
  }
  if (o.pushMode !== undefined && o.pushMode !== 'on_rubric_pass' && o.pushMode !== 'on_approval') {
    problems.push('prDelivery.pushMode must be on_rubric_pass or on_approval');
  }
  if (o.draft !== undefined && typeof o.draft !== 'boolean') problems.push('prDelivery.draft must be a boolean');
  if (o.autoLabel !== undefined && (!Array.isArray(o.autoLabel) || !o.autoLabel.every((l) => typeof l === 'string' && l.trim().length > 0))) {
    problems.push('prDelivery.autoLabel must be an array of non-empty label strings');
  }
  return problems;
}
