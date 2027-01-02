import { appEndpoint, deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { reviewPullRequest } from './action.ts';
import { evalAdapter, planEvalAdapter, prEvalAdapter } from './eval.ts';
import { mountGithub } from './mount.ts';
import { planKind } from './plan.ts';
import { prDeliveryProblems, prKind } from './pr-artifact.ts';
import { MIRROR_PATH } from './pulls.ts';
import { reviewKind } from './review.ts';
import { settingsProblems } from './settings.ts';
import { githubSessionExtensions, type GithubSessionConfig } from './post.ts';
import { GITHUB_EMITS } from './webhook-events.ts';

const GITHUB_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'appId',
    label: 'GitHub App ID',
    description: 'Numeric ID of the GitHub App installed on your repositories.',
    kind: 'string',
    section: 'essential',
    required: true,
    placeholder: '123456',
    envVar: 'QUACK_GH_APP_ID',
    envOnly: true,
    aliases: ['github app', 'gh app'],
  },
  {
    key: 'privateKeyFile',
    label: 'GitHub App private key',
    description: 'PEM private key or file path used to authenticate as the GitHub App.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'QUACK_GH_PRIVATE_KEY_FILE',
    aliases: ['github key', 'pem', 'private key'],
  },
  {
    key: 'webhookSecret',
    label: 'Webhook secret',
    description: 'Shared secret used to verify GitHub webhook signatures.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'QUACK_GH_WEBHOOK_SECRET',
    aliases: ['github webhook', 'hmac'],
  },
  {
    key: 'publicBaseUrl',
    label: 'Public base URL',
    description: 'External URL used to link GitHub plan comments back to Quack.',
    kind: 'url',
    section: 'essential',
    placeholder: 'https://quack.example.com',
    aliases: ['github links', 'studio url'],
  },
  {
    key: 'issueBase',
    label: 'Issue base branches',
    description: 'JSON map of owner/repo to the base branch used when implementing issues.',
    kind: 'json',
    section: 'advanced',
    placeholder: '{"owner/repo": "main"}',
    aliases: ['default branch', 'implement branch'],
  },
  {
    key: 'autoMerge',
    label: 'Auto-merge policy',
    description: 'JSON policy controlling guarded server-side PR auto-merge.',
    kind: 'json',
    section: 'advanced',
    placeholder: '{"authors": ["dependabot[bot]"], "methods": ["squash"]}',
    aliases: ['pr merge', 'dependabot', 'merge policy'],
  },
];

// The launch credential comes from the endpoint the runtime primed, never the definition file.
export const manifest: ExtensionManifest = {
  name: 'github',
  description: 'GitHub issues, pull requests, code reviews, and webhooks',
  trust: 'public',
  // The judge installs first, so its gate runs before the post: a failed review never reaches GitHub.
  optional: ['judge'],
  validate: (config) => prDeliveryProblems((config as { prDelivery?: unknown } | undefined)?.prDelivery),
  settings: settingsProblems,
  configSchema: GITHUB_CONFIG_SCHEMA,
  app: mountGithub,
  // The pull requests the page's badges read and their live events, and the webhook GitHub signs (the app verifies the signature).
  pages: [{ method: 'GET', path: MIRROR_PATH }, { method: 'GET', path: '/events' }, { method: 'POST', path: '/webhook' }],
  evalAdapters: [evalAdapter, planEvalAdapter, prEvalAdapter],
  artifactNotifications: [
    { kind: reviewKind.kind, label: 'Review ready' },
    { kind: prKind.kind, label: 'Pull request ready' },
    { kind: planKind.kind, label: 'Plan ready' },
  ],
  actions: [reviewPullRequest],
  emits: GITHUB_EMITS,
  triggerActions: [
    { name: 'merge_pull_request', description: 'Squash/merge an eligible PR after verifying autoMerge policy, exact head SHA, CI checks, and app approval', params: ['owner', 'repo', 'number', 'headSha', 'method'] },
    { name: 'fanout_repos', description: 'Fan out one scheduled session per active installed repository, skipping excluded, stale, or already-open PR repos', params: ['skill', 'sessionPrefix', 'branchPrefix', 'titlePrefix', 'prompt', 'repo', 'excludeRepos', 'maxActiveDays', 'agent', 'dryRun'] },
    { name: 'check_pr_mergeability', description: 'Check open pull requests targeting a base branch for mergeability transitions and emit github.pr.mergeability_changed events', params: ['owner', 'repo', 'baseRef', 'baseSha', 'author', 'includeDrafts', 'maxPrs'] },
  ],
  session: (config) => {
    const { url, token } = appEndpoint('github');
    const gitBaseUrl = process.env.QUACK_GITHUB_GIT_BASE_URL || (config as Partial<GithubSessionConfig>)?.gitBaseUrl;
    const deferred = deferredFromConfig(config);
    return githubSessionExtensions({ ...(config as Partial<GithubSessionConfig>), ...(gitBaseUrl && { gitBaseUrl }), deferred, serviceUrl: url, serviceToken: token });
  },
};
