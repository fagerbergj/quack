import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import type { Extension } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { manifest as judgeManifest, type JudgeConfig } from '@quack/judge';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { isPublicAddress, researchSessionExtensions } from '../src/index.ts';

export const loopbackOk = (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip);

export const toolCall = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });

export async function withExaKey<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.QUACK_EXA_API_KEY;
  if (value === undefined) delete process.env.QUACK_EXA_API_KEY;
  else process.env.QUACK_EXA_API_KEY = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.QUACK_EXA_API_KEY;
    else process.env.QUACK_EXA_API_KEY = prev;
  }
}

export async function openResearchSession(opts: {
  dir: string;
  steps?: FauxResponseStep[];
  config?: Parameters<typeof researchSessionExtensions>[0] & JudgeConfig;
  deps?: Parameters<typeof researchSessionExtensions>[1];
  extra?: Extension[];
  withJudge?: boolean;
  now?: () => Date;
}) {
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  if (opts.steps) faux.setResponses(opts.steps);
  const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
  models.setProvider(faux.provider);
  const { maxRevisions, ...research } = opts.config ?? {};
  const judge: Extension[] = [];
  if (opts.withJudge !== false) {
    const jf = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
    jf.setResponses(Array.from({ length: 200 }, () => () => fauxAssistantMessage(JSON.stringify({ choice: 'no', confidence: 1, reason: 'ok' }))));
    models.setProvider(jf.provider);
    judge.push(...(await judgeManifest.session!({ judgeModel: { provider: 'judge', modelId: 'j' }, maxRevisions }, {}, [])));
  }
  const m = faux.getModel();
  const session = await openSession({
    dir: opts.dir,
    models,
    ...(opts.now && { now: opts.now }),
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...judge, ...researchSessionExtensions(research, opts.deps), ...(opts.extra ?? [])] },
  });
  return { session, faux, model: { provider: m.provider, modelId: m.id } };
}
