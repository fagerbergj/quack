import { appEndpoint, deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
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

// The launch credential comes from the endpoint the runtime primed, never the definition file.
export const manifest: ExtensionManifest = {
  name: 'github',
  description: 'GitHub issues, pull requests, code reviews, and webhooks',
  trust: 'public',
  // The judge installs first, so its gate runs before the post: a failed review never reaches GitHub.
  optional: ['judge'],
  validate: (config) => prDeliveryProblems((config as { prDelivery?: unknown } | undefined)?.prDelivery),
  settings: settingsProblems,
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
  ],
  session: (config) => {
    const { url, token } = appEndpoint('github');
    const gitBaseUrl = process.env.QUACK_GITHUB_GIT_BASE_URL || (config as Partial<GithubSessionConfig>)?.gitBaseUrl;
    const deferred = deferredFromConfig(config);
    return githubSessionExtensions({ ...(config as Partial<GithubSessionConfig>), ...(gitBaseUrl && { gitBaseUrl }), deferred, serviceUrl: url, serviceToken: token });
  },
};
