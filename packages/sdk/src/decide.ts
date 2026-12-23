import type { Context } from '@earendil-works/chord/context';
import { contentText, type Message } from '@earendil-works/pi-ai';
import { configure, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { retryModelCall, type RetrySeams } from './model-retry.ts';
import { observeGeneration } from './signals.ts';

export type DecisionPoint = {
  /** Unique within the calling task; the decision is memoized under it, so a replay returns the same answer. */
  name: string;
  question: string;
  options: string[];
  evidence?: string;
  /** Card copy; `options` stay the plain labels an answer must match, so these only change how the question reads. */
  /** Mirrors Claude Code's AskUserQuestion: `header` chip, options as label + description. */
  header?: string;
  title?: string;
  detail?: string;
  /** One-line description (the trade-off) per option label. */
  optionDescriptions?: Record<string, string>;
  /** Index into `options` of the recommended one. */
  suggested?: number;
  /** Lets the person answer in their own words, or add a note to an option; only for callers that read `text` and `note`. */
  freeText?: boolean;
  /** Below this confidence a resolver's answer escalates to the next resolver. */
  minConfidence?: number;
};

/** `text` is a free-text answer (then `choice` repeats it); `note` rides with a listed choice. */
export type Decision = { choice: string; confidence: number; reason: string; resolver: string; note?: string; text?: string };

export type Resolver = {
  id: string;
  /** Returns undefined to escalate. */
  resolve(point: DecisionPoint, api: ToolExecutionApi, ctx: Context): Promise<Omit<Decision, 'resolver'> | undefined>;
};

export function prompt(point: DecisionPoint): string {
  const options = point.options.map((o) => `- ${o}`).join('\n');
  const evidence = point.evidence ? `\n\nEvidence:\n${point.evidence}` : '';
  return `Decision: ${point.question}\n\nOptions:\n${options}${evidence}\n\nAnswer with one JSON object and nothing else: {"choice": "<one option exactly>", "confidence": <0 to 1>, "reason": "<one sentence>"}`;
}

/** Parses a resolver's reply; undefined when it is not a valid answer to this point. */
export function parseDecision(text: string, point: DecisionPoint): Omit<Decision, 'resolver'> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const { choice, confidence, reason } = JSON.parse(text.slice(start, end + 1));
    if (!point.options.includes(choice) || typeof confidence !== 'number' || confidence < 0 || confidence > 1) return undefined;
    return { choice, confidence, reason: typeof reason === 'string' ? reason : '' };
  } catch {
    return undefined;
  }
}

// Runs the chain until a resolver answers with enough confidence (GATE-1, GATE-2); undefined when every resolver escalated.
export async function decide(api: ToolExecutionApi, point: DecisionPoint, resolvers: Resolver[], ctx: Context): Promise<Decision | undefined> {
  const key = `decision:${point.name}`;
  const done = await api.memo<Decision>(key, ctx);
  if (done) return done;
  for (const r of resolvers) {
    const answer = await r.resolve(point, api, ctx);
    if (answer && answer.confidence >= (point.minConfidence ?? 0)) return api.memo<Decision>(key, { ...answer, resolver: r.id }, ctx);
  }
  return undefined;
}

type Tx = Parameters<Parameters<ToolExecutionApi['commit']>[0]>[0];

// The entry just before the newest assistant message: the in-flight tool round would leave unanswered tool calls in a fork.
async function completeTranscriptEnd(tx: Tx, conversationId: ToolExecutionApi['conversationId']) {
  let seen = false;
  let cursor: Parameters<Tx['scanEntries']>[2];
  do {
    const page = await tx.scanEntries({ conversationId, order: 'descending' }, 64, cursor);
    for (const e of page.items) {
      if (seen) return e.id;
      seen = e.kind === 'pi.assistant';
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}

// Default resolver: the session's own model on a fork of the live transcript, tools off, so it sees everything and reuses the cache.
export const sessionModel: Resolver = {
  id: 'session',
  async resolve(point, api, ctx) {
    const forkKey = `decision-fork:${point.name}`;
    let forkId = await api.memo<number>(forkKey, ctx);
    if (!forkId) {
      const created = await api.commit(async (tx) => {
        const at = await completeTranscriptEnd(tx, api.conversationId);
        if (at === undefined) return undefined;
        const fork = await tx.forkConversation(api.conversationId, at, { ownership: { kind: 'task', taskId: api.taskId } });
        await configure(tx, fork.id, { tools: [] });
        return Number(fork.id);
      }, ctx);
      // No complete transcript yet (nothing the model said to fork from): escalate to the next resolver.
      if (created === undefined) return undefined;
      forkId = await api.memo<number>(forkKey, created, ctx);
    }
    const fork = await api.conversation(forkId as never, ctx);
    if (!fork) return undefined;
    const submission = await fork.submit({ type: 'input', content: prompt(point), requestId: forkKey }, ctx);
    const settled = await submission.wait(ctx);
    if (settled.status !== 'done') return undefined;
    const answer = settled.answer === undefined ? undefined : await api.commit((tx) => tx.entry(settled.answer!), ctx);
    const message = (answer as { model?: Message[] } | undefined)?.model?.[0];
    return message && 'content' in message ? parseDecision(contentText(message.content as never), point) : undefined;
  },
};

/** A named model asked with only the question and evidence, such as a dedicated decision model (GATE-4). */
export function modelResolver(provider: string, modelId: string, seams?: RetrySeams): Resolver {
  return {
    id: `${provider}/${modelId}`,
    async resolve(point, api, ctx) {
      const model = api.models.getModel(provider, modelId);
      if (!model) return undefined;
      const request = { provider: model.provider, modelId: model.id, signal: ctx.abortSignal, messages: [{ role: 'user' as const, content: prompt(point), timestamp: api.now() }] };
      const reply = await retryModelCall(`${provider}/${modelId}`, (fetch) => observeGeneration(request, (r) => api.models.completeSimple(model, r, { signal: ctx.abortSignal, fetch })), ctx.abortSignal, seams);
      if (reply.stopReason === 'error') {
        console.error(`decide: ${provider}/${modelId} answered with an error: ${reply.errorMessage}`);
        return undefined;
      }
      return parseDecision(contentText(reply.content), point);
    },
  };
}

/** The agent's own model asked with only the question and evidence: an independent view, as a checker should have. */
export const agentModel: Resolver = {
  id: 'agent-model',
  async resolve(point, api, ctx) {
    const ref = (await api.agent(ctx)).model;
    return ref ? modelResolver(ref.provider, ref.modelId).resolve(point, api, ctx) : undefined;
  },
};
