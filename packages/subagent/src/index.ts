import type { Context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import { AssistantEntry, configure, defineDoc, defineExtension, defineTask, defineTool, GenerationTask, hook, hookTask, InboxDoc, type ConversationHandle, type ConversationId, type Extension, type SettledSubmissionRecord, type TaskId, type Tx, type YieldDecision } from '@earendil-works/pi-durable';
import { isRootOnlyExtension, isRootOnlyTool, registerPendingWork, whileWaiting, type ExtensionManifest } from '@quack/sdk';

export type { SubagentArgs, SubagentDetails } from './contract.ts';

/** A runaway guard on the children one session may ever start, not a setting; concurrency is bounded by the capacity gate. */
export const MAX_CHILDREN = 20;

/** Entry kind written into the parent conversation when a background subagent finishes. */
export const SUBAGENT_RESULT_KIND = 'subagent.result';

const CHILD_INSTRUCTIONS = 'You are a subagent working on one delegated task for a parent agent. Follow only the task prompt you were given and return your findings directly in your final reply. Do not submit, publish, or deliver final session artifacts.';

type ChildRun = { id: ConversationId; taskId: TaskId; status: 'running' | 'done' | 'failed' | 'aborted' };
type CallsDoc = { calls: string[]; runs?: Record<string, ChildRun> };

/** The calls this session has admitted and their background runs, by tool task id, so reruns reuse children and yields know what is live. */
const Calls = defineDoc<CallsDoc>({
  kind: 'subagent.calls', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ calls: [] }), checkpointWhen: () => false,
});

const failure = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });
const runningRuns = (doc: Readonly<CallsDoc> | null | undefined) => Object.values(doc?.runs ?? {}).filter((r) => r.status === 'running');
const hasRunning = (doc: Readonly<CallsDoc> | null | undefined) => runningRuns(doc).length > 0;
const hasLiveRunning = (doc: Readonly<CallsDoc> | null | undefined, live: Set<TaskId>) => runningRuns(doc).some((r) => live.has(r.taskId));
const hasQueuedResults = (inbox: Readonly<{ items: ReadonlyArray<{ mode: string; entry?: { kind?: string } }> }> | null | undefined) =>
  Boolean(inbox?.items.some((i) => i.mode === 'write' && i.entry?.kind === SUBAGENT_RESULT_KIND));
const formatResult = (id: string, ok: boolean, text: string) => (ok ? `[Subagent ${id} finished]\n${text}` : `[Subagent ${id} failed]\n${text}`);

