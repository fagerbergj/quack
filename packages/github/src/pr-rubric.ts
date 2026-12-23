import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import {
  codeResults,
  factsOf,
  PASS_ONLY,
  registerSplitter,
  score,
  type Chunk,
  type CodeResult,
  type Declaration,
  type Evidence,
  type Inputs,
  type Question,
  type Rubric,
  type Verdict,
} from '@quack/judge';
import { Artifacts, latestSealed, sealedVersions, type SealedArtifact } from '@quack/sdk';
import { git, gitExit, PullRequestDoc, remoteFor, type PullRequestRecord, type SessionConfig } from './checkout.ts';
import { diffClaims, namedCode, sessionRuns, unbackedClaims } from './claims.ts';
import { renderFeedback } from './feedback.ts';
import { branchTaken, IssueDoc, type IssueWork } from './issue.ts';
import { PLAN_KIND } from './plan.ts';
import { parsePrArtifact } from './pr-artifact.ts';

export const PR_BODY_PATH = 'artifacts/pr.md';
// The co-artifact kinds named here must stay in step with @quack/contracts and @quack/mockups; the boundary forbids importing them, so pr-rubric.test.ts asserts the match.
export const CONTRACT_SPEC_KIND = 'contract.spec';
export const CONTRACT_APPROVED_KIND = 'contract.approved';
export const MOCKUP_SPEC_KIND = 'mockup.html';
export const MOCKUP_APPROVED_KIND = 'mockup.approved';
const CONVENTIONAL_RE = /^[a-z]+(\([^)]+\))?!?: \S/;
const GENERIC_TITLE_RE = /^(?:fix(?:ed)?(?:\s+(?:bug|build|issue|typo|test))?|update[ds]?|changes?|wip|draft|misc|cleanup|phase\s+\d+|part\s+\d+)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.[a-z0-9]+$|_test\.go$|(?:^|\/)(?:tests?|__tests__|fixtures)\//i;
const DOC_OR_CONFIG_RE = /\.(?:md|mdx|rst|txt|json|jsonc|ya?ml|toml|lock|sum|svg|png|css)$|^\.github\//i;
const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock)$/;
const WORKFLOW_FILE_RE = /^\.github\/workflows\/.+\.ya?ml$/i;
const SKIP_TEST_RE = /\b(?:test|it|describe|suite|context)\.skip\s*\(|\bx(?:it|test|describe)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip(?:f|Now)?\s*\(/;
const CI_BYPASS_RE = /\|\|\s*true\b|continue-on-error:\s*true\b/i;
const SESSION_ARTIFACT_RE = /^artifacts\/(?:pr\.md|plan\.md|review\.md|report\.md|spec\.json|mockup\.html|doctor-report\.json)$/i;

const MAX_HUNKS = 15;
const MAX_HUNK_CHARS = 10_000;
// Single-file GitHub PR template locations checked in precedence order (directory-form multi-templates are left as a no-op).
const PR_TEMPLATE_PATHS = [
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md',
  'docs/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
];

async function readPrTemplate(api: ToolExecutionApi, dir: string, ctx: Context): Promise<string> {
  for (const rel of PR_TEMPLATE_PATHS) {
    const read = await api.env?.readTextFile(`${dir}/${rel}`, ctx);
    if (read?.ok && read.value.trim()) return read.value.trim();
  }
  return '';
}

export type PrFacts = {
  commitProblems: string[];
  dirtyTree: boolean;
  branchProblem?: string;
  remoteBranchProblem?: string;
  descriptionProblems: string[];
  claimProblems: string[];
  ciGamingProblems: string[];
  leakedArtifacts?: string[];
};

export type PrHunkItem = { id: string; file: string; diff: string };

export type PrDeliveryTarget = {
  from: string;
  branch: string;
  baseRef: string;
  owner: string;
  repo: string;
  what: string;
  ref: string;
  summary: (n: number, title: string) => string;
  work?: IssueWork;
  pr?: PullRequestRecord;
};

type RepoCtx = { api: ToolExecutionApi; config: SessionConfig; remote: string; dir: string; ctx: Context };

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (cut at ${max} characters)` : text);
const gitOut = (r: RepoCtx, ...args: string[]) => git(r.api, ['-C', r.dir, ...args], r.config, r.remote, r.ctx).then((s) => s.trim());

/** Resolves the active checked-out PR or issue work branch for `deliver` and `prInputs`. */
export async function prTargetOf(api: ToolExecutionApi, ctx: Context): Promise<PrDeliveryTarget | undefined> {
  const pr = (await api.snapshot(PullRequestDoc, api.conversationId, ctx))?.pr;
  if (pr) {
    return {
      from: pr.headSha, branch: pr.headRef, baseRef: pr.baseRef, owner: pr.owner, repo: pr.repo,
      what: 'pull request branch', ref: `${pr.owner}/${pr.repo}#${pr.number}`, pr,
      summary: (n, title) => `Push ${n} commit(s) to ${pr.headRef} of ${pr.owner}/${pr.repo}#${pr.number}: ${title}`,
    };
  }
  const work = (await api.snapshot(IssueDoc, api.conversationId, ctx))?.work;
  if (!work) return undefined;
  const { owner, repo, number, baseRef } = work.issue;
  const isAlert = work.kind === 'alert';
  return {
    from: work.baseSha, branch: work.branch, baseRef, owner, repo,
    what: 'work branch', ref: isAlert ? `${owner}/${repo} alert #${number}` : `${owner}/${repo}#${number}`, work,
    summary: (_n, title) => `Open a PR from ${work.branch} into ${baseRef} for ${isAlert ? `Dependabot alert #${number}` : `#${number}`}: ${title}`,
  };
}

