import { bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { gated } from '@quack/sdk';
import { DISMISS_REASONS, MAX_DISMISS_COMMENT, type DependabotAlertSummary, type DependabotPullSummary } from './alerts.ts';
import type { SessionConfig } from './checkout.ts';
import { checkoutAlert } from './issue.ts';

const reply = (text: string, isError = false) => ({ output: [{ type: 'text' as const, text }], isError });
const parseRepo = (repository: string) => {
  const parts = repository.split('/');
  return parts.length === 2 && parts[0] && parts[1] ? { owner: parts[0], repo: parts[1] } : undefined;
};

function formatAlert(a: DependabotAlertSummary): string {
  const ids = [a.ghsaId, a.cveId].filter(Boolean).join(' / ');
  const patch = a.patchedVersion ? `patched >= ${a.patchedVersion}` : 'no patched version';
  return `#${a.number} [${a.severity || 'unknown'}] ${a.package} (${a.ecosystem}, ${a.scope || 'unknown'}) — ${a.summary}\n  manifest: ${a.manifestPath} | vulnerable: ${a.vulnerableRange || '?'} | ${patch}${ids ? ` | ${ids}` : ''}\n  url: ${a.url}`;
}

function formatPulls(pulls: DependabotPullSummary[], truncated?: boolean): string {
  const note = truncated ? ' (truncated past page limit)' : '';
  if (!pulls.length) return `Open Dependabot PRs${note}: none`;
  return `Open Dependabot PRs${note}:\n${pulls.map((p) => `- #${p.number}: ${p.title} (${p.headRef}) ${p.url}`).join('\n')}`;
}

/** Reads Dependabot alerts and open Dependabot PRs, optionally checking out `quack/alert-<n>-<pkg>` for `deliver`. */
export function dependabotAlertsTool(config: SessionConfig): ToolRegistration {
  const dir = config.repoDir ?? 'repo';
  return defineTool({
    name: 'dependabot_alerts',
    description: `List open Dependabot alerts and open Dependabot PRs for a repository, or inspect one alert by number. Pass checkout: true with a number to clone the base branch into ./${dir} on quack/alert-<n>-<pkg> so you can trace reachability or commit a fix and call deliver.`,
    parameters: obj({
      repository: str({ description: 'owner/repo' }),
      number: opt(int({ minimum: 1, description: 'Specific Dependabot alert number' })),
      state: opt(oneOf(['open', 'dismissed', 'fixed'] as const, { description: 'Filter state when listing (default open)' })),
      checkout: opt(bool({ description: 'When true with number, check out a fix branch in ./repo for inspection or deliver' })),
    }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const target = parseRepo(args.repository);
      if (!target) return reply('repository must be owner/repo', true);
      const headers = { authorization: `Bearer ${config.serviceToken}` };
      if (!args.number) {
        if (args.checkout) return reply('checkout: true requires a specific alert number', true);
        const res = await fetch(`${config.serviceUrl}/dependabot-alerts/${target.owner}/${target.repo}?state=${encodeURIComponent(args.state ?? 'open')}`, { headers });
        if (!res.ok) return reply(`Failed to list Dependabot alerts (${res.status}): ${(await res.text()).slice(0, 300)}`, true);
        const body = (await res.json()) as { alerts: DependabotAlertSummary[]; dependabotPulls: DependabotPullSummary[]; alertsTruncated?: boolean; pullsTruncated?: boolean };
        const note = body.alertsTruncated ? '\n\n(Alert list truncated past page limit.)' : '';
        const header = body.alerts.length ? `${body.alerts.map(formatAlert).join('\n\n')}${note}` : `No ${args.state ?? 'open'} Dependabot alerts.`;
        return reply(`${header}\n\n${formatPulls(body.dependabotPulls, body.pullsTruncated)}`);
      }
      const res = await fetch(`${config.serviceUrl}/dependabot-alerts/${target.owner}/${target.repo}/${args.number}`, { headers });
      if (!res.ok) return reply(`Failed to read Dependabot alert #${args.number} (${res.status}): ${(await res.text()).slice(0, 300)}`, true);
      const { alert, baseRef, dependabotPulls, pullsTruncated } = (await res.json()) as { alert: DependabotAlertSummary; baseRef: string; dependabotPulls: DependabotPullSummary[]; pullsTruncated?: boolean };
      const parts = [formatAlert(alert), formatPulls(dependabotPulls, pullsTruncated)];
      if (args.checkout) {
        if (!api.env) return reply('this session has no workspace', true);
        const checked = await checkoutAlert(api, config, dir, {
          owner: target.owner, repo: target.repo, number: alert.number, pkg: alert.package,
          title: `Dependabot alert #${alert.number}: ${alert.package}`, body: formatAlert(alert), baseRef, url: alert.url,
        }, ctx);
        parts.push(`Created branch ${checked.branch} from ${baseRef} at ${checked.baseSha} in ./${dir}; commit on it, then call deliver to open a pull request.`);
        if (checked.conventions) parts.push(checked.conventions);
      }
      return reply(parts.join('\n\n'));
    },
  }) as ToolRegistration;
}

/** Dismisses one Dependabot alert after explicit human approval (never auto-approved). */
export function dismissDependabotAlertTool(config: SessionConfig): ToolRegistration {
  const params = obj({
    repository: str({ description: 'owner/repo' }),
    number: int({ minimum: 1, description: 'Dependabot alert number' }),
    reason: oneOf(DISMISS_REASONS, { description: 'GitHub dismissal reason' }),
    comment: str({ description: `Concise dismissal rationale (max ${MAX_DISMISS_COMMENT} characters)` }),
    summary: str({ description: 'Plain-language approval summary explaining the dependency chain and reachability analysis' }),
  }, { open: true });

  const inner = gated(defineTool({
    name: 'dismiss_dependabot_alert',
    description: 'Dismiss a Dependabot alert with human approval.',
    parameters: params,
    async execute(args) {
      const target = parseRepo(args.repository)!;
      const res = await fetch(`${config.serviceUrl}/dependabot-alerts/${target.owner}/${target.repo}/${args.number}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${config.serviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'dismissed', dismissed_reason: args.reason, dismissed_comment: args.comment.trim() }),
      });
      if (!res.ok) return reply(`Failed to dismiss Dependabot alert #${args.number} (${res.status}): ${(await res.text()).slice(0, 300)}`, true);
      const body = (await res.json()) as { url?: string };
      return reply(`Dismissed Dependabot alert #${args.number} (${args.reason}) on ${args.repository}${body.url ? `: ${body.url}` : ''}`);
    },
  }) as ToolRegistration, { allowAutoApprove: false });

  return defineTool({
    name: 'dismiss_dependabot_alert',
    description: `Propose dismissing a Dependabot alert (always requires human approval). Provide a concise comment (<= ${MAX_DISMISS_COMMENT} chars) for GitHub and a plain-language summary of the dependency tree and reachability analysis for the approver.`,
    parameters: params,
    replay: 'safe',
    async execute(args, api, ctx) {
      if (!parseRepo(args.repository)) return reply('repository must be owner/repo', true);
      const comment = args.comment.trim();
      if (!comment) return reply('comment must be non-empty', true);
      if (comment.length > MAX_DISMISS_COMMENT) {
        return reply(`comment is ${comment.length} characters; GitHub allows at most ${MAX_DISMISS_COMMENT}. Trim it and call dismiss_dependabot_alert again.`, true);
      }
      const approvalSummary = `Dismiss Dependabot alert #${args.number} (${args.reason.replace(/_/g, ' ')}) on ${args.repository}`;
      const preview = [{ title: 'GitHub dismissal comment', subtitle: comment }];
      return inner.execute({ ...args, comment, approvalSummary, preview } as never, api, ctx);
    },
  }) as ToolRegistration;
}
