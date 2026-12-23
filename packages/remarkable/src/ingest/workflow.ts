import type { JsonValue } from '@earendil-works/chord/json';
import { contentText, type Message } from '@earendil-works/pi-ai';
import type { DecisionModelRef, ModelRef } from '@quack/judge';
import { agentModel, observeGeneration, seal, transientModelError, type Decision } from '@quack/sdk';
import { defineDoc } from '@earendil-works/pi-durable';
import { defineWorkflow, type StepContext } from '@quack/workflows';
import { decisionModelChoice, parseTopic } from './classify.ts';
import { renderNotebook, renderPages } from './render.ts';
import { transcriptKind, type Transcript } from './transcript.ts';

export const INGEST_WORKFLOW = 'remarkable.ingest';
export const NONE = 'none of these';

/** The service half's side of ingest: the document PDF and the durable topic list. */
export type IngestService = {
  pdf(id: string): Promise<Uint8Array>;
  /** The document's raw files as rmfakecloud's .rmdoc zip. */
  rmdoc(id: string): Promise<Uint8Array>;
  topics(): Promise<string[]>;
  addTopic(name: string): Promise<void>;
};

export type IngestDeps = {
  service: IngestService;
  /** The vision-capable model named in the agent definition; the agent's own model when unset. */
  visionModel?: ModelRef;
  /** A decision model such as Clef, asked first for the topic. */
  decisionModel?: DecisionModelRef;
  /** Injectable backoff sleep used between transient topic-proposal retries. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** Prefix of a failure to reach the remarkable service at all, as opposed to rmfakecloud failing behind it. */
export const UNREACHABLE = 'the reMarkable service is unreachable';

type Doc = { id: string; name: string; version: string };

// The bar the judge applies to Clef; below it the chain falls through to the session model, then a person.
const MIN_CONFIDENCE = 0.8;
// Clef's input cap is 8192 tokens; the opening pages carry what a topic needs.
const EXCERPT_CHARS = 6000;

const pageFile = (n: number) => `page-${n}.jpg`;
const step = <T extends JsonValue>(c: StepContext, name: string) => c.prior[name] as T;
const text = (c: StepContext) => step<string[]>(c, 'transcribe').map((t, i) => `Page ${i + 1}\n${t}`).join('\n\n');

async function must<T>(read: Promise<{ ok: true; value: T } | { ok: false; error: { message?: string; code?: string } }>, what: string): Promise<T> {
  const r = await read;
  if (!r.ok) throw new Error(`${what}: ${r.error.message ?? r.error.code ?? 'failed'}`);
  return r.value;
}

// A page that still fails after this many tries fails the document once every other page has had its turn.
const PAGE_ATTEMPTS = 3;

/** Pages transcribed for one document version; they outlive the run, so a retry asks the model again only for the pages that failed. */
export const PagesDoc = defineDoc<{ of: string | null; pages: Record<string, string> }>({ kind: 'remarkable.pages', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ of: null, pages: {} }), checkpointWhen: () => false });
const docOf = (c: StepContext) => JSON.parse(c.input as string) as Doc;
const versionOf = (c: StepContext) => {
  const d = docOf(c);
  return `${d.id}@${d.version}`;
};

async function transcribePage(c: StepContext, deps: IngestDeps, n: number, count: number): Promise<string> {
  const agent = await c.api.agent(c.ctx);
  const ref = deps.visionModel ?? agent.model;
  const model = ref && c.api.models.getModel(ref.provider, ref.modelId);
  if (!model) throw new Error('the vision model is not available');
  const data = Buffer.from(await must(c.api.env!.readBinaryFile(pageFile(n), c.ctx), pageFile(n))).toString('base64');
  const content = [{ type: 'text' as const, text: `Page ${n} of ${count}.` }, { type: 'image' as const, data, mimeType: 'image/jpeg' }];
  const reply = await observeGeneration({ provider: model.provider, modelId: model.id, signal: c.signal, systemPrompt: agent.instructions ?? undefined, messages: [{ role: 'user', content, timestamp: c.api.now() }] }, (r) => c.api.models.completeSimple(model, r, { signal: c.signal }));
  if (reply.stopReason === 'error') throw new Error(reply.errorMessage || 'the model returned an error');
  await c.report({ cost: reply.usage?.cost?.total ?? 0, turns: 1, usage: reply.usage });
  const page = contentText(reply.content).trim();
  if (!page) throw new Error('the model returned an empty page');
  return page;
}

