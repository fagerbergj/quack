import { createElement, lazy, Suspense } from 'react';
import { lazyPick, textArg, type Extension } from '../../extension.ts';
import { plural } from '../../format.ts';
import { useLoad } from '../../useLoad.ts';
import { getHomelabOverview } from './api.ts';
import { parseHomelabDigest } from './HomelabDigestCard.tsx';

const HomelabPage = lazy(() => import('./HomelabPage.tsx').then((m) => ({ default: m.HomelabPage })));
const HomelabDigestCard = lazyPick(() => import('./HomelabDigestCard.tsx'), 'HomelabDigestCard');

const ICON = 'M4 5h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 8h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Zm3-5h.01M7 16h.01';

function useHomelabStatus() {
  const { data } = useLoad(getHomelabOverview, [], undefined);
  if (!data || !data.configured) return undefined;
  const unhealthy = data.counts.stacksUnhealthy + data.counts.containersUnhealthy;
  if (unhealthy > 0) return { text: plural(unhealthy, 'unhealthy', 'unhealthy'), warn: true };
  const updates = data.counts.updatesAvailable;
  if (updates > 0) return { text: plural(updates, 'update'), warn: false };
  return undefined;
}

export const homelabExtension: Extension = {
  artifact: (a) => (a.kind === 'homelab.update_digest' ? { name: 'Homelab Updates' } : undefined),
  card: (a) => {
    if (a.kind !== 'homelab.update_digest') return undefined;
    const digest = parseHomelabDigest(a.content);
    return digest && createElement(Suspense, { key: a.hash, fallback: null }, createElement(HomelabDigestCard, { a, digest }));
  },
  nav: {
    route: 'homelab',
    label: 'Homelab',
    icon: ICON,
    tint: 'bg-soft text-ink-2',
    page: HomelabPage,
    status: useHomelabStatus,
  },
  steps: {
    homelab_overview: () => 'Reading homelab overview',
    homelab_get_stack: (a) => (textArg(a, 'stack') ? `Inspecting stack "${textArg(a, 'stack')}"` : 'Inspecting Komodo stack'),
    homelab_containers: (a) => (textArg(a, 'project') ? `Listing containers in "${textArg(a, 'project')}"` : 'Listing Docker containers'),
    homelab_container_logs: (a) => (textArg(a, 'container') ? `Reading logs for "${textArg(a, 'container')}"` : 'Reading container logs'),
    homelab_updates: () => 'Listing Komodo activity',
    homelab_get_update: () => 'Inspecting Komodo update',
    homelab_check_updates: (a) => (textArg(a, 'stack') ? `Checking updates for "${textArg(a, 'stack')}"` : 'Checking homelab image updates'),
    homelab_apply_safe_update: (a) => (textArg(a, 'stack') ? `Applying safe updates to "${textArg(a, 'stack')}"` : 'Applying safe homelab updates'),
    homelab_deploy_stack: (a) => (textArg(a, 'stack') ? `Deploying stack "${textArg(a, 'stack')}"` : 'Deploying Komodo stack'),
    homelab_pull_stack: (a) => (textArg(a, 'stack') ? `Pulling images for "${textArg(a, 'stack')}"` : 'Pulling stack images'),
    homelab_restart_stack: (a) => (textArg(a, 'stack') ? `Restarting stack "${textArg(a, 'stack')}"` : 'Restarting Komodo stack'),
    homelab_container_action: (a) => {
      const name = textArg(a, 'container');
      const action = textArg(a, 'action');
      return name && action ? `Running ${action} on "${name}"` : 'Managing Docker container';
    },
    homelab_update_stack_config: (a) => (textArg(a, 'stack') ? `Updating stack "${textArg(a, 'stack')}"` : 'Updating Komodo stack'),
  },
};
