import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText, type ImageContent, type MutableModels, type ThinkingLevel } from '@earendil-works/pi-ai';
import { AssistantEntry, createRegistry, defineDoc, defineExtension, GenerationTask, Harness, hook, InboxDoc, LiveDoc, section, type Conversation, type ConversationRetryPolicy, type Extension, type Report, type SetTimer, type UserInput } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { actionable, activateSkills, Approvals, Failures, MODEL_RETRY, modelWait, pendingApprovals, Questions, skillsOf, withdrawApprovals, withdrawForMessages, type DispatchingExtension, type ModelWait, type Principal, type SubmitResult } from '@quack/sdk';
import { loopGuardExtension } from './loop-guard.ts';
import { cutOffExtension } from './cut-off.ts';
import { unknownToolExtension } from './unknown-tool.ts';
import { runCeilingExtension, TURN_CEILING } from './run-ceiling.ts';
import { CANNOT_SEE_IMAGES } from './images.ts';
import { LifecycleStream, recordTurn } from './lifecycle.ts';
import { outageRetry, resumeModelFault, watchModelFaults } from './model-fault.ts';
import { PolicyExecutionEnv, sessionPolicy, type ExecPolicy } from './exec.ts';
import { transcriptOf } from './export.ts';
import { createIdleCompactor, idleCompactionBudget, type CompactionConfig, type IdleCompactor } from './idle-compact.ts';

const ctx = BACKGROUND_CONTEXT;

export type AgentSpec = {
  model: { provider: string; modelId: string };
  reasoningEffort?: ThinkingLevel;
  extensions?: Extension[];
  instructions?: string;
  /** From the agent's bundle: shortens the deployment's command timeout, never lengthens it. */
  commandTimeoutSeconds?: number;
  /** Optional idle compaction policy derived against the model's contextWindow. */
  compaction?: CompactionConfig;
};

/** The date line of every run's system prompt; a section is resent only when its text changes, so it costs one entry per day. */
export const clockExtension = (timeZone: string, now: () => Date) =>
  defineExtension({
    name: 'clock',
    sections: [section('date', () => `Today is ${formatDate(now(), timeZone)} (${timeZone}).`, { tag: false })],
  });

function formatDate(d: Date, timeZone: string): string {
  const part = (type: string) => new Intl.DateTimeFormat('en-US', { timeZone, [type]: type === 'year' ? 'numeric' : type === 'weekday' ? 'long' : '2-digit' }).formatToParts(d).find((p) => p.type === type)!.value;
  return `${part('weekday')}, ${part('year')}-${part('month')}-${part('day')}`;
}

/** Who stopped or changed queued work, for the log line: the principal the distributor named, another service, or the run ceiling. */
export type Caller = Principal | 'service' | 'run-ceiling';

const REPORTED = new Set(['task_interrupted', 'task_faulted', 'extension_error', 'host_error']);

/** The log line for a harness report worth an operator's attention (an interrupted task otherwise ends without a trace); null for the rest. */
export function reportLine({ error, ...info }: Report): string | null {
  if (!REPORTED.has(info.kind)) return null;
  const at = info as { task?: { kind: string }; extension?: string; callback?: string; reason?: string };
  const where = [at.task && `task=${at.task.kind}`, at.extension && `extension=${at.extension}`, at.callback && `callback=${at.callback}`, at.reason && `reason=${at.reason}`].filter(Boolean);
  return `session: ${[info.kind, ...where].join(' ')}: ${error instanceof Error ? error.message : String(error)}`;
}

/** Maps each active coalesceKey to the queued follow-up submission id it last created, so a newer status update replaces an unread older one. */
const QueuedCoalesce = defineDoc<{ keys: Record<string, { id: string; requestId?: string }> }>({
  kind: 'quack.queued-coalesce', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ keys: {} }), checkpointWhen: (v) => Object.keys(v.keys).length === 0,
});

// One process owns one session: its SQLite log is the only source of truth.
/** The follow-ups waiting for the run to answer, with their text: the inbox item itself is the durable queue. */
export async function queuedOf(harness: Harness, root: Conversation) {
  const inbox = await harness.snapshot(InboxDoc, root.id, ctx);
  return (inbox?.items ?? []).flatMap((i) => (i.mode === 'followUp' ? [{ id: String(i.id), text: contentText(i.content as Parameters<typeof contentText>[0]), content: i.content as UserInput }] : []));
}