async function keep(c: StepContext, n: number, text: string) {
  const of = versionOf(c);
  await c.api.commit(async (tx) => {
    const d = await tx.doc(PagesDoc, c.api.conversationId);
    if (d.of !== of) Object.assign(d, { of, pages: {} });
    d.pages[String(n)] = text;
  }, c.ctx);
}

// A page given up on stays given up for the rest of this run, so a restart does not retry it; the next run does.
async function settle(c: StepContext, deps: IngestDeps, n: number, count: number): Promise<{ text: string } | { failed: string }> {
  const kept = await c.api.snapshot(PagesDoc, c.api.conversationId, c.ctx);
  const done = kept?.of === versionOf(c) ? kept.pages[String(n)] : undefined;
  if (done !== undefined) return { text: done };
  const gaveUp = await c.api.memo<string>(`transcribe-failed:${n}`, c.ctx);
  if (gaveUp !== undefined) return { failed: gaveUp };
  let reason = '';
  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
    try {
      const text = await transcribePage(c, deps, n, count);
      await keep(c, n, text);
      return { text };
    } catch (err) {
      // A close or abort interrupts the step; it resumes rather than counting against the page.
      if (c.signal.aborted) throw err;
      reason = err instanceof Error ? err.message : String(err);
    }
  }
  return { failed: await c.api.memo<string>(`transcribe-failed:${n}`, reason, c.ctx) };
}

// "pages 1, 3: the model returned an empty page; page 2: ..." so a document whose model is down reads as one reason.
function failureSummary(failed: Array<[number, string]>): string {
  const byReason = new Map<string, number[]>();
  for (const [n, reason] of failed) byReason.set(reason, [...(byReason.get(reason) ?? []), n]);
  return [...byReason].map(([reason, ns]) => `${ns.length === 1 ? 'page' : 'pages'} ${ns.join(', ')}: ${reason}`).join('; ');
}

async function transcribe(c: StepContext, deps: IngestDeps): Promise<JsonValue> {
  const count = step<{ pages: number }>(c, 'render').pages;
  const pages: string[] = [];
  const failed: Array<[number, string]> = [];
  for (let n = 1; n <= count; n++) {
    const page = await settle(c, deps, n, count);
    if ('text' in page) pages.push(page.text);
    else failed.push([n, page.failed]);
    await c.report({ progress: { done: n, total: count } });
  }
  if (failed.length) throw new Error(`step transcribe: ${failed.length} of ${count} pages could not be transcribed (${failureSummary(failed)}); a retry transcribes only those`);
  return pages;
}

const PROPOSE_ATTEMPTS = 3;
const PROPOSE_BACKOFF_MS = 1000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    let t: ReturnType<typeof setTimeout>;
    const onAbort = () => { clearTimeout(t); reject(signal?.reason ?? new Error('aborted')); };
    t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function proposeOnce(c: StepContext, model: NonNullable<ReturnType<StepContext['api']['models']['getModel']>>, messages: Message[], existing: string[]): Promise<{ topic: string } | { retry: string; backoff: boolean }> {
  const reply = await observeGeneration({ provider: model.provider, modelId: model.id, signal: c.signal, messages }, (r) => c.api.models.completeSimple(model, r, { signal: c.signal }));
  if (reply.stopReason === 'error') {
    if (c.signal.aborted) throw new Error(reply.errorMessage || 'aborted');
    const detail = reply.errorMessage || 'the model returned an error';
    if (!transientModelError(reply)) throw new Error(`step propose: ${detail}`);
    return { retry: detail, backoff: true };
  }
  await c.report({ cost: reply.usage?.cost?.total ?? 0, turns: 1, usage: reply.usage });
  try {
    return { topic: parseTopic(contentText(reply.content), existing) };
  } catch (err) {
    if (c.signal.aborted) throw err;
    messages.push(reply, { role: 'user', content: 'Answer with only a 2 to 4 word topic name, no explanation or punctuation.', timestamp: c.api.now() });
    return { retry: err instanceof Error ? err.message : String(err), backoff: false };
  }
}