// Read Calls before InboxDoc so a concurrent runner commit (running -> done + write) cannot fall between the two snapshots.
registerPendingWork('subagent', async (api, ctx) => {
  if (hasRunning(await api.snapshot(Calls, api.conversationId, ctx))) return true;
  return hasQueuedResults(await api.snapshot(InboxDoc, api.conversationId, ctx));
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

async function admitResult(tx: Tx, parent: ConversationHandle, now: number, callKey: string, id: string, ok: boolean, text: string) {
  await parent.admit(tx, {
    type: 'write',
    requestId: `subagent-result:${callKey}`,
    entry: {
      kind: SUBAGENT_RESULT_KIND,
      data: { conversationId: id, callKey, ok },
      model: [{ role: 'user', content: formatResult(id, ok, text), timestamp: now }],
    },
  });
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
function createRunnerTask(live: Set<TaskId>, notify: () => void) {
  return defineTask<RunnerInput, { phase: 'run' }, RunnerResult>({
    name: 'subagent.run',
    version: 1,
    initial: () => ({ phase: 'run' }),
    phases: {
      async run(task, runtime, ctx) {
        live.add(task.id);
        try {
          const { callKey, task: brief } = task.input;
          let childId: ConversationId | undefined;
          let parent: ConversationHandle | undefined;
          let outcome: { ok: boolean; answerId?: unknown; text: string };
          try {
            childId = (await runtime.snapshot(Calls, runtime.conversationId, ctx))?.runs?.[callKey]?.id;
            const [child, p] = await Promise.all([
              childId !== undefined ? runtime.conversation(childId, ctx) : undefined,
              runtime.conversation(runtime.conversationId, ctx),
            ]);
            parent = p;
            outcome = await runChild(child, callKey, brief, runtime.signal, ctx);
          } catch (err) {
            if (runtime.signal.aborted || ctx.abortSignal?.aborted) throw err;
            parent ??= await runtime.conversation(runtime.conversationId, ctx);
            outcome = { ok: false, text: `the subagent failed: ${err instanceof Error ? err.message : String(err)}` };
          }
          await runtime.commit(async (tx) => {
            const text = outcome.ok ? answerText(await tx.entry(AssistantEntry, outcome.answerId as never)) : outcome.text;
            const id = childId !== undefined ? String(childId) : callKey;
            if (parent) await admitResult(tx, parent, runtime.now(), callKey, id, outcome.ok, text);
            const doc = await tx.doc(Calls, runtime.conversationId);
            if (doc.runs?.[callKey]) doc.runs[callKey] = { ...doc.runs[callKey], status: outcome.ok ? 'done' : 'failed' };
            return { status: 'terminal', outcome: { status: 'completed', result: { conversationId: id, ok: outcome.ok } } };
          }, ctx);
        } finally {
          live.delete(task.id);
          notify();
        }
      },
    },
    async abort(task, runtime, ctx) {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(Calls, runtime.conversationId);
        if (doc.runs?.[task.input.callKey]) doc.runs[task.input.callKey] = { ...doc.runs[task.input.callKey], status: 'aborted' };
        return { status: 'terminal', outcome: { status: 'aborted' } };
      }, ctx);
      live.delete(task.id);
      notify();
    },
  });
}

/** Waits while `stillWaiting` holds; `perWake` returns after one wake so a caller can re-check task records in a commit. */
async function waitWhile(waiters: Set<() => void>, stillWaiting: () => Promise<boolean>, signal?: AbortSignal, perWake = false): Promise<void> {
  if (!(await stillWaiting())) return;
  await whileWaiting(async () => {
    while (true) {
      let wake!: () => void;
      const next = new Promise<void>((r) => (wake = r));
      waiters.add(wake);
      try {
        if (!(await stillWaiting())) return;
        await waitOrAbort(next, signal);
        if (perWake) return;
      } finally {
        waiters.delete(wake);
      }
    }
  });
}

type ReconcileStep = { kind: 'reconciled' } | { kind: 'wait' } | { kind: 'decide'; decision: YieldDecision };

async function reconcileStep(tx: Tx, conversationId: ConversationId, parent: ConversationHandle | undefined, now: number, reconciled: boolean): Promise<ReconcileStep> {
  const doc = await tx.doc(Calls, conversationId);
  const inbox = await tx.doc(InboxDoc, conversationId);
  // Reconcile one stale entry per commit because parent.admit() reads tables before writing and cannot run twice in one tx.
  let liveCount = 0;
  for (const [callKey, run] of Object.entries(doc.runs ?? {})) {
    if (run.status !== 'running') continue;
    const rec = await tx.task(run.taskId);
    if (rec && rec.state.status !== 'completing' && rec.state.status !== 'terminal') { liveCount++; continue; }
    doc.runs![callKey] = { ...run, status: 'failed' };
    if (parent) await admitResult(tx, parent, now, callKey, String(run.id), false, 'the subagent task ended unexpectedly');
    return { kind: 'reconciled' };
  }
  if (liveCount > 0) return { kind: 'wait' };
  const hasResults = (reconciled && Boolean(parent)) || hasQueuedResults(inbox);
  return {
    kind: 'decide',
    decision: {
      continue: hasResults
        ? 'Subagent result(s) arrived above. Incorporate them and continue.'
        : 'Background subagent runs finished. Complete any remaining work and finish.',
    },
  };
}

// Reconciles Calls entries whose runner task ended externally (e.g. restartLimit fault), and waits on any still-live runner absent from `live` after a restart.
function createReconcileTask(waiters: Set<() => void>) {
  return defineTask<Record<string, never>, { phase: 'reconcile' }, YieldDecision>({
    name: 'subagent.reconcile',
    version: 1,
    initial: () => ({ phase: 'reconcile' }),
    phases: {
      async reconcile(_task, runtime, ctx) {
        const parent = await runtime.conversation(runtime.conversationId, ctx);
        let done = false;
        let reconciled = false;
        while (!done) {
          let waitLive = false;
          await runtime.commit(async (tx) => {
            const step = await reconcileStep(tx, runtime.conversationId, parent, runtime.now(), reconciled);
            if (step.kind === 'reconciled') { reconciled = true; return undefined; }
            if (step.kind === 'wait') { waitLive = true; return undefined; }
            done = true;
            return { status: 'terminal', outcome: { status: 'completed', result: step.decision } };
          }, ctx);
          if (waitLive) await waitWhile(waiters, async () => hasRunning(await runtime.snapshot(Calls, runtime.conversationId, ctx)), runtime.signal, true);
        }
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}

/** The `subagent` tool: starts an isolated background child conversation and delivers its result back to the parent without pausing it. */
export function subagentExtension(): Extension {
  const live = new Set<TaskId>();
  const waiters = new Set<() => void>();
  const notify = () => { for (const w of waiters) w(); };
  const runnerTask = createRunnerTask(live, notify);
  const reconcileTask = createReconcileTask(waiters);

  const extension: Extension = defineExtension({
    name: 'subagent',
    tasks: [runnerTask, reconcileTask],
    tools: [defineTool({
      name: 'subagent',
      description: 'Start a subagent on a self-contained task in the background and return immediately so you can keep working. It sees none of this conversation, so the task must carry everything it needs. Its result arrives automatically when it finishes; to wait for running subagents, stop calling tools and end your turn (never poll with bash or sleep). Call it several times in one turn to run independent tasks in parallel.',
      parameters: obj({ task: str({ minLength: 1, description: 'The whole brief' }) }, { open: true }),
      replay: 'safe',
      async execute(args, api, ctx) {
        const parentAgent = await api.agent(ctx);
        const removeExtensions = [extension, ...parentAgent.extensions.filter(isRootOnlyExtension)];
        const removeTools = parentAgent.extensions.flatMap((e) => e.tools ?? []).filter(isRootOnlyTool);
        let startedTask: TaskId | undefined;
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
          doc.runs = { ...doc.runs, [callKey]: { id: created.id, taskId: runnerId, status: 'running' } };
          startedTask = runnerId;
          return created.id;
        }, ctx);
        if (startedTask !== undefined) live.add(startedTask);
        if (child === undefined) return failure(`this session has already started ${MAX_CHILDREN} subagents`);
        const id = String(child);
        await api.details({ conversationId: id }, ctx);
        return { output: [{ type: 'text' as const, text: `Started subagent ${id}. Continue your own work, or stop calling tools and end your turn to wait (never poll); its result will arrive automatically when it finishes.` }] };
      },
    })],
    hooks: [hook(GenerationTask, {
      async onYield(_answer, api, ctx) {
        await waitWhile(waiters, async () => hasLiveRunning(await api.snapshot(Calls, api.conversationId, ctx), live), ctx.abortSignal);
        if (hasRunning(await api.snapshot(Calls, api.conversationId, ctx))) return { kind: 'tasks', tasks: [hookTask(reconcileTask, {})] };
        if (!hasQueuedResults(await api.snapshot(InboxDoc, api.conversationId, ctx))) return undefined;
        return { kind: 'continue', continue: 'Subagent result(s) arrived above. Incorporate them and continue.' };
      },
    })],
  });
  return extension;
}

// Public-safe: spawns in-process child conversations that inherit the parent session's trust-filtered extensions.
export const manifest: ExtensionManifest = {
  name: 'subagent',
  description: 'Spawns isolated child agent sessions for delegated tasks',
  trust: 'public',
  session: () => [subagentExtension()],
};
