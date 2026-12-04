import type { Context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import { AssistantEntry, configure, defineDoc, defineExtension, defineTask, defineTool, GenerationTask, hook, InboxDoc, type ConversationId, type Extension, type HookApi, type SettledSubmissionRecord } from '@earendil-works/pi-durable';
import { isRootOnlyExtension, isRootOnlyTool, registerPendingWork, whileWaiting, type ExtensionManifest } from '@quack/sdk';

export type { SubagentArgs, SubagentDetails } from './contract.ts';

/** A runaway guard on the children one session may ever start, not a setting; concurrency is bounded by the capacity gate. */
export const MAX_CHILDREN = 20;

/** Entry kind written into the parent conversation when a background subagent finishes. */
export const SUBAGENT_RESULT_KIND = 'subagent.result';

const CHILD_INSTRUCTIONS = 'You are a subagent working on one delegated task for a parent agent. Follow only the task prompt you were given and return your findings directly in your final reply. Do not submit, publish, or deliver final session artifacts.';

type ChildRun = { id: ConversationId; taskId: string; status: 'running' | 'done' | 'failed' | 'aborted' };
type CallsDoc = { calls: string[]; runs?: Record<string, ChildRun> };

/** The calls this session has admitted and their background runs, by tool task id, so reruns reuse children and yields know what is live. */
const Calls = defineDoc<CallsDoc>({
  kind: 'subagent.calls', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ calls: [] }), checkpointWhen: () => false,
});

const failure = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });
const hasRunning = (doc: Readonly<CallsDoc> | null | undefined) => Object.values(doc?.runs ?? {}).some((r) => r.status === 'running');
const hasQueuedResults = (inbox: Readonly<{ items: ReadonlyArray<{ mode: string; entry?: { kind?: string } }> }> | null | undefined) =>
  Boolean(inbox?.items.some((i) => i.mode === 'write' && i.entry?.kind === SUBAGENT_RESULT_KIND));
const formatResult = (id: string, ok: boolean, text: string) => (ok ? `[Subagent ${id} finished]\n${text}` : `[Subagent ${id} failed]\n${text}`);

registerPendingWork('subagent', async (api, ctx) => {
  const [calls, inbox] = await Promise.all([api.snapshot(Calls, api.conversationId, ctx), api.snapshot(InboxDoc, api.conversationId, ctx)]);
  return hasRunning(calls) || hasQueuedResults(inbox);
});

function waitOrAbort(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(() => { signal.removeEventListener('abort', onAbort); resolve(); }, (err) => { signal.removeEventListener('abort', onAbort); reject(err); });
  });
}

function answerText(entry: unknown): string {
  const message = (entry as { model?: Array<{ content: Parameters<typeof contentText>[0] }> } | undefined)?.model?.[0];
  return message ? contentText(message.content) : '';
}