async function propose(c: StepContext, sleep: (ms: number, signal?: AbortSignal) => Promise<void>): Promise<string> {
  const existing = step<string[]>(c, 'topics');
  const chosen = step<Decision>(c, 'topic').choice;
  if (chosen !== NONE) return chosen;
  const made = await c.api.memo<string>('topic-proposal', c.ctx);
  if (made !== undefined) return made;
  const agent = await c.api.agent(c.ctx);
  const model = agent.model && c.api.models.getModel(agent.model.provider, agent.model.modelId);
  if (!model) throw new Error('step propose: the session model is not available');
  const ask = `Name the topic of this handwritten document in 2 to 4 words, such as "home renovation" or "quarterly planning". Existing topics, none of which fit: ${existing.join(', ') || 'none'}. Answer with the name only.\n\n${text(c).slice(0, EXCERPT_CHARS)}`;
  const messages: Message[] = [{ role: 'user', content: ask, timestamp: c.api.now() }];
  let reason = '';
  for (let attempt = 0; attempt < PROPOSE_ATTEMPTS; attempt++) {
    const out = await proposeOnce(c, model, messages, existing);
    if ('topic' in out) return c.api.memo<string>('topic-proposal', out.topic, c.ctx);
    reason = out.retry;
    if (out.backoff && attempt + 1 < PROPOSE_ATTEMPTS) await sleep(PROPOSE_BACKOFF_MS * (attempt + 1), c.signal);
  }
  throw new Error(`step propose: ${reason}`);
}

/** Ingest (RMK-2, RMK-3): render pages, transcribe each, classify by topic, then seal the transcript. */
export function ingestWorkflow(deps: IngestDeps) {
  const resolvers = (describe: (o: string) => string) => [...(deps.decisionModel ? [decisionModelChoice(deps.decisionModel, describe)] : []), agentModel];
  return defineWorkflow({
    name: INGEST_WORKFLOW,
    steps: [
      {
        name: 'render',
        kind: 'code',
        run: async (c) => {
          const { id, name } = docOf(c);
          // A dead link to the service is not an rmfakecloud fault; keep the two apart for triage.
          const fetching = (what: string) => (err: Error): never => {
            throw err.message.startsWith(UNREACHABLE) ? err : new Error(`rmfakecloud could not ${what} ${name}: ${err.message}`);
          };
          // Notebooks are drawn here from their .rm files; rmfakecloud's export fails on current firmware and only serves PDFs and epubs.
          const images =
            (await renderNotebook(await deps.service.rmdoc(id).catch(fetching('download')), name, { signal: c.signal })) ??
            (await renderPages(await deps.service.pdf(id).catch(fetching('export'))));
          if (!images.length) throw new Error('step render: the document has no pages');
          for (const [i, image] of images.entries()) await must(c.api.env!.writeFile(pageFile(i + 1), image, c.ctx), pageFile(i + 1));
          return { pages: images.length };
        },
      },
      { name: 'transcribe', kind: 'code', run: (c) => transcribe(c, deps) },
      { name: 'topics', kind: 'code', run: async () => deps.service.topics() },
      {
        name: 'topic',
        kind: 'decision',
        resolvers: resolvers((o) => (o === NONE ? 'No existing topic fits this document' : `Documents about ${o}`)),
        point: (c) => ({ question: 'Which existing topic does this document belong to?', options: [...step<string[]>(c, 'topics'), NONE], minConfidence: MIN_CONFIDENCE, evidence: text(c).slice(0, EXCERPT_CHARS) }),
      },
      { name: 'name', kind: 'code', run: (c) => propose(c, deps.sleep ?? defaultSleep) },
      {
        name: 'file',
        kind: 'code',
        run: async (c) => {
          const topic = step<string>(c, 'name');
          const transcript: Transcript = {
            kind: 'remarkable.transcript',
            document: docOf(c),
            topic,
            pages: step<string[]>(c, 'transcribe').map((t, i) => ({ page: i + 1, text: t })),
          };
          await must(c.api.env!.writeFile(transcriptKind.path, JSON.stringify(transcript, null, 1), c.ctx), transcriptKind.path);
          const { artifact: sealed } = await seal(c.api, transcriptKind, c.ctx);
          // Registered only once the transcript is sealed, so a failed ingest adds no topic; the service ignores a repeat.
          await deps.service.addTopic(topic);
          return sealed as unknown as JsonValue;
        },
      },
    ],
  });
}