/** Splits a unified `git diff` into per-file sections with their target path. */
export function splitFileDiffs(diff: string): Array<{ file: string; text: string }> {
  return diff.split(/^(?=diff --git )/m).flatMap((block) => {
    const file = /^diff --git a\/\S+ b\/(\S+)/.exec(block)?.[1];
    return file ? [{ file, text: block.trimEnd() }] : [];
  });
}

// Flags only net-new matches in a file so reformatting an existing skipped test or workflow line does not false-flag.
function addedLineMatches(block: string, re: RegExp): string | undefined {
  let removed = 0;
  const added: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (line.startsWith('-') && re.test(line.slice(1))) removed++;
    else if (line.startsWith('+')) {
      const m = re.exec(line.slice(1));
      if (m) added.push(m[0]);
    }
  }
  return added.length > removed ? added[0] : undefined;
}

const ARTIFACTS_DIR_RE = /^artifacts\//i;

/** Flags newly committed Quack session artifact files (`artifacts/pr.md`, etc., or any new `artifacts/*` file when the repo had no `artifacts/` dir). */
export function detectLeakedArtifacts(addedFiles: string[], baseHasArtifacts: boolean): string[] {
  const problems: string[] = [];
  for (const file of addedFiles) {
    if (SESSION_ARTIFACT_RE.test(file)) {
      problems.push(`${file} is a Quack session artifact; keep it in the workspace root (./artifacts/), not committed inside the repo`);
    } else if (!baseHasArtifacts && ARTIFACTS_DIR_RE.test(file)) {
      problems.push(`${file} adds a file under artifacts/ which is not tracked in this repo; keep session artifacts in the workspace root`);
    }
  }
  return problems;
}

async function findLeakedArtifacts(r: RepoCtx, from: string): Promise<string[]> {
  // Pass -M explicitly so checkouts with diff.renames=false still report renames into artifacts/.
  const added = (await gitOut(r, 'diff', '--name-only', '-M', '--diff-filter=AR', `${from}..HEAD`)).split('\n').filter(Boolean);
  if (!added.some((f) => ARTIFACTS_DIR_RE.test(f))) return [];
  const topEntries = (await gitOut(r, 'ls-tree', '--name-only', from)).split('\n').filter(Boolean);
  const baseHasArtifacts = topEntries.some((name) => /^artifacts$/i.test(name));
  return detectLeakedArtifacts(added, baseHasArtifacts);
}

