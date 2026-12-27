import { cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { buildModels, openSession, parseDeployment } from '@quack/session';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

export type Msgs = { messages: Array<{ content: unknown }> };
export type Step = (c: Msgs) => ReturnType<typeof fauxAssistantMessage>;

export const toolCall = (name: string, args: Record<string, unknown>): Step =>
  () => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });

export const msgText = (c: Msgs): string => {
  const m = c.messages.at(-1)!.content;
  return typeof m === 'string' ? m : (m as Array<{ text?: string }>).map((p) => p.text ?? '').join('');
};

export async function copyRepoFiles(workspace: string, files: string[]) {
  for (const rel of files) {
    await mkdir(dirname(join(workspace, rel)), { recursive: true });
    await cp(join(REPO_ROOT, rel), join(workspace, rel));
  }
}

export async function openStubSession(opts: {
  dir: string;
  replies: unknown[];
  extensions: unknown[];
  turnCeiling?: number;
}) {
  const faux = fauxProvider({ models: [{ id: 'stub' }] });
  faux.setResponses(opts.replies as FauxResponseStep[]);
  const models = buildModels(parseDeployment({
    defaultModel: 'unused/m',
    providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } },
  }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return openSession({
    dir: opts.dir,
    models,
    ...(opts.turnCeiling !== undefined && { turnCeiling: opts.turnCeiling }),
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: opts.extensions as never },
  });
}

export type StubSession = Awaited<ReturnType<typeof openStubSession>>;

/** Resolves with the first defined value `pick` finds in a durable doc, touching it first so watchDoc attaches cleanly. */
export async function watchFirst<T>(s: StubSession, doc: unknown, pick: (v: unknown) => T | undefined): Promise<T> {
  await s.root.commit(async (tx) => { await tx.doc(doc as never, s.root.id); }, ctx);
  const watch = (await s.harness.watchDoc(doc as never, s.root.id, ctx))!;
  try {
    return await new Promise<T>((resolve) => {
      const hit = () => pick(watch.value);
      if (hit() !== undefined) return resolve(hit()!);
      watch.start(async () => { if (hit() !== undefined) resolve(hit()!); });
    });
  } finally {
    await watch.stop();
  }
}
