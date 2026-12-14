import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import {
  factsOf,
  registerSplitter,
  type Chunk,
  type CodeResult,
  type Declaration,
  type Evidence,
  type Inputs,
  type Question,
  type Rubric,
} from '@quack/judge';
import { PullRequestDoc } from './checkout.ts';
import { IssueDoc } from './issue.ts';
import { parsePlan, type ParsedPlan } from './plan.ts';
import { resolveCitedPath, trackedFiles } from './review.ts';

const FENCED_RE = /^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm;
const ROOT_FILE_ALT = String.raw`(?:Dockerfile|Makefile|Procfile|Justfile|Brewfile|Vagrantfile|Jenkinsfile|LICENSE|CODEOWNERS)`;
const PATH_RE = new RegExp(
  String.raw`(?<![\w./@+-])((?:[\w.@-]+\/)+(?:[\w.@-]+\.[a-zA-Z0-9]{1,6}|${ROOT_FILE_ALT})|\b[\w.-]+\.(?:[cm]?[jt]sx?|json|jsonc|mdx?|ya?ml|toml|go|py|rs|sh|sql|css|html)|\b${ROOT_FILE_ALT})\b(?![\w./@+-])`,
  'g',
);
const CREATE_CUE_RE = /\b(?:new|create[ds]?|creating|add(?:s|ed|ing)?|introduc(?:e|es|ed|ing)|scaffold(?:s|ed|ing)?)\b/i;
const DELETE_CUE_RE = /\b(?:delete[ds]?|deleting|remov(?:e|es|ed|ing)|drop(?:s|ped)?)\b/i;
const BACKTICK_CMD_RE = /`(?:[A-Z_]+=[^\s`]+\s+)*(?:npm|pnpm|yarn|bun|npx|node|tsx|vitest|jest|pytest|go|cargo|make|oxlint|tsc|eslint|ruff|uv|poetry|git|quack)(?:\s+[^`\n]+)?`/i;
const TEST_FILE_RE = /(?:^|[\s/`(])(?:[\w.@-]+\/)*(?:[\w.@-]+\.(?:test|spec)\.[a-zA-Z0-9]+|[\w.@-]+_test\.go|test_[\w.@-]+\.py)\b/;
const NON_WIRING_FILE_RE = /\.(?:test|spec)\.[a-z0-9]+$|_test\.go$|(?:^|\/)(?:tests?|__tests__|docs|migrations)\/|\.(?:md|json|jsonc|ya?ml|toml|sql|css|html|svg|txt)$/i;

const MAX_EXCERPT_LINES = 60;
const MAX_EXCERPT_CHARS = 3_500;
const MAX_CITED_FILES = 12;

export type PlanFileAction = 'create' | 'modify' | 'delete' | 'unknown';

export type PlanFileEntry = {
  id: string;
  path: string;
  action: PlanFileAction;
  text: string;
  exists: boolean;
  excerpt: string;
};

export type PlanFacts = {
  hasRepo: boolean;
  missingPaths: string[];
  fileEntriesCount: number;
  unwiredNewFiles: string[];
  hasConcreteVerification: boolean;
};

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (cut at ${max} characters)` : text);
const normSection = (heading: string) => heading.trim().toLowerCase().replace(/\s+/g, ' ');
const stripFences = (text: string) => text.replace(FENCED_RE, '');

function sectionBody(parsed: ParsedPlan, name: string): string {
  return parsed.sections.find((s) => normSection(s.heading) === normSection(name))?.body ?? '';
}

function cleanPath(raw: string): string {
  return raw.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '');
}

/** Extracts unique repo-relative file paths from Markdown outside fenced code blocks and URLs. */
export function extractPlanPaths(text: string): string[] {
  const withoutUrls = stripFences(text).replace(/https?:\/\/\S+/g, ' ');
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const m of withoutUrls.matchAll(PATH_RE)) {
    const p = cleanPath(m[1]!);
    if (!p || p.startsWith('tmp/') || seen.has(p)) continue;
    seen.add(p);
    paths.push(p);
  }
  return paths;
}

function classifyAction(line: string, path: string): PlanFileAction {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const near = new RegExp(`(?:\\b(?:new|create[ds]?|add(?:s|ed|ing)?|introduc(?:e|es|ed|ing)|scaffold(?:s|ed|ing)?)\\b[^\\n]{0,40}\`?${escaped}\`?|\`?${escaped}\`?\\s*\\((?:new|create|add)[^)]*\\))`, 'i');
  if (near.test(line)) return 'create';
  if (DELETE_CUE_RE.test(line)) return 'delete';
  if (CREATE_CUE_RE.test(line) && !/\b(?:modify|update|edit|extend|wire|register|export|change)\b/i.test(line)) return 'create';
  return 'modify';
}

function parseFileEntries(filesBody: string): Array<{ path: string; action: PlanFileAction; text: string }> {
  const entries: Array<{ path: string; action: PlanFileAction; text: string }> = [];
  const seen = new Set<string>();
  const blocks = stripFences(filesBody).split(/\n(?=\s*(?:[-*+]|\d+\.)\s)|(?:\n\s*\n)/).map((b) => b.trim()).filter(Boolean);
  for (const block of blocks) {
    for (const path of extractPlanPaths(block)) {
      if (seen.has(path)) continue;
      seen.add(path);
      entries.push({ path, action: classifyAction(block, path), text: cut(block, 1_500) });
    }
  }
  return entries;
}

function stemOf(path: string): string {
  const base = path.split('/').at(-1) ?? path;
  return base.replace(/\.[^.]+$/, '');
}

function findUnwiredNewFiles(entries: Array<{ path: string; action: PlanFileAction; text: string }>, approach: string): string[] {
  if (entries.length < 2) return [];
  return entries.flatMap((entry, idx) => {
    if (entry.action !== 'create' || NON_WIRING_FILE_RE.test(entry.path)) return [];
    const stem = stemOf(entry.path);
    if (stem.length < 3 || stem === 'index') return [];
    const others = [approach, ...entries.filter((_, i) => i !== idx).map((e) => e.text)].join('\n');
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(others) ? [] : [entry.path];
  });
}

function findMissingPaths(plan: string, entries: Array<{ path: string; action: PlanFileAction }>, tracked: string[], repoName: string): string[] {
  const roots = new Set(tracked.filter((f) => f.includes('/')).map((f) => f.split('/')[0]!));
  const created = new Set(entries.filter((e) => e.action === 'create').map((e) => e.path));
  const missing: string[] = [];
  for (const line of stripFences(plan).split('\n')) {
    for (const path of extractPlanPaths(line)) {
      const hasSlash = path.includes('/');
      const top = hasSlash ? path.split('/')[0]! : '';
      if (hasSlash && !roots.has(top)) continue;
      if (!hasSlash && !tracked.includes(path)) continue;
      if (created.has(path) || classifyAction(line, path) === 'create') continue;
      if (!resolveCitedPath(tracked, repoName, path)) missing.push(path);
    }
  }
  return [...new Set(missing)];
}

async function readExcerpt(api: ToolExecutionApi, repoDir: string, resolved: string, ctx: Context): Promise<string> {
  const read = await api.env!.readTextFile(`${repoDir}/${resolved}`, ctx);
  if (!read.ok) return '(could not read file)';
  const lines = read.value.split('\n').slice(0, MAX_EXCERPT_LINES).map((l, i) => `${i + 1}: ${l}`).join('\n');
  return cut(lines, MAX_EXCERPT_CHARS);
}

async function issueContext(api: ToolExecutionApi, ctx: Context): Promise<string> {
  const work = (await api.snapshot(IssueDoc, api.conversationId, ctx))?.work;
  if (work) {
    const { issue } = work;
    const heading = work.kind === 'alert' ? `Dependabot alert #${issue.number}` : `Issue #${issue.number}`;
    return cut(`${heading}: ${issue.title}\nLabels: ${issue.labels.join(', ') || 'none'}\n\n${issue.body || '(no description)'}`, 4_000);
  }
  const pr = (await api.snapshot(PullRequestDoc, api.conversationId, ctx))?.pr;
  if (!pr) return '';
  const linked = pr.linkedIssues.map((i) => `Linked issue #${i.number}: ${i.title}\n${i.body}`).join('\n\n');
  return cut([`PR #${pr.number}: ${pr.title}\n${pr.body}`, linked].filter(Boolean).join('\n\n'), 4_000);
}

/** Deterministic check verifying whether a plan's `## Verification` section names a runnable command or test file. */
export function hasConcreteVerification(verificationBody: string): boolean {
  return BACKTICK_CMD_RE.test(verificationBody) || TEST_FILE_RE.test(verificationBody);
}

/** Gathers structured inputs for `planRubric` against the checked-out repository and linked issue/PR. */
export function planInputs(repoDir = 'repo') {
  return async (api: ToolExecutionApi, sealed: { content: string }, ctx: Context): Promise<Inputs> => {
    const parsed = parsePlan(sealed.content);
    const goal = sectionBody(parsed, 'Goal');
    const approach = sectionBody(parsed, 'Approach');
    const filesBody = sectionBody(parsed, 'Files & Changes');
    const verification = sectionBody(parsed, 'Verification');
    const hasRepo = Boolean(api.env && (await api.env.readTextFile(`${repoDir}/.git/HEAD`, ctx)).ok);
    const tracked = hasRepo ? await trackedFiles(api, repoDir, ctx) : [];
    const repoName = repoDir.split('/').pop() ?? 'repo';
    const rawEntries = parseFileEntries(filesBody);
    const entries: PlanFileEntry[] = [];
    for (const [i, entry] of rawEntries.slice(0, MAX_CITED_FILES).entries()) {
      const resolved = hasRepo ? resolveCitedPath(tracked, repoName, entry.path) : undefined;
      const excerpt = resolved ? await readExcerpt(api, repoDir, resolved, ctx) : entry.action === 'create' ? '(new file)' : '(not found in repository)';
      entries.push({ id: `file-${i + 1}`, path: resolved ?? entry.path, action: entry.action, text: entry.text, exists: Boolean(resolved), excerpt });
    }
    const facts: PlanFacts = {
      hasRepo,
      missingPaths: hasRepo ? findMissingPaths(sealed.content, rawEntries, tracked, repoName) : [],
      fileEntriesCount: rawEntries.length,
      unwiredNewFiles: findUnwiredNewFiles(rawEntries, approach),
      hasConcreteVerification: hasConcreteVerification(verification),
    };
    const issue = await issueContext(api, ctx);
    const goalText = cut(`# ${parsed.title}\n\n## Goal\n${goal}`, 4_000);
    return {
      plan: sealed.content,
      issue,
      scope: cut(issue || goalText, 3_000),
      goal: goalText,
      approach: cut(`# ${parsed.title}\n\n## Goal\n${goal}\n\n## Approach\n${approach}`, 10_000),
      wiring: cut(`# ${parsed.title}\n\n## Goal\n${goal}\n\n## Approach\n${approach}\n\n## Files & Changes\n${filesBody}`, 12_000),
      verification: cut(`# ${parsed.title}\n\n## Goal\n${goal}\n\n## Files & Changes\n${filesBody}\n\n## Verification\n${verification}`, 10_000),
      files: JSON.stringify(entries),
      facts: JSON.stringify(facts),
    };
  };
}

function checkPathsGrounded(_artifact: string, ev: Evidence): CodeResult {
  const { hasRepo, missingPaths } = factsOf<PlanFacts>(ev);
  if (!hasRepo || !missingPaths.length) return { met: 1 };
  return { met: 0, detail: `cited repo paths do not exist (mark new files explicitly as new/created): ${missingPaths.join(', ')}` };
}

function checkConcreteFilePlan(_artifact: string, ev: Evidence): CodeResult {
  const { fileEntriesCount, unwiredNewFiles } = factsOf<PlanFacts>(ev);
  if (fileEntriesCount === 0) return { met: 0, detail: '## Files & Changes must name at least one concrete file path' };
  if (unwiredNewFiles.length) return { met: 0, detail: `newly created file(s) are not wired or referenced elsewhere in the plan: ${unwiredNewFiles.join(', ')}` };
  return { met: 1 };
}

function checkConcreteVerification(_artifact: string, ev: Evidence): CodeResult {
  const { hasConcreteVerification: ok } = factsOf<PlanFacts>(ev);
  return ok ? { met: 1 } : { met: 0, detail: '## Verification must name at least one runnable backticked command or concrete test file path' };
}

const yes = (instructions: string): Question => ({ type: 'bool', instructions });
const defect = (instructions: string): Question => ({ type: 'bool', instructions, pass: ['no'] });

function goalWithIssue(inputs: Inputs): Chunk[] {
  const issue = (inputs.issue ?? '').trim();
  if (!issue) return [];
  return [{ id: 'goal', text: JSON.stringify({ issue, goal: inputs.goal ?? '' }) }];
}
registerSplitter('github.planGoal', goalWithIssue);

function planStepItems(inputs: Inputs): Chunk[] {
  const entries = inputs.files ? (JSON.parse(inputs.files) as PlanFileEntry[]) : [];
  return entries.map((e) => ({ id: e.id, text: JSON.stringify({ path: e.path, action: e.action, change: e.text }) }));
}
registerSplitter('github.planSteps', planStepItems);

function citedExistingFiles(inputs: Inputs): Chunk[] {
  const entries = inputs.files ? (JSON.parse(inputs.files) as PlanFileEntry[]) : [];
  return entries.filter((e) => e.exists).map((e) => ({
    id: e.id,
    text: JSON.stringify({ path: e.path, planClaim: e.text, repoExcerpt: e.excerpt }),
  }));
}
registerSplitter('github.planCitedFiles', citedExistingFiles);

/** Decision rubric for `implementation.plan` artifacts: deterministic repo-grounding gates plus atomic Clef checks. */
export const planRubric: Rubric = {
  name: 'github.plan',
  version: 1,
  threshold: 0.8,
  criteria: [
    {
      id: 'problem_framing',
      checks: [
        { id: 'goal_matches_issue', label: 'Plan goal misses or misreads issue requirements', weight: 3 },
        { id: 'scope_bounded', label: 'Planned step drifts outside goal scope', weight: -2 },
      ],
    },
    {
      id: 'codebase_grounding',
      checks: [
        { id: 'paths_grounded', label: 'Cited repository path does not exist', weight: 'gate', code: checkPathsGrounded },
        { id: 'claims_match_code', label: 'Plan claim contradicts existing repository file', weight: 3 },
      ],
    },
    {
      id: 'design_and_wiring',
      checks: [
        { id: 'concrete_file_plan', label: 'File plan lacks concrete paths or leaves new files unwired', weight: 'gate', code: checkConcreteFilePlan },
        { id: 'end_to_end_wired', label: 'Planned changes are not wired end-to-end', weight: 3 },
        { id: 'edge_cases_addressed', label: 'Approach omits relevant edge cases or failure modes', weight: 2 },
      ],
    },
    {
      id: 'verification_strategy',
      checks: [
        { id: 'concrete_verification', label: 'Verification lacks runnable commands or test files', weight: 'gate', code: checkConcreteVerification },
        { id: 'verification_proves_goal', label: 'Verification does not prove the planned behavior works', weight: 3 },
      ],
    },
  ],
};

/** Clef-sized declaration for `planRubric`: every item stays well under 8192 tokens with pre-extracted repo excerpts. */
export const planDeclaration: Declaration = {
  scopes: {
    facts: { split: { name: 'whole', from: 'facts' }, piece: 'facts' },
    goal: { split: { name: 'github.planGoal', from: ['issue', 'goal'] }, piece: 'goal' },
    steps: { split: { name: 'github.planSteps', from: 'files' }, piece: 'step', context: { scope: { name: 'whole', from: 'scope' } } },
    cited_files: { split: { name: 'github.planCitedFiles', from: 'files' }, piece: 'file' },
    wiring: { split: { name: 'whole', from: 'wiring' }, piece: 'plan' },
    approach: { split: { name: 'whole', from: 'approach' }, piece: 'approach', context: { issue: { name: 'whole', from: 'issue' } } },
    verification: { split: { name: 'whole', from: 'verification' }, piece: 'verification' },
  },
  checks: {
    goal_matches_issue: {
      scope: 'goal',
      aggregate: { name: 'all' },
      question: yes('Does the plan Goal address the root problem and core requirements stated in the issue, without missing a required deliverable or misreading the ask?'),
    },
    scope_bounded: {
      scope: 'steps',
      aggregate: { name: 'share' },
      question: defect('Does this planned file change go beyond what the issue and Goal ask for (unrelated refactors, speculative abstractions, or unrequested features)?'),
    },
    claims_match_code: {
      scope: 'cited_files',
      aggregate: { name: 'share' },
      question: yes('Does the actual repository excerpt (`repoExcerpt`) support what `planClaim` says about this file (existing symbols, responsibilities, or integration points), without contradicting the plan or naming a hallucinated API?'),
      fix: 're-read the cited file in ./repo before revising the plan',
    },
    end_to_end_wired: {
      scope: 'wiring',
      aggregate: { name: 'all' },
      question: yes('Does the file-level change plan wire the change end-to-end from entry points, registrations, or callers through to the behavior in the Goal, rather than leaving isolated helpers or missing obvious call sites?'),
    },
    edge_cases_addressed: {
      scope: 'approach',
      aggregate: { name: 'all' },
      question: yes('Does the Approach address the important edge cases, failure modes, compatibility impacts, or trade-offs relevant to this change (or are none non-trivial for a change this small)?'),
    },
    verification_proves_goal: {
      scope: 'verification',
      aggregate: { name: 'all' },
      question: yes('Does the Verification section specify concrete tests or checks that would actually prove the Goal behavior works and catch regressions, rather than only checking compilation or weakening existing tests?'),
    },
  },
};
