/** `extensions.github.settings`: issueBase maps `owner/repo` to the branch `/implement` cuts from and opens its pull request against; publicBaseUrl links GitHub plan comments back to Quack Studio. */
export type GithubSettings = { issueBase?: Record<string, string>; publicBaseUrl?: string };

const REPO = /^[\w.-]+\/[\w.-]+$/;
const branches = (v: unknown) => v === undefined || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.entries(v).every(([repo, b]) => REPO.test(repo) && typeof b === 'string' && b.length > 0));
const httpUrl = (v: unknown) => v === undefined || (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v));
const KNOWN = new Set(['issueBase', 'publicBaseUrl']);

export const settingsProblems = (settings: unknown): string[] => {
  const s = (settings ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !KNOWN.has(k)).map((k) => `${k} is not a github setting`);
  return [
    ...unknown,
    ...(branches(s.issueBase) ? [] : ['issueBase must map owner/repo to a branch name']),
    ...(httpUrl(s.publicBaseUrl) ? [] : ['publicBaseUrl must be an http(s) URL']),
  ];
};