async function syncRootAgent(harness: Harness, spec: AgentSpec, models: MutableModels): Promise<Conversation> {
  const thinkingLevel = spec.reasoningEffort ?? 'off';
  const budget = idleCompactionBudget(spec.compaction, models.getModel(spec.model.provider, spec.model.modelId)?.contextWindow);
  const compaction = budget ? { keepRecentTokens: budget.keepRecentTokens } : undefined;
  const agent = { model: spec.model, instructions: spec.instructions, ...(spec.reasoningEffort && { thinkingLevel: spec.reasoningEffort }), ...(compaction && { compaction }) };
  const root = await harness.root(ctx, { agent });
  // A session reopened under a newer definition takes its model, reasoningEffort, instructions and compaction policy; its history stays.
  const current = await root.agent(ctx);
  const stale = current.instructions !== agent.instructions
    || current.model?.provider !== agent.model.provider
    || current.model?.modelId !== agent.model.modelId
    || current.thinkingLevel !== thinkingLevel
    || current.compaction?.keepRecentTokens !== compaction?.keepRecentTokens;
  if (stale) await root.configure({ model: agent.model, instructions: agent.instructions ?? null, thinkingLevel: spec.reasoningEffort ?? null, compaction: compaction ?? null }, ctx);
  return root;
}

