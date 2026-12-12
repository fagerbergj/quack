export type MergeMethod = 'squash' | 'merge' | 'rebase';

export type AutoMergeSettings = {
  /** Non-empty allowlist of PR authors eligible for guarded auto-merge (e.g. `["dependabot[bot]"]`). */
  authors: string[];
  /** Optional `owner/repo` allowlist; omitted allows any repository where the GitHub App is installed. */
  repos?: string[];
  /** Allowed merge methods (default `["squash"]`). */
  methods?: MergeMethod[];
  /** Require at least one check run and all check runs/statuses green on the exact head SHA (default `true`). */
  requireChecksPass?: boolean;
  /** Require the GitHub App itself to have approved the exact head SHA with no human `CHANGES_REQUESTED` (default `true`). */
  requireAppApproval?: boolean;
  /** Best-effort delete the PR head branch after merge when not from a fork (default `false`). */
  deleteBranch?: boolean;
};

/** `extensions.github.settings`: issueBase maps `owner/repo` to the branch `/implement` cuts from and opens its pull request against; publicBaseUrl links GitHub plan comments back to Quack Studio; autoMerge enables guarded server-side PR merging. */
export type GithubSettings = { issueBase?: Record<string, string>; publicBaseUrl?: string; autoMerge?: AutoMergeSettings };

const REPO = /^[\w.-]+\/[\w.-]+$/;
const METHODS = new Set<string>(['squash', 'merge', 'rebase']);
const AUTO_MERGE_KEYS = new Set(['authors', 'repos', 'methods', 'requireChecksPass', 'requireAppApproval', 'deleteBranch']);
const branches = (v: unknown) => v === undefined || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.entries(v).every(([repo, b]) => REPO.test(repo) && typeof b === 'string' && b.length > 0));
const httpUrl = (v: unknown) => v === undefined || (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v));
const KNOWN = new Set(['issueBase', 'publicBaseUrl', 'autoMerge']);
const nonEmptyStrings = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.trim().length > 0);

const validRepos = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((r) => typeof r === 'string' && REPO.test(r)));
const validMethods = (v: unknown) => v === undefined || (Array.isArray(v) && v.length > 0 && v.every((m) => typeof m === 'string' && METHODS.has(m)));
const boolProblems = (a: Record<string, unknown>) =>
  ['requireChecksPass', 'requireAppApproval', 'deleteBranch'].filter((f) => a[f] !== undefined && typeof a[f] !== 'boolean').map((f) => `autoMerge.${f} must be a boolean`);

function autoMergeProblems(v: unknown): string[] {
  if (v === undefined) return [];
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return ['autoMerge must be an object'];
  const a = v as Record<string, unknown>;
  return [
    ...Object.keys(a).filter((k) => !AUTO_MERGE_KEYS.has(k)).map((k) => `autoMerge.${k} is not a supported setting`),
    ...(nonEmptyStrings(a.authors) ? [] : ['autoMerge.authors must be a non-empty array of logins']),
    ...(validRepos(a.repos) ? [] : ['autoMerge.repos must be an array of owner/repo names']),
    ...(validMethods(a.methods) ? [] : ['autoMerge.methods must be a non-empty array of squash, merge, or rebase']),
    ...boolProblems(a),
  ];
}

export const settingsProblems = (settings: unknown): string[] => {
  const s = (settings ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not a github setting`);
  return [
    ...unknown,
    ...(branches(s.issueBase) ? [] : ['issueBase must map owner/repo to a branch name']),
    ...(httpUrl(s.publicBaseUrl) ? [] : ['publicBaseUrl must be an http(s) URL']),
    ...autoMergeProblems(s.autoMerge),
  ];
};
