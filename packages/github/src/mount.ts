import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedSettings, type App, type AppContext } from '@quack/sdk';
import { githubApp } from './app.ts';
import { startRedelivery } from './redeliver.ts';
import { assertPromoted, createGithubService } from './service.ts';
import { settingsProblems, type GithubSettings } from './settings.ts';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required by the github app`);
  return value;
}

/** The GitHub app; its webhook is /apps/github/webhook, which GitHub signs instead of presenting a credential. */
export function mountGithub(ctx: AppContext): App {
  const { settings, distributorUrl, fetch, env } = ctx;
  const { issueBase, publicBaseUrl, autoMerge } = checkedSettings<GithubSettings>('github', settings, settingsProblems) ?? {};
  const dataDir = env.QUACK_DATA_DIR ?? '.';
  const keyInput = required(env, 'QUACK_GH_PRIVATE_KEY_FILE');
  const privateKey = keyInput.includes('-----BEGIN ') ? keyInput : readFileSync(keyInput, 'utf8');
  const app = githubApp({ appId: required(env, 'QUACK_GH_APP_ID'), privateKey });
  const service = createGithubService(app, {
    webhookSecret: required(env, 'QUACK_GH_WEBHOOK_SECRET'),
    distributorUrl,
    fetch,
    issueBase,
    statesFile: join(dataDir, 'github-pulls.json'),
    emit: ctx.emit ? (ev) => ctx.emit!(ev) : undefined,
    publicBaseUrl,
    autoMerge,
  });
  let stopRedelivery = () => {};
  return {
    handle: service.handle,
    invokeAction: service.invokeAction,
    // Needs the distributor listening, so it runs from start; a draft agent must not back unattended triggers.
    async start() {
      await assertPromoted(distributorUrl, 'quack', undefined, fetch);
      stopRedelivery = startRedelivery(app, join(dataDir, 'github-redeliver.json'));
    },
    stop: () => { stopRedelivery(); service.stop(); },
  };
}
