import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import type { Extension } from '@earendil-works/pi-durable';
import { Approvals, inProcessFetch, type AppContext, type Approval } from '@quack/sdk';
import { makeAppContext } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { createGoogleApp, GOOGLE_SCOPES, openGoogleDb } from '../src/index.ts';

const googleCtx = (overrides: Partial<AppContext> = {}): AppContext =>
  makeAppContext({
    settings: { publicBaseUrl: 'https://quack.test' },
    env: { GOOGLE_CLIENT_ID: 'cid-1', GOOGLE_CLIENT_SECRET: 'csec-1' },
    ...overrides,
  });

export const textOf = (out: { output?: ReadonlyArray<{ type: string; text?: string }> }) => out.output?.[0]?.text ?? '';

export function seedGoogleAccount(
  dbPath: string,
  overrides: Partial<Parameters<ReturnType<typeof openGoogleDb>['upsertAccount']>[0]> = {},
) {
  const seed = openGoogleDb(dbPath);
  seed.upsertAccount({
    email: 'me@gmail.com',
    label: 'personal',
    scopes: [...GOOGLE_SCOPES],
    refreshToken: 'rt-1',
    connectedAt: 1_700_000_000_000,
    ...overrides,
  });
  seed.close();
}

export function createTestGoogleApp(
  ctxOverrides: Partial<AppContext> = {},
  appOpts: Parameters<typeof createGoogleApp>[1] = {},
) {
  const app = createGoogleApp(googleCtx(ctxOverrides), appOpts);
  const appFetch = inProcessFetch((req, res) => app.handle(req, res));
  return { app, appFetch };
}

export async function openGoogleSession(opts: {
  dir: string;
  responses: FauxResponseStep[];
  extensions: Extension[];
  modelId?: string;
}) {
  const faux = fauxProvider({ models: [{ id: opts.modelId ?? 'faux-1' }] });
  faux.setResponses(opts.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return openSession({
    dir: opts.dir,
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: opts.extensions },
  });
}

export async function waitForOpenApproval(
  sess: Awaited<ReturnType<typeof openSession>>,
  tool?: string,
): Promise<Approval & { id: string }> {
  await sess.root.commit(async (tx) => { await tx.doc(Approvals, sess.root.id); }, ctx);
  const watch = (await sess.harness.watchDoc(Approvals, sess.root.id, ctx))!;
  const pick = () =>
    Object.entries(watch.value?.items ?? {})
      .filter(([, a]) => !a.verdict && !a.withdrawn && (!tool || a.tool === tool))
      .map(([id, a]) => ({ id, ...a }))[0];
  try {
    return await new Promise<Approval & { id: string }>((resolve) => {
      const hit = pick();
      if (hit) return resolve(hit);
      watch.start(async () => {
        const next = pick();
        if (next) resolve(next);
      });
    });
  } finally {
    await watch.stop();
  }
}