export async function openSession(opts: { dir: string; models: MutableModels; agent: AgentSpec; exec?: ExecPolicy; timeZone?: string; now?: () => Date; setTimer?: SetTimer; retry?: Partial<ConversationRetryPolicy>; /** How long a run waits out a failing model endpoint; absent keeps MODEL_RETRY's few minutes, as a session with no deployment behind it should. */ outageHours?: number; /** Test seam: model responses one run may take (default TURN_CEILING). */ turnCeiling?: number; /** Test seam: idle window before idle compaction triggers. */ idleCompactMs?: number; log?: (line: string) => void; /** The session's key, for log lines. */ key?: string }) {
  const registry = createRegistry();
  registry.install(clockExtension(opts.timeZone ?? 'America/New_York', opts.now ?? (() => new Date())));
  registry.install(loopGuardExtension());
  registry.install(cutOffExtension());
  // The sink needs the harness, which opens after the registry; hooks only call it once a run is going.
  let open: Harness | undefined;
  let turnsOf: Conversation | undefined;
  let idleCompact: IdleCompactor | undefined;
  const log = opts.log ?? console.error;
  const note = (event: string, fields: Record<string, unknown>) => log(JSON.stringify({ event: `session.${event}`, key: opts.key, ...fields }));
  registry.install(unknownToolExtension(async (id) => (await (await open!.conversation(id, ctx))!.agent(ctx)).tools.map((t) => t.name)));
  registry.install(runCeilingExtension(opts.turnCeiling ?? TURN_CEILING, {
    async record(id, run, error) {
      const conversation = await open!.conversation(id, ctx);
      await conversation!.commit(async (tx) => { (await tx.doc(Failures, id)).items.runaway = { error, run: Number(run) || 0, at: Date.now() }; }, ctx);
      // Not awaited: the abort waits for the hook's own task to settle.
      if (error) void stopRun(conversation!).then((r) => note('abort', { caller: 'run-ceiling', ...r }), () => undefined);
    },
  }));
  // A tool round's end goes in the root's lifecycle stream, the catalog's outbox, as turn.ended (lifecycle channel v10).
  registry.install(defineExtension({ name: 'turn-ends', hooks: [hook(GenerationTask, {
    async afterTools(assistant, _results, api) {
      const root = turnsOf;
      if (api.conversationId !== root?.id) return undefined;
      await root.commit(async (tx) => recordTurn(await tx.doc(LifecycleStream, root.id), String(assistant), +(opts.now?.() ?? Date.now())), ctx);
      return undefined;
    },
    async afterRun(_run, api) {
      const root = turnsOf;
      if (api.conversationId === root?.id && idleCompact) {
        await idleCompact.recordActivity().catch(() => undefined);
        void root.waitForIdle(ctx).then(() => idleCompact?.check()).catch(() => undefined);
      }
      return undefined;
    },
  })] }));
  for (const ext of opts.agent.extensions ?? []) registry.install(ext);
  const storage = await openNodeSqliteStorage(join(opts.dir, 'session.sqlite'));
  // The session's workspace lives beside its log on the same volume, so both move and expire together (RUN-2).
  const workspace = join(opts.dir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const sees = !!opts.models.getModel(opts.agent.model.provider, opts.agent.model.modelId)?.input.includes('image');
  const env = ({ cwd }: { cwd?: string }) => new PolicyExecutionEnv({ cwd: cwd ?? workspace, policy: sessionPolicy(opts.exec, opts.agent.commandTimeoutSeconds) });
  const retry = { ...(opts.outageHours === undefined ? MODEL_RETRY : outageRetry(opts.outageHours)), ...opts.retry };
  const onReport = (report: Report) => {
    const line = reportLine(report);
    if (line) log(line);
  };
  const harness = await Harness.open(storage, {
    models: opts.models,
    registry,
    env,
    onReport,
    // A test drives sleeps on a fake clock: the Harness reads the same `now` and arms its timers through `setTimer`.
    ...(opts.now && { now: () => +opts.now!() }),
    ...(opts.setTimer && { setTimer: opts.setTimer }),
    // A failed run starts the inputs queued behind it instead of leaving them queued with nothing to run them;
    // queued steers and follow-ups reach the model together in one turn, not one per turn.
    settings: { retry, afterFailedRun: 'continue', steeringMode: 'all', followUpMode: 'all' },
  }, ctx);
  open = harness;
  const root = await syncRootAgent(harness, opts.agent, opts.models);
  turnsOf = root;
  idleCompact = opts.agent.compaction?.idle?.enabled
    ? createIdleCompactor({ harness, root, models: opts.models, compaction: opts.agent.compaction, now: opts.now ? () => +opts.now!() : undefined, setTimer: opts.setTimer, idleMs: opts.idleCompactMs })
    : undefined;
  harness.resume();
  await watchModelFaults(harness, root, log, { provider: opts.agent.model.provider, retry, now: () => +(opts.now?.() ?? Date.now()) });
  // A process that stopped mid-abort left the queue with nothing to run it. A close ends the wait; a storage error reaches onReport.
  void root.waitForIdle(ctx).then(async () => { await startQueued(root, false); idleCompact?.check(); }).catch(() => undefined);

  // Stops the conversation's current work only. Conversation.abort() withdraws queued inputs, so this aborts the work's
  // tasks instead and lets the inputs queued behind it start the next run.
  async function stopRun(c: Conversation) {
    const inputs = (await harness.snapshot(LiveDoc, c.id, ctx))?.run?.inputs ?? [];
    const top = (await harness.inspect(ctx)).tasks.map((t) => t.record).filter((t) => t.conversationId === c.id && t.owner === undefined && !t.background);
    await Promise.all(top.map((t) => harness.abortTask(t.id, ctx)));
    await Promise.all(top.map((t) => harness.waitForTask(t.id, ctx)));
    // The stopped calls can act on no approval any more, a held approve included; withdrawn now, none keeps reading as waiting.
    await withdrawEnded();
    // A run that answered before its abort mark landed settled its inputs done; only those the abort settled count.
    const settled = await Promise.all(inputs.map(async (id) => (await (await harness.submission(id, ctx))?.status(ctx))));
    const aborted = settled.filter((r) => r?.status === 'unanswered' && r.reason === 'aborted').map((r) => String(r!.id));
    return { aborted, ...(await startQueued(c, true)) };
  }

  // A continue places the queued inputs, oldest first, as the next run's input; in one commit, so a racing input or withdraw wins cleanly.
  // A run that went live during the abort (the stopped run answered first and its end placed the queue) is the next run already.
  function startQueued(c: Conversation, closing: boolean) {
    return c.commit(async (tx) => {
      const kept = (await tx.doc(InboxDoc, c.id)).items.filter((i) => i.mode !== 'write').map((i) => String(i.id));
      const run = (await tx.doc(LiveDoc, c.id)).run;
      if (run) return { kept, queue: 'placed by the run already going', running: run.inputs.map(String) };
      // The stopped run's questions close before the next run starts, so a question that run asks stays open.
      if (closing) for (const q of Object.values((await tx.doc(Questions, c.id)).items)) if (!q.answer) q.closed = true;
      if (kept.length) await c.admit(tx, { type: 'continue' });
      return { kept, queue: kept.length ? 'started the next run' : 'empty' };
    }, ctx);
  }

  const dispatch = (opts.agent.extensions as DispatchingExtension[] | undefined)?.find((e) => e.dispatch)?.dispatch;
  const resume = (opts.agent.extensions as DispatchingExtension[] | undefined)?.find((e) => e.resume)?.resume;
  const sessionSkills = skillsOf(opts.agent.extensions);

  async function answerText(entryId: unknown): Promise<string> {
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, entryId as never), ctx);
    const message = (entry as { model?: { content: Parameters<typeof contentText>[0] }[] } | undefined)?.model?.[0];
    return message ? contentText(message.content) : '';
  }

  // Withdraws each approval whose task left the live tasks unconsumed. The rows are read before the tasks: a task exists
  // before its approval, so an id read first and missing from the tasks read after names a task that has ended.
  async function withdrawEnded(): Promise<void> {
    const open = Object.entries((await harness.snapshot(Approvals, root.id, ctx))?.items ?? {}).filter(([, a]) => actionable(a)).map(([id]) => id);
    if (!open.length) return;
    const live = new Set((await harness.inspect(ctx)).tasks.map((t) => String(t.record.id)));
    const ended = new Set(open.filter((id) => !live.has(id)));
    if (!ended.size) return;
    const at = +(opts.now?.() ?? Date.now());
    const gone = await root.commit(async (tx) => withdrawApprovals(await tx.doc(Approvals, root.id), (id) => ended.has(id), { at, reason: 'task_ended', supersededBy: null }), ctx);
    if (gone.length) note('withdraw-approvals', { reason: 'task_ended', approvals: gone });
  }

  // A steer, or a person's follow-up, queued behind a waiting approval withdraws it in the commit that queues it, so a later verdict is refused.
  // `by` is the principal the distributor named; a service's follow-up names none and queues as before.
  // When `coalesceKey` is set on a follow-up, any older unread follow-up queued under the same key (from a different requestId) is withdrawn first.
  async function admit(content: UserInput, requestId?: string, whenBusy?: 'steer' | 'followUp', by?: Principal, coalesceKey?: string) {
    if (coalesceKey && whenBusy !== 'steer') {
      const prev = (await harness.snapshot(QueuedCoalesce, root.id, ctx))?.keys[coalesceKey];
      if (prev && (!requestId || prev.requestId !== requestId) && (await queuedOf(harness, root)).some((q) => q.id === prev.id)) {
        await (await harness.submission(prev.id as never, ctx))?.abort(ctx);
      }
    }
    const at = +(opts.now?.() ?? Date.now());
    const [id, gone] = await root.commit(async (tx) => {
      const sid = await root.admit(tx, { type: 'input', content, requestId, whenBusy });
      if (coalesceKey) {
        const inbox = await tx.doc(InboxDoc, root.id);
        const queuedIds = new Set(inbox.items.filter((i) => i.mode === 'followUp').map((i) => String(i.id)));
        const coal = await tx.doc(QueuedCoalesce, root.id);
        for (const k of Object.keys(coal.keys)) if (!queuedIds.has(coal.keys[k]!.id)) delete coal.keys[k];
        if (queuedIds.has(String(sid))) coal.keys[coalesceKey] = { id: String(sid), ...(requestId && { requestId }) };
      }
      return [sid, await withdrawForMessages(tx, root.id, await tx.doc(Approvals, root.id), at, { person: by ? String(sid) : undefined })] as const;
    }, ctx);
    if (gone.length) note('withdraw-approvals', { reason: 'steered', approvals: gone });
    return id;
  }

  // True when every task that can run is a gated tool waiting for a verdict; a verdict wakes the process through the normal request path.
  async function onlyAwaitingHumans(): Promise<boolean> {
    const live = (await harness.inspect(ctx)).tasks.filter((t) => t.state.kind === 'running' || t.state.kind === 'pending');
    const pending = new Set((await pendingApprovals(root, ctx)).map((a) => a.id));
    return live.length > 0 && live.every((t) => pending.has(String(t.record.id)));
  }

  let metaWrites = Promise.resolve();
  return {
    harness,
    workspace,
    root,
    withdrawEnded,
    // For the idle sweep: `busy` is work that must keep the process, `wakeAt` the earliest sleep to be woken for.
    async standing() {
      const { active, at: harnessAt } = harness.wake();
      const idleAt = idleCompact?.wakeAt();
      const wakeAt = harnessAt === undefined ? idleAt : idleAt === undefined ? harnessAt : Math.min(harnessAt, idleAt);
      const waitingOnHuman = active && (await onlyAwaitingHumans());
      const waiting = modelWait.get();
      return { busy: active && !waitingOnHuman, waitingOnHuman, wakeAt, waiting, note: waitNote(waiting) };
    },
    // The caller's name for the session; the first one sticks, and the distributor lists it ahead of the first message.
    async recordTitle(title: string) {
      await writeFile(join(opts.dir, 'title'), title.replace(/\s+/g, ' ').trim().slice(0, 200), { flag: 'wx' }).catch(() => undefined);
    },
    // Data the UI reads beside the transcript; one record per `id`, a later one replacing the earlier.
    // Best effort, a failed write dropped; writes run in turn so records arriving together all land, and a renamed unique temp file survives a crash.
    recordMeta(record: Record<string, unknown>) {
      const write = metaWrites.then(async () => {
        try {
          const kept = (await this.meta()).filter((r) => r.id !== record.id);
          const file = join(opts.dir, 'meta.json');
          const temp = `${file}.${randomUUID()}.tmp`;
          await writeFile(temp, JSON.stringify([...kept, record]));
          await rename(temp, file).catch(async (err) => { await rm(temp, { force: true }); throw err; });
        } catch {
          // the review runs without fresh meta
        }
      });
      metaWrites = write;
      return write;
    },
    async meta(): Promise<Array<Record<string, unknown>>> {
      try {
        const found: unknown = JSON.parse(await readFile(join(opts.dir, 'meta.json'), 'utf8'));
        return Array.isArray(found) ? found : [];
      } catch {
        return [];
      }
    },
    // The newest `limit` person and assistant messages (skipping empty tool-call assistant turns), oldest first.
    // `conversation` reads another of this session's conversations; HTTP callers check it with `readable` first.
    async messages(limit: number, conversation?: string): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
      const found: Array<{ role: 'user' | 'assistant'; text: string }> = [];
      let cursor: unknown;
      do {
        const page = await root.commit((tx) => tx.scanEntries({ conversationId: (conversation ?? root.id) as never, order: 'descending' }, 64, cursor as never), ctx);
        for (const e of page.items) {
          const m = e.model?.[0] as { content?: Parameters<typeof contentText>[0] } | undefined;
          if ((e.kind !== 'pi.user' && e.kind !== 'pi.assistant') || !m?.content || found.length >= limit) continue;
          const text = contentText(m.content);
          if (e.kind === 'pi.assistant' && !text.trim()) continue;
          found.push({ role: e.kind === 'pi.user' ? 'user' : 'assistant', text });
        }
        cursor = page.next as never;
      } while (cursor && found.length < limit);
      return found.reverse();
    },
    // The root or a created child such as a subagent's; a fork (a decision's) is task-owned too, so creation is the test, not ownership.
    async readable(conversation: string): Promise<boolean> {
      if (conversation === String(root.id)) return true;
      const found = await root.commit((tx) => tx.conversation(conversation as never), ctx);
      return Boolean(found?.owner && !found.parent);
    },
    transcript: () => transcriptOf(root),
    async queued() {
      return (await this.queuedItems()).map(({ id, text }) => ({ id, text }));
    },
    queuedItems: () => queuedOf(harness, root),
    // Stops the current run; input queued behind it is kept and starts the next run.
    async abort(caller: Caller) {
      const result = await stopRun(root);
      note('abort', { caller, ...result });
      return result;
    },
    // Withdraws a queued follow-up; false when the run already took it. With `steer`, sends its text again as a steer.
    async withdraw(id: string, steer = false, caller: Caller = 'service'): Promise<boolean> {
      const item = (await this.queuedItems()).find((q) => q.id === id);
      const submission = item && (await harness.submission(id as never, ctx));
      const removed = !!item && (await submission!.abort(ctx)) === 'aborted';
      const steered = removed && steer ? (await this.submitContent(item.content, undefined, false, 'steer')).submissionId : undefined;
      note(steer ? 'steer' : 'withdraw', { caller, submission: id, queue: removed ? 'removed' : 'not queued', ...(steered && { steered }) });
      return removed;
    },
    // With `steer`, promotes every queued follow-up to a steer in one atomic commit (withdrawing any waiting approval and starting if idle) so all reach the next step together; otherwise withdraws every queued follow-up.
    async unqueueAll(steer = false, caller: Caller = 'service'): Promise<number> {
      if (!steer) {
        const items = await this.queuedItems();
        let removed = 0;
        for (const item of items) {
          const submission = await harness.submission(item.id as never, ctx);
          if (submission && (await submission.abort(ctx)) === 'aborted') removed++;
        }
        note('withdraw-all', { caller, count: removed });
        return removed;
      }
      const at = +(opts.now?.() ?? Date.now());
      const [count, gone] = await root.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, root.id);
        let promoted = 0;
        for (const item of inbox.items) {
          if (item.mode === 'followUp') { item.mode = 'steer'; promoted++; }
        }
        if (!promoted) return [0, [] as string[]] as const;
        const approvalsGone = await withdrawForMessages(tx, root.id, await tx.doc(Approvals, root.id), at);
        if (!(await tx.doc(LiveDoc, root.id)).run) await root.admit(tx, { type: 'continue' });
        return [promoted, approvalsGone] as const;
      }, ctx);
      if (gone.length) note('withdraw-approvals', { reason: 'steered', approvals: gone });
      note('steer-all', { caller, count });
      return count;
    },
    // Images ride in the user message, so the transcript shows them after a reload; a model without image input is refused.
    // `by` is the principal the distributor named on the request; none means a service sent it.
    activateSkills: (names: readonly string[]) => activateSkills(root, sessionSkills, names, ctx),
    async submit(input: string, requestId?: string, wait = false, whenBusy?: 'steer' | 'followUp', images: ImageContent[] = [], by?: Principal, skills?: readonly string[], coalesceKey?: string): Promise<SubmitResult> {
      if (!images.length) return this.submitContent(input, requestId, wait, whenBusy, by, skills, coalesceKey);
      if (!sees) throw new Error(CANNOT_SEE_IMAGES);
      return this.submitContent([...(input ? [{ type: 'text' as const, text: input }] : []), ...images], requestId, wait, whenBusy, by, skills, coalesceKey);
    },
    async submitContent(content: UserInput, requestId?: string, wait = false, whenBusy?: 'steer' | 'followUp', by?: Principal, skills?: readonly string[], coalesceKey?: string): Promise<SubmitResult> {
      if (skills?.length) await activateSkills(root, sessionSkills, skills, ctx);
      const taken = typeof content === 'string' ? await dispatch?.({ harness, root }, content, requestId, wait) : undefined;
      if (taken) return taken;
      const submission = (await harness.submission(await admit(content, requestId, whenBusy, by, coalesceKey), ctx))!;
      const record = wait ? await submission.wait(ctx) : await submission.status(ctx);
      const submissionId = String(record.id);
      if (record.status === 'done') return { submissionId, status: 'done', answer: await answerText(record.answer) };
      if (record.status === 'unanswered') return { submissionId, status: 'unanswered', reason: String(record.reason), detail: record.detail === undefined ? undefined : typeof record.detail === 'string' ? record.detail : JSON.stringify(record.detail) };
      return { submissionId, status: record.status };
    },
    resume: async () => (await resume?.({ harness, root })) ?? (await resumeModelFault(root, harness)),
    close: async () => {
      idleCompact?.stop();
      await harness.close(ctx);
    },
  };
}

const waitNote = (w: ModelWait | null) => (!w ? null : w.error ? `Waiting to retry ${w.provider}: ${w.error}` : `Waiting for model capacity (${w.ahead} ahead)`);

export type Session = Awaited<ReturnType<typeof openSession>>;