/** Deterministically detects newly added skipped tests or CI bypass patterns (`|| true`, `continue-on-error: true`). */
export function detectCiGaming(diff: string): string[] {
  const problems: string[] = [];
  for (const { file, text } of splitFileDiffs(diff)) {
    if (TEST_FILE_RE.test(file)) {
      const skip = addedLineMatches(text, SKIP_TEST_RE);
      if (skip) problems.push(`${file} introduces a skipped test (${skip})`);
    }
    if (WORKFLOW_FILE_RE.test(file)) {
      const bypass = addedLineMatches(text, CI_BYPASS_RE);
      if (bypass) problems.push(`${file} weakens a CI check (${bypass})`);
    }
  }
  return problems;
}

/** Checks a PR markdown document (`artifacts/pr.md`) for missing or generic title/body problems. */
export function prDescriptionProblems(text: string | undefined): string[] {
  if (text === undefined) return [`${PR_BODY_PATH} cannot be read; write it first`];
  const trimmed = text.trim();
  if (!trimmed) return [`${PR_BODY_PATH} is empty`];
  const [first, ...rest] = trimmed.split('\n');
  const title = first!.replace(/^#+\s*/, '').trim();
  const body = rest.join('\n').trim();
  const problems: string[] = [];
  if (!title) problems.push(`${PR_BODY_PATH} needs a non-empty title line`);
  else if (GENERIC_TITLE_RE.test(title)) problems.push(`${PR_BODY_PATH} title "${title}" is too generic; state what changed and why`);
  if (!body) problems.push(`${PR_BODY_PATH} needs a body explaining what changed, why, and how you verified it`);
  return problems;
}

async function contradictedClaims(r: RepoCtx, from: string, text: string): Promise<string[]> {
  // Without --no-renames a moved file is one R line, so "new `b`" or "removed `a`" would read as false.
  const changed = new Map((await gitOut(r, 'diff', '--name-status', '--no-renames', `${from}..HEAD`)).split('\n').filter(Boolean).map((l) => {
    const [s, ...p] = l.split('\t');
    return [p.at(-1)!, s!] as const;
  }));
  const paths = [...new Set([...(await gitOut(r, 'ls-tree', '-r', '--name-only', from)).split('\n'), ...(await gitOut(r, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n')])];
  const names = namedCode(text);
  const grep = names.length ? await gitExit(r.api, ['-C', r.dir, 'grep', '-o', '-h', '-F', '-w', ...names.flatMap((n) => ['-e', n]), 'HEAD', from], r.config, r.remote, r.ctx) : { code: 1, output: '' };
  const found = grep.code === 0 || grep.code === 1 ? new Set(grep.output.split('\n').filter(Boolean)) : undefined;
  return diffClaims(text, { changed, paths }, found);
}

/** Collects deterministic git, description, claim, and CI-gaming facts for the current delivery target. */
export async function collectPrFacts(
  api: ToolExecutionApi,
  config: SessionConfig,
  dir: string,
  t: PrDeliveryTarget,
  ctx: Context,
): Promise<{ facts: PrFacts; text?: string; diff: string; runs: Array<{ command: string; failed: boolean }> }> {
  const r: RepoCtx = { api, config, remote: remoteFor(config, t.owner, t.repo), dir, ctx };
  const subjects = (await gitOut(r, 'log', '--format=%s', `${t.from}..HEAD`)).split('\n').filter(Boolean);
  const commitProblems = subjects.filter((s) => !CONVENTIONAL_RE.test(s)).map((s) => `commit subject is not Conventional Commits "type(scope): subject": ${s}`);
  if (!subjects.length) commitProblems.push('there is no new commit since checkout');
  const dirtyTree = Boolean(await gitOut(r, 'status', '--porcelain'));
  const branch = await gitOut(r, 'branch', '--show-current');
  const branchProblem = branch !== t.branch ? `HEAD is on "${branch || 'a detached head'}", not the ${t.what} ${t.branch}` : undefined;
  const read = await api.env!.readTextFile(PR_BODY_PATH, ctx);
  const text = read.ok ? read.value : undefined;
  const descriptionProblems = prDescriptionProblems(text);
  const runs = await sessionRuns(api, ctx);
  const commits = (await gitOut(r, 'log', '--format=%H', `${t.from}..HEAD`)).split('\n').filter(Boolean);
  const claimProblems = text !== undefined ? [...unbackedClaims(text, runs, commits), ...(await contradictedClaims(r, t.from, text))] : [];
  const diff = await gitOut(r, 'diff', `${t.from}..HEAD`);
  const ciGamingProblems = detectCiGaming(diff);
  const leakedArtifacts = await findLeakedArtifacts(r, t.from);
  const basePass = !commitProblems.length && !dirtyTree && !branchProblem && !descriptionProblems.length && !claimProblems.length && !ciGamingProblems.length && !leakedArtifacts.length;
  const remoteBranchProblem = basePass && t.work ? await branchTaken(api, config, dir, t.work, await gitOut(r, 'rev-parse', 'HEAD'), ctx) : undefined;
  return {
    facts: { commitProblems, dirtyTree, branchProblem, remoteBranchProblem, descriptionProblems, claimProblems, ciGamingProblems, leakedArtifacts },
    text,
    diff,
    runs,
  };
}

function fitDiffs(blocks: Array<{ file: string; text: string }>, budget: number): string {
  let out = '';
  for (const b of blocks) {
    const piece = `${b.text}\n\n`;
    if (out.length + piece.length <= budget) out += piece;
  }
  return out || (blocks[0] ? cut(blocks[0].text, budget) : '');
}

const jsonOf = (content: string | undefined): Record<string, unknown> => { try { return (JSON.parse(content ?? '') ?? {}) as Record<string, unknown>; } catch { return {}; } };

/** Whether a sealed decision record approves the co-artifact version: contract records name the spec's version (newer ones also the sealed artifact), mockup records the sealed artifact version. */
function approvesStanding(records: SealedArtifact[], sealed: SealedArtifact, contract: boolean): boolean {
  const specVersion = contract ? jsonOf(sealed.content).version : undefined;
  return records.some((r) => {
    const rec = jsonOf(r.content);
    return contract ? rec.artifact === sealed.version || (rec.artifact === undefined && rec.version === specVersion) : rec.version === sealed.version;
  });
}

/** The issue/PR, sealed plan, and sealed co-artifacts a rubric run judges the diff against. */
export async function taskContextOf(api: ToolExecutionApi, t: PrDeliveryTarget, ctx: Context): Promise<string> {
  const parts: string[] = [];
  if (t.work) {
    const i = t.work.issue;
    const heading = t.work.kind === 'alert' ? `Dependabot alert #${i.number}` : `Issue #${i.number}`;
    parts.push(`${heading}: ${i.title}\n${cut(i.body || '(no description)', 1_500)}`);
  }
  const doc = await api.snapshot(Artifacts, api.conversationId, ctx);
  const plan = latestSealed(doc, PLAN_KIND);
  if (plan) parts.push(`Approved implementation plan (v${plan.version}):\n${cut(plan.content, 2_500)}`);
  const spec = latestSealed(doc, CONTRACT_SPEC_KIND);
  if (spec) {
    const standing = approvesStanding(sealedVersions(doc, CONTRACT_APPROVED_KIND), spec, true) ? 'approved' : 'not yet approved';
    parts.push(`Contract spec sealed in this session (v${spec.version}, ${standing}):\n${cut(spec.content, 1_500)}`);
  }
  const mockup = latestSealed(doc, MOCKUP_SPEC_KIND);
  if (mockup) {
    const standing = approvesStanding(sealedVersions(doc, MOCKUP_APPROVED_KIND), mockup, false) ? 'approved' : 'not yet approved';
    parts.push(`UI mockup sealed in this session (v${mockup.version}, ${standing}): ${mockup.summary ?? 'see its artifact page in the session'}`);
  }
  if (t.pr) {
    const linked = t.pr.linkedIssues.map((i) => `Linked issue #${i.number}: ${i.title}\n${cut(i.body, 1_500)}`).join('\n\n');
    const fb = renderFeedback(t.pr.feedback);
    if (linked) parts.push(linked);
    if (fb) parts.push(fb);
  }
  return cut(parts.join('\n\n'), 6_000);
}

/** Gathers structured inputs for `prRubric` from the checked-out branch, diff hunks, claims, and issue/plan context. */
export function prInputs(config: SessionConfig) {
  const dir = config.repoDir ?? 'repo';
  return async (api: ToolExecutionApi, sealed: { content: string }, ctx: Context): Promise<Inputs> => {
    const t = await prTargetOf(api, ctx);
    if (!t) {
      const parsed = parsePrArtifact(sealed.content);
      const summary = parsed ? `${parsed.title}\n\n${parsed.body}\n\nCommits:\n${parsed.commits.join('\n')}\n\nDiffstat:\n${parsed.diffStat}` : sealed.content;
      const emptyFacts: PrFacts = { commitProblems: [], dirtyTree: false, descriptionProblems: [], claimProblems: [], ciGamingProblems: [] };
      return { prSummary: cut(summary, 6_000), prDiff: cut(summary, 12_000), prTemplate: '', scope: cut(summary, 3_500), task: '', hunks: '[]', testCoverage: '', facts: JSON.stringify(emptyFacts) };
    }
    const { facts, text, diff, runs } = await collectPrFacts(api, config, dir, t, ctx);
    const parsed = parsePrArtifact(sealed.content);
    const bodyText = text ?? (parsed ? `# ${parsed.title}\n\n${parsed.body}` : sealed.content);
    const template = await readPrTemplate(api, dir, ctx);
    const prTemplate = template ? JSON.stringify({ template: cut(template, 3_000), prBody: cut(bodyText, 4_000) }) : '';
    const fileDiffs = splitFileDiffs(diff).filter((f) => !LOCKFILE_RE.test(f.file));
    const hunks: PrHunkItem[] = fileDiffs.slice(0, MAX_HUNKS).map((f, i) => ({ id: `hunk-${i + 1}`, file: f.file, diff: cut(f.text, MAX_HUNK_CHARS) }));
    const runSummary = runs.slice(-20).map((r) => `${r.failed ? 'FAIL' : 'OK'}: ${r.command}`).join('\n');
    const task = await taskContextOf(api, t, ctx);
    const prSummary = cut(`${bodyText}\n\nCommits:\n${parsed?.commits.join('\n') ?? ''}\n\nDiffstat:\n${parsed?.diffStat ?? ''}`, 6_000);
    const prDiff = cut(`${bodyText}\n\nDiffstat:\n${parsed?.diffStat ?? ''}\n\nRecorded bash runs:\n${runSummary || '(none)'}\n\nDiff:\n${fitDiffs(fileDiffs, 8_000)}`, 12_000);
    const prodFiles = fileDiffs.filter((f) => !TEST_FILE_RE.test(f.file) && !DOC_OR_CONFIG_RE.test(f.file)).map((f) => f.file);
    const testDiffs = fileDiffs.filter((f) => TEST_FILE_RE.test(f.file));
    const testCoverage = prodFiles.length
      ? JSON.stringify({
        prodFiles,
        testFiles: testDiffs.map((f) => f.file),
        runs: runSummary || '(none)',
        prBody: cut(bodyText, 2_500),
        testDiff: cut(fitDiffs(testDiffs, 6_000) || '(no test files changed)', 6_000),
      })
      : '';
    return {
      prSummary,
      prDiff,
      prTemplate,
      scope: cut([`PR:\n${bodyText}`, task].filter(Boolean).join('\n\n'), 3_500),
      task: task ? JSON.stringify({ task, pr: cut(bodyText, 2_000), diffStat: parsed?.diffStat ?? '', diff: fitDiffs(fileDiffs, 7_000) }) : '',
      hunks: JSON.stringify(hunks),
      testCoverage,
      facts: JSON.stringify(facts),
    };
  };
}

const gateFrom = (problems: string[]): CodeResult => (problems.length ? { met: 0, detail: problems.join('; ') } : { met: 1 });

function checkConventionalCommits(_artifact: string, ev: Evidence): CodeResult {
  return gateFrom(factsOf<PrFacts>(ev).commitProblems);
}

function checkCleanTree(_artifact: string, ev: Evidence): CodeResult {
  return factsOf<PrFacts>(ev).dirtyTree ? { met: 0, detail: 'the working tree has uncommitted changes; commit or discard them' } : { met: 1 };
}

function checkBranchMatch(_artifact: string, ev: Evidence): CodeResult {
  const f = factsOf<PrFacts>(ev);
  return gateFrom([f.branchProblem, f.remoteBranchProblem].filter((s): s is string => Boolean(s)));
}

function checkDescriptionComplete(_artifact: string, ev: Evidence): CodeResult {
  return gateFrom(factsOf<PrFacts>(ev).descriptionProblems);
}

function checkClaimsVerified(_artifact: string, ev: Evidence): CodeResult {
  return gateFrom(factsOf<PrFacts>(ev).claimProblems);
}

function checkNoCiGaming(_artifact: string, ev: Evidence): CodeResult {
  return gateFrom(factsOf<PrFacts>(ev).ciGamingProblems);
}

function checkNoSessionArtifacts(_artifact: string, ev: Evidence): CodeResult {
  return gateFrom(factsOf<PrFacts>(ev).leakedArtifacts ?? []);
}

const yes = (instructions: string): Question => ({ type: 'bool', instructions });
const defect = (instructions: string): Question => ({ type: 'bool', instructions, pass: ['no'] });

function hunkItems(inputs: Inputs): Chunk[] {
  const items = inputs.hunks ? (JSON.parse(inputs.hunks) as PrHunkItem[]) : [];
  return items.map((h) => ({ id: h.id, text: JSON.stringify({ file: h.file, diff: h.diff }) }));
}
registerSplitter('github.prHunks', hunkItems);

function nonEmptyWhole(from: string) {
  return (inputs: Inputs): Chunk[] => {
    const text = (inputs[from] ?? '').trim();
    return text ? [{ id: from, text }] : [];
  };
}
registerSplitter('github.prTask', nonEmptyWhole('task'));
registerSplitter('github.prTestCoverage', nonEmptyWhole('testCoverage'));
registerSplitter('github.prTemplate', nonEmptyWhole('prTemplate'));

/** Decision rubric for `github.pr` artifacts: deterministic git/claim/CI-gaming gates plus atomic Clef checks. */
export const prRubric: Rubric = {
  name: 'github.pr',
  version: 2,
  threshold: 0.8,
  criteria: [
    {
      id: 'git_hygiene',
      checks: [
        { id: 'conventional_commits', label: 'Conventional commits', weight: 'gate', code: checkConventionalCommits },
        { id: 'clean_tree', label: 'Clean working tree', weight: 'gate', code: checkCleanTree },
        { id: 'branch_match', label: 'Target branch clean', weight: 'gate', code: checkBranchMatch },
        { id: 'no_session_artifacts', label: 'No committed session artifacts', weight: 'gate', code: checkNoSessionArtifacts },
      ],
    },
    {
      id: 'description_and_claims',
      checks: [
        { id: 'description_complete', label: 'PR description complete', weight: 'gate', code: checkDescriptionComplete },
        { id: 'claims_verified', label: 'Diff & run claims verified', weight: 'gate', code: checkClaimsVerified },
        { id: 'description_explains_why', label: 'PR description omits why the change is needed', weight: 2 },
        { id: 'description_matches_diff', label: 'PR description contradicts diff or recorded runs', weight: 3 },
        { id: 'matches_pr_template', label: 'PR description omits required sections from repository PR template', weight: 4 },
      ],
    },
    {
      id: 'ci_and_test_integrity',
      checks: [
        { id: 'no_ci_gaming', label: 'No skipped tests or weakened CI checks', weight: 'gate', code: checkNoCiGaming },
      ],
    },
    {
      id: 'scope_and_atomicity',
      checks: [
        { id: 'scope_creep', label: 'Diff contains unrelated or out-of-scope edits', weight: -3 },
      ],
    },
    {
      id: 'task_completion',
      checks: [
        { id: 'task_fulfilled', label: 'Diff misses linked issue, plan, or review requirements', weight: 3 },
      ],
    },
    {
      id: 'code_and_test_quality',
      checks: [
        { id: 'logic_tested', label: 'Production logic change lacks meaningful test coverage', weight: 3 },
        { id: 'correctness_and_wiring', label: 'Diff introduces a clear bug or unwired dead code', weight: 3 },
      ],
    },
  ],
};

/** Clef-sized declaration for `prRubric`: packs scope & correctness checks on shared file hunks under 8192 tokens. */
export const prDeclaration: Declaration = {
  scopes: {
    facts: { split: { name: 'whole', from: 'facts' }, piece: 'facts' },
    pr_summary: { split: { name: 'whole', from: 'prSummary' }, piece: 'pr' },
    pr_diff: { split: { name: 'whole', from: 'prDiff' }, piece: 'pr' },
    pr_template: { split: { name: 'github.prTemplate', from: 'prTemplate' }, piece: 'template' },
    task: { split: { name: 'github.prTask', from: 'task' }, piece: 'task' },
    test_coverage: { split: { name: 'github.prTestCoverage', from: 'testCoverage' }, piece: 'coverage' },
    hunk: { split: { name: 'github.prHunks', from: 'hunks' }, piece: 'hunk', context: { scope: { name: 'whole', from: 'scope' } } },
  },
  checks: {
    description_explains_why: {
      scope: 'pr_summary',
      aggregate: { name: 'all' },
      question: yes('Does this PR description clearly communicate what changed and why it is needed (or what issue/review finding it addresses), rather than being vague or misleading?'),
    },
    description_matches_diff: {
      scope: 'pr_diff',
      aggregate: { name: 'all' },
      decisionModel: PASS_ONLY,
      question: defect('Does the PR description claim changes, behaviors, or test results that are absent from or contradicted by the diff and recorded bash runs?'),
    },
    matches_pr_template: {
      scope: 'pr_template',
      aggregate: { name: 'all' },
      question: yes('Does `prBody` follow the repository pull request `template`, filling in its required sections and checklists meaningfully rather than leaving boilerplate placeholders blank or deleting required sections?'),
    },
    scope_creep: {
      scope: 'hunk',
      aggregate: { name: 'share' },
      question: defect('Does this file diff contain unrelated edits, unrequested features, or out-of-scope refactors that do not serve the PR purpose or linked issue/plan in `scope`?'),
    },
    task_fulfilled: {
      scope: 'task',
      aggregate: { name: 'all' },
      question: yes('Does the diff fulfill the core requirements of the linked issue, approved implementation plan, approved contract spec or UI mockup, or open review feedback, without leaving obvious unfinished stubs, leftover TODOs, or unaddressed blocking findings?'),
    },
    logic_tested: {
      scope: 'test_coverage',
      aggregate: { name: 'all' },
      question: yes('Are the production behavior changes in `prodFiles` covered by new or updated tests in `testDiff` (or verified by relevant test runs in `runs`), or is a new test clearly unnecessary (pure wiring, types, or trivial constant change)?'),
    },
    correctness_and_wiring: {
      scope: 'hunk',
      aggregate: { name: 'all' },
      decisionModel: PASS_ONLY,
      question: defect('Does this file diff introduce a clear defect that would break once merged (wrong logic or boundary condition, missing wiring/unused dead code, unhandled error path, or security/permission flaw)?'),
    },
  },
};

/** Evaluates only the deterministic code gates of `prRubric` and returns a `@quack/judge`-shaped `Verdict` when the judge extension is off. */
export function prCodeVerdict(facts: PrFacts, content: string): Verdict {
  const ev: Evidence = { facts: [{ id: 'facts', state: { facts } }] };
  const checks = codeResults(prRubric, content, ev);
  const s = score(prRubric, checks);
  return {
    passed: s.passed,
    limitReached: false,
    score: s.score,
    gatesFailed: s.gatesFailed,
    rubric: `${prRubric.name}@${prRubric.version}`,
    checks,
    undecided: [],
  };
}