async function runChild(child: { submit: (draft: { type: 'input'; content: string; requestId: string }, ctx: Context) => Promise<{ wait: (ctx: Context) => Promise<SettledSubmissionRecord> }> } | undefined, callKey: string, task: string, signal: AbortSignal, ctx: Context) {
  if (!child) return { ok: false, text: 'the subagent conversation was not found' };
  try {
    const sub = await child.submit({ type: 'input', content: task, requestId: `subagent:${callKey}` }, ctx);
    const settled = await sub.wait(ctx);
    return settled.status === 'done'
      ? { ok: true, answerId: settled.answer, text: '' }
      : { ok: false, text: `the subagent ended without an answer: ${settled.reason}` };
  } catch (err) {
    if (signal.aborted || ctx.abortSignal?.aborted) throw err;
    return { ok: false, text: `the subagent failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

type RunnerInput = { callKey: string; task: string };
type RunnerResult = { conversationId: string; ok: boolean };

// Conversation-owned durable runner so the tool call returns immediately while aborts, idle waits, and restarts still reach the child.
function createRunnerTask(notify: () => void) {
  return defineTask<RunnerInput, { phase: 'run' }, RunnerResult>({
    name: 'subagent.run',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(task, runtime, ctx) {
        const { callKey, task: brief } = task.input;
        const childId = (await runtime.snapshot(Calls, runtime.conversationId, ctx))?.runs?.[callKey]?.id;
        const [child, parent] = await Promise.all([
          childId !== undefined ? runtime.conversation(childId, ctx) : undefined,
          runtime.conversation(runtime.conversationId, ctx),
        ]);
        const outcome = await runChild(child, callKey, brief, runtime.signal, ctx);
        await runtime.commit(async (tx) => {
          const text = outcome.ok ? answerText(await tx.entry(AssistantEntry, outcome.answerId as never)) : outcome.text;
          const id = childId !== undefined ? String(childId) : callKey;
          await parent!.admit(tx, {
            type: 'write',
            requestId: `subagent-result:${callKey}`,
            entry: {
              kind: SUBAGENT_RESULT_KIND,
              data: { conversationId: id, callKey, ok: outcome.ok },
              model: [{ role: 'user', content: formatResult(id, outcome.ok, text), timestamp: runtime.now() }],
            },
          });
          const doc = await tx.doc(Calls, runtime.conversationId);
          if (doc.runs?.[callKey]) doc.runs[callKey] = { ...doc.runs[callKey], status: outcome.ok ? 'done' : 'failed' };
          return { status: 'terminal', outcome: { status: 'completed', result: { conversationId: id, ok: outcome.ok } } };
        }, ctx);
        notify();
      },
    },
    async abort(task, runtime, ctx) {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(Calls, runtime.conversationId);
        if (doc.runs?.[task.input.callKey]) doc.runs[task.input.callKey] = { ...doc.runs[task.input.callKey], status: 'aborted' };
        return { status: 'terminal', outcome: { status: 'aborted' } };
      }, ctx);
      notify();
    },
  });
}

async function waitForChildren(api: HookApi, waiters: Set<() => void>, ctx: Context): Promise<void> {
  if (!hasRunning(await api.snapshot(Calls, api.conversationId, ctx))) return;
  await whileWaiting(async () => {
    while (true) {
      let wake!: () => void;
      const next = new Promise<void>((r) => (wake = r));
      waiters.add(wake);
      try {
        if (!hasRunning(await api.snapshot(Calls, api.conversationId, ctx))) return;
        await waitOrAbort(next, ctx.abortSignal);
      } finally {
        waiters.delete(wake);
      }
    }
  });
}

/** The `subagent` tool: starts an isolated background child conversation and delivers its result back to the parent without pausing it. */
export function subagentExtension(): Extension {
  const waiters = new Set<() => void>();
  const notify = () => { for (const w of waiters) w(); };
  const runnerTask = createRunnerTask(notify);

  const extension: Extension = defineExtension({
    name: 'subagent',
    tasks: [runnerTask],
    tools: [defineTool({
      name: 'subagent',
      description: 'Start a subagent on a self-contained task in the background and return immediately so you can keep working. It sees none of this conversation, so the task must carry everything it needs. Its result arrives automatically when it finishes; if you finish first, your run waits for any still-running subagents. Call it several times in one turn to run independent tasks in parallel.',
      parameters: obj({ task: str({ minLength: 1, description: 'The whole brief' }) }, { open: true }),
      replay: 'safe',
      async execute(args, api, ctx) {
        const parentAgent = await api.agent(ctx);
        const removeExtensions = [extension, ...parentAgent.extensions.filter(isRootOnlyExtension)];
        const removeTools = parentAgent.tools.filter(isRootOnlyTool);
        const child = await api.commit(async (tx) => {
          const callKey = String(api.taskId);
          const doc = await tx.doc(Calls, api.conversationId);
          const existing = doc.runs?.[callKey];
          if (existing) return existing.id;
          if (doc.calls.length >= MAX_CHILDREN) return undefined;
          const runnerId = await tx.createTask(runnerTask, { callKey, task: args.task }, { ownership: { kind: 'conversation' } });
          const created = await tx.createConversation({ ownership: { kind: 'task', taskId: runnerId } });
          await configure(tx, created.id, {
            extensions: { remove: removeExtensions },
            ...(removeTools.length ? { tools: { remove: removeTools } } : {}),
            instructions: CHILD_INSTRUCTIONS,
          });
          doc.calls = [...doc.calls, callKey];
          doc.runs = { ...doc.runs, [callKey]: { id: created.id, taskId: String(runnerId), status: 'running' } };
          return created.id;
        }, ctx);
        if (child === undefined) return failure(`this session has already started ${MAX_CHILDREN} subagents`);
        const id = String(child);
        await api.details({ conversationId: id }, ctx);
        return { output: [{ type: 'text' as const, text: `Started subagent ${id}. Continue your own work; its result will arrive automatically when it finishes.` }] };
      },
    })],
    hooks: [hook(GenerationTask, {
      async onYield(_answer, api, ctx) {
        await waitForChildren(api, waiters, ctx);
        if (!hasQueuedResults(await api.snapshot(InboxDoc, api.conversationId, ctx))) return undefined;
        return { kind: 'continue', continue: 'Subagent result(s) arrived above. Incorporate them and continue.' };
      },
    })],
  });
  return extension;
}

/** Selected by name in an agent's extensions map; the entry takes no config. */
export const manifest: ExtensionManifest = { name: 'subagent', session: () => [subagentExtension()] };
