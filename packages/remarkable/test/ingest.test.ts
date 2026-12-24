import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { Artifacts, decide, serveApp } from '@quack/sdk';
import { openSession } from '@quack/session';
import { runWorkflow, startWorkflow, WorkflowDoc, workflowExtension } from '@quack/workflows';
import { decisionModelChoice, createIngestService, createRemarkableService, INGEST_WORKFLOW, ingestWorkflow, manifest, NONE, PAGE_WIDTH, parseTopic, problems, renderNotebook, renderPages, type IngestService, type Transcript } from '../src/index.ts';

// A real two-page PDF, written by hand so the render step runs the actual library.
function pdf(pages: number): Uint8Array {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (let i = 0; i < pages; i++) {
    const body = `BT /F1 24 Tf 40 700 Td (page ${i + 1}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 445 594] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

// Synthetic .rmdoc zips written by fixtures/make-rmdoc.py: a one-page v6 notebook, one whose page is not v6, and a PDF-type document.
const fixture = async (name: 'notebook' | 'pdf' | 'broken') => new Uint8Array(await readFile(join(import.meta.dirname, 'fixtures', `${name}.rmdoc`)));

// The service half's state, held in memory: what outlives a session is the topic list.
function fakeService(topics: string[] = []): IngestService & { list: string[] } {
  return { list: topics, pdf: async () => pdf(2), rmdoc: async () => fixture('pdf'), topics: async () => [...topics], addTopic: async (n) => { if (!topics.some((t) => t.toLowerCase() === n.toLowerCase())) topics.push(n); } };
}

type Answers = { topic: string; proposal?: string };

// A model that answers by what it is asked: an image is a page to transcribe, the rest are the decision points and the topic proposal.
function fakeModel(answers: Answers) {
  const calls: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(Array.from({ length: 20 }, () => (c: { messages: Array<{ content: unknown }> }) => {
    const last = c.messages.at(-1)!.content;
    if (Array.isArray(last)) {
      const [{ text }, image] = last as Array<{ text: string; type: string; mimeType?: string }>;
      assert.equal(image.mimeType, 'image/jpeg');
      calls.push(`transcribe ${text}`);
      return fauxAssistantMessage(`Handwritten words of ${text.slice(0, -1)}`);
    }
    const ask = String(last);
    const choose = (choice: string) => fauxAssistantMessage(JSON.stringify({ choice, confidence: 0.9, reason: 'fits' }));
    if (ask.includes('Which existing topic')) return calls.push('topic'), choose(answers.topic);
    calls.push('propose');
    return fauxAssistantMessage(answers.proposal ?? 'unused');
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { models, ref: { provider: m.provider, modelId: m.id }, calls };
}

async function ingest(service: IngestService, answers: Answers, runs: Array<{ version: string; request?: string }> = [{ version: 'v1' }], opts: { explicitVision?: boolean } = {}) {
  const { models, ref, calls } = fakeModel(answers);
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  const workflow = ingestWorkflow({ service, ...(opts.explicitVision !== false && { visionModel: ref }) });
  const s = await openSession({ dir, models, agent: { model: ref, instructions: 'You transcribe.', extensions: [workflowExtension([workflow])] } });
  try {
    const outcomes = [];
    for (const r of runs) outcomes.push(await runWorkflow(s.harness, s.root, workflow, JSON.stringify({ id: 'n1', name: 'Notes', version: r.version }), r.request ?? r.version));
    const sealed = (await s.harness.snapshot(Artifacts, s.root.id, ctx))?.kinds['remarkable.transcript']?.versions ?? [];
    return { outcomes, sealed, calls, transcript: (i = 0) => JSON.parse(sealed[i].content) as Transcript };
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a two-page document is rendered, transcribed per page and sealed with its topic', async () => {
  const service = fakeService();
  const r = await ingest(service, { topic: NONE, proposal: '"Home Renovation".' });
  assert.equal(r.outcomes[0].status, 'completed', JSON.stringify(r.outcomes[0]));
  assert.equal(r.sealed.length, 1);
  assert.deepEqual(r.transcript(), {
    kind: 'remarkable.transcript',
    document: { id: 'n1', name: 'Notes', version: 'v1' },
    topic: 'Home Renovation',
    pages: [{ page: 1, text: 'Handwritten words of Page 1 of 2' }, { page: 2, text: 'Handwritten words of Page 2 of 2' }],
  });
  assert.deepEqual(r.calls, ['transcribe Page 1 of 2.', 'transcribe Page 2 of 2.', 'topic', 'propose']);
});

test('none of these proposes a topic that joins the list, and an existing topic wins without proposing', async () => {
  const service = fakeService(['taxes']);
  const first = await ingest(service, { topic: NONE, proposal: 'garden plan' });
  assert.equal(first.transcript().topic, 'garden plan');
  assert.deepEqual(service.list, ['taxes', 'garden plan']);
  const next = await ingest(service, { topic: 'garden plan' });
  assert.equal(next.transcript().topic, 'garden plan');
  assert.ok(!next.calls.includes('propose'));
  assert.deepEqual(service.list, ['taxes', 'garden plan']);
});

test('a re-ingest of the same version joins the sealed run: no model call, one version, one topic', async () => {
  const service = fakeService();
  const r = await ingest(service, { topic: NONE, proposal: 'bike frame' }, [{ version: 'v1' }, { version: 'v1' }]);
  assert.deepEqual(r.outcomes.map((o) => o.status), ['completed', 'completed']);
  assert.equal(r.sealed.length, 1);
  assert.equal(r.calls.filter((c) => c === 'propose').length, 1);
  assert.equal(r.calls.length, 4);
  assert.deepEqual(service.list, ['bike frame']);
});

test('a page the model returns empty fails the transcribe step and seals nothing', async () => {
  const service = fakeService();
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage('  ')));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  const workflow = ingestWorkflow({ service });
  const s = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [workflowExtension([workflow])] } });
  try {
    const outcome = await runWorkflow(s.harness, s.root, workflow, JSON.stringify({ id: 'n1', name: 'Notes', version: 'v1' }), 'v1');
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.status === 'failed' ? outcome.error.message : '', /^step transcribe: 2 of 2 pages could not be transcribed \(pages 1, 2: the model returned an empty page\)/);
    assert.equal((await s.harness.snapshot(Artifacts, s.root.id, ctx))?.kinds['remarkable.transcript'], undefined);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('render gives one JPEG per page at the tablet width', async () => {
  const pages = await renderPages(pdf(2));
  assert.equal(pages.length, 2);
  const { loadImage } = await import('@napi-rs/canvas');
  for (const p of pages) assert.equal((await loadImage(Buffer.from(p))).width, PAGE_WIDTH);
});

test('a v6 notebook page renders through rmc to a non-blank JPEG at the tablet size', async () => {
  const pages = (await renderNotebook(await fixture('notebook'), 'Notes'))!;
  assert.equal(pages.length, 1);
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const image = await loadImage(Buffer.from(pages[0]));
  assert.deepEqual([image.width, image.height], [PAGE_WIDTH, 1871]); // rmc's viewBox is one unit wider and taller than the 1404x1872 screen
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const dark = ctx.getImageData(0, 0, image.width, image.height).data.filter((v, i) => i % 4 === 0 && v < 100).length;
  assert.ok(dark > 500, `ink pixels: ${dark}`);
});

test('a PDF-type document is left to the export', async () => {
  assert.equal(await renderNotebook(await fixture('pdf'), 'Notes'), undefined);
});

test('a page rmc cannot read fails naming its number and the document', async () => {
  await assert.rejects(renderNotebook(await fixture('broken'), 'Notes'), /^Error: could not render page 1 of Notes: \S+/);
});

test('a notebook ingests from its raw pages and never asks for the PDF export', async () => {
  const service = { ...fakeService(), rmdoc: () => fixture('notebook'), pdf: async (): Promise<Uint8Array> => { throw new Error('pdf export must not be used'); } };
  const r = await ingest(service, { topic: NONE, proposal: 'Campaigns' });
  assert.equal(r.outcomes[0].status, 'completed');
  assert.deepEqual(r.transcript().pages.map((p) => p.page), [1]);
});

test('the transcript check names every page without text', () => {
  const t: Transcript = { kind: 'remarkable.transcript', document: { id: 'n1', name: 'N', version: '1' }, topic: 'x', pages: [{ page: 1, text: 'a' }, { page: 3, text: ' ' }] };
  assert.deepEqual(problems(t), ['page 2 is numbered 3', 'page 2 has no text']);
});

test('parseTopic keeps a short name, reuses an existing one by case, and refuses a sentence', () => {
  assert.equal(parseTopic('"Home renovation."\nbecause', []), 'Home renovation');
  assert.equal(parseTopic('TAXES', ['taxes']), 'taxes');
  assert.throws(() => parseTopic('This document is about many different things at once', []), /short topic/);
});

test('the decision-model resolver answers from the decision model, and escalates when it is over its input cap', async () => {
  const point = { name: 'type', question: 'What kind?', options: ['meeting', 'idea'], evidence: 'x'.repeat(100) };
  let asked: unknown;
  const model = { id: 'clef', type: 'classifier' };
  const api = { models: { getAllModels: () => [model], classify: async (_m: unknown, c: unknown) => ((asked = c), { stopReason: 'stop', answers: { pick: { type: 'choice', choice: 'idea', probabilities: { idea: 0.9 }, confidence: 0.9 } } }) } };
  const ref = { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 };
  const got = await decisionModelChoice(ref, (o) => `is ${o}`).resolve(point, api as never, ctx);
  assert.equal(got?.choice, 'idea');
  assert.deepEqual((asked as { questions: { pick: { criteria: unknown } } }).questions.pick.criteria, { meeting: 'is meeting', idea: 'is idea' });
  assert.equal(await decisionModelChoice({ ...ref, maxInputTokens: 10 }, String).resolve(point, api as never, ctx), undefined);
});

test('a low-confidence Clef answer escalates to the session model; a confident one stands', async () => {
  const point = { name: 'type', question: 'What kind?', options: ['meeting', 'idea'], minConfidence: 0.8 };
  const ref = { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 };
  const memos = new Map<string, unknown>();
  const api = (confidence: number) => ({
    models: { getAllModels: () => [{ id: 'clef', type: 'classifier' }], classify: async () => ({ stopReason: 'stop', answers: { pick: { type: 'choice', choice: 'idea', probabilities: {}, confidence } } }) },
    memo: async (k: string, v: unknown, set?: unknown) => (set === undefined ? memos.get(k) : (memos.set(k, v), v)),
  });
  const run = async (confidence: number) => {
    memos.clear();
    return decide(api(confidence) as never, point, [decisionModelChoice(ref, String), { id: 'session', resolve: async () => ({ choice: 'meeting', confidence: 0.9, reason: 'x' }) }], ctx);
  };
  assert.equal((await run(0.79))?.resolver, 'session');
  assert.equal((await run(0.8))?.resolver, 'clef');
});

test('a failed export fails the render step naming the document and the upstream reason', async () => {
  const service = { ...fakeService(), pdf: async () => { throw new Error('remarkable service: GET /documents/n1/pdf returned 502: rmfakecloud GET /ui/api/documents: status 500'); } };
  const r = await ingest(service, { topic: NONE });
  assert.equal(r.outcomes[0].status, 'failed');
  assert.match(r.outcomes[0].status === 'failed' ? r.outcomes[0].error.message : '', /^rmfakecloud could not export Notes: .*returned 502: rmfakecloud GET .*status 500/);
});

test('an unreachable service fails the render step as such, not as an rmfakecloud fault', async () => {
  const down = createIngestService('http://unreachable.test', 't', async () => { throw new TypeError('fetch failed'); });
  const r = await ingest({ ...fakeService(), pdf: (id) => down.pdf(id) }, { topic: NONE });
  assert.match(r.outcomes[0].status === 'failed' ? r.outcomes[0].error.message : '', /^the reMarkable service is unreachable: fetch failed/);
});

test('topics() follows nextPageToken to the last page', async () => {
  const names = Array.from({ length: 1500 }, (_, i) => `t${String(i).padStart(4, '0')}`);
  const doFetch = (async (url: string) => {
    const q = new URL(url).searchParams;
    const from = Number(q.get('pageToken') ?? 0);
    const next = from + Number(q.get('pageSize'));
    return Response.json({ topics: names.slice(from, next), ...(next < names.length && { nextPageToken: String(next) }) });
  }) as unknown as typeof fetch;
  assert.deepEqual(await createIngestService('http://x.test', 't', doFetch).topics(), names);
});

test('the service serves the PDF and keeps the topic list, and the ingest client reads both', async () => {
  const service = createRemarkableService({ dbPath: ':memory:', distributorUrl: 'http://unused', agent: 'a', client: { tree: async () => [], documents: async () => ['n 1', 'other'].map((id) => ({ id, name: id, version: '1', modified: '' })), downloadRmdoc: async () => Buffer.from(await fixture('notebook')), downloadPdf: async (id) => { if (id !== 'n 1') throw new Error('rmfakecloud GET /x: response is not a PDF'); return Buffer.from(pdf(1)); } } });
  const server = serveApp(service).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = createIngestService(url, 't');
    assert.deepEqual(await client.topics(), []);
    await client.addTopic('  Home   renovation ');
    await client.addTopic('home RENOVATION');
    assert.deepEqual(await client.topics(), ['Home renovation']);
    assert.equal((await renderPages(await client.pdf('n 1'))).length, 1);
    await assert.rejects(client.pdf('other'), /returned 502: rmfakecloud GET .*not a PDF/);
    assert.equal((await fetch(`${url}/topics`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"name":""}' })).status, 400);
  } finally {
    server.close();
    await service.stop();
  }
});

// Two pages; `page` decides each vision call's reply by page number and attempt, and 'hang' stalls a call until the session closes.
function scripted(page: (n: number, attempt: number) => string) {
  const attempts = new Map<number, number>();
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(Array.from({ length: 30 }, () => async (c: { messages: Array<{ content: unknown }> }, o?: { signal?: AbortSignal }) => {
    const last = c.messages.at(-1)!.content;
    if (!Array.isArray(last)) {
      const ask = String(last);
      const choice = ask.includes('What kind of') ? 'idea' : NONE;
      return fauxAssistantMessage(ask.includes('Name the topic') ? 'garden plan' : JSON.stringify({ choice, confidence: 0.9, reason: 'x' }));
    }
    const n = Number(/Page (\d+)/.exec((last[0] as { text: string }).text)![1]);
    attempts.set(n, (attempts.get(n) ?? 0) + 1);
    const r = page(n, attempts.get(n)!);
    if (r === 'hang') await new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(o.signal!.reason)));
    return fauxAssistantMessage(r);
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { models, ref: { provider: m.provider, modelId: m.id }, attempts };
}

const open = (dir: string, m: ReturnType<typeof scripted>, workflow: ReturnType<typeof ingestWorkflow>) =>
  openSession({ dir, models: m.models, agent: { model: m.ref, instructions: 'You transcribe.', extensions: [workflowExtension([workflow])] } });
const input = JSON.stringify({ id: 'n1', name: 'Notes', version: 'v1' });
const transcribing = (d: { steps: Array<{ name: string; progress?: { done: number; total: number } | null }> }) => d.steps.find((r) => r.name === 'transcribe');

test('a page that fails every try fails the document, its error never reaches a transcript, and a retry asks again only for that page', async () => {
  const m = scripted((n, attempt) => (n === 1 && attempt <= 3 ? ' ' : `page ${n} words`));
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  const workflow = ingestWorkflow({ service: fakeService(), visionModel: m.ref });
  const s = await open(dir, m, workflow);
  try {
    const failed = await runWorkflow(s.harness, s.root, workflow, input, 'v1');
    assert.equal(failed.status, 'failed');
    assert.match(failed.status === 'failed' ? failed.error.message : '', /^step transcribe: 1 of 2 pages could not be transcribed \(page 1: the model returned an empty page\)/);
    assert.deepEqual([m.attempts.get(1), m.attempts.get(2)], [3, 1], 'page 2 is still tried after page 1 gives up');
    assert.deepEqual(transcribing((await s.harness.snapshot(WorkflowDoc, s.root.id, ctx))!)!.progress, { done: 2, total: 2 });
    assert.equal((await s.harness.snapshot(Artifacts, s.root.id, ctx))?.kinds['remarkable.transcript'], undefined);

    const retried = await runWorkflow(s.harness, s.root, workflow, input, 'v1#1');
    assert.equal(retried.status, 'completed', JSON.stringify(retried));
    assert.deepEqual([m.attempts.get(1), m.attempts.get(2)], [4, 1], 'only the failed page is asked again');
    const sealed = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['remarkable.transcript'].versions;
    assert.deepEqual((JSON.parse(sealed[0].content) as Transcript).pages.map((p) => p.text), ['page 1 words', 'page 2 words']);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pages kept for one version are not reused for the next', async () => {
  const m = scripted((n) => `page ${n} words`);
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  const workflow = ingestWorkflow({ service: fakeService(), visionModel: m.ref });
  const s = await open(dir, m, workflow);
  try {
    for (const version of ['v1', 'v2']) assert.equal((await runWorkflow(s.harness, s.root, workflow, JSON.stringify({ id: 'n1', name: 'Notes', version }), version)).status, 'completed');
    assert.deepEqual([m.attempts.get(1), m.attempts.get(2)], [2, 2]);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a restart mid-transcribe resumes at the next page; the finished page is visible while the step still runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  const workflow = ingestWorkflow({ service: fakeService() });
  try {
    const a = await open(dir, scripted((n) => (n === 1 ? 'one' : 'hang')), workflow);
    await startWorkflow(a.harness, a.root, workflow, input, 'v1');
    const watch = (await a.harness.watchDoc(WorkflowDoc, a.root.id, ctx))!;
    try {
      await new Promise<void>((resolve) => {
        const check = async () => { if (watch.value && transcribing(watch.value)?.progress?.done === 1) resolve(); };
        void check();
        watch.start(check);
      });
    } finally {
      await watch.stop();
    }
    await a.close();

    const second = scripted((n) => `again ${n}`);
    const b = await open(dir, second, workflow);
    try {
      const outcome = await runWorkflow(b.harness, b.root, workflow, input, 'v1');
      assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
      assert.deepEqual([second.attempts.get(1), second.attempts.get(2)], [undefined, 1]);
      const sealed = (await b.harness.snapshot(Artifacts, b.root.id, ctx))!.kinds['remarkable.transcript'].versions;
      assert.deepEqual((JSON.parse(sealed[0].content) as Transcript).pages.map((p) => p.text), ['one', 'again 2']);
    } finally {
      await b.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('propose retries transient errors and verbose replies with a repair turn, fails fast on permanent errors, and reports turns', async () => {
  const runWith = async (proposals: Array<ReturnType<typeof fauxAssistantMessage>>) => {
    let idx = 0;
    const seenMessages: Array<Array<{ role?: string; content: unknown }>> = [];
    const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
    faux.setResponses(Array.from({ length: 12 }, () => (c: { messages: Array<{ role?: string; content: unknown }> }) => {
      const last = c.messages.at(-1)!.content;
      if (Array.isArray(last)) return fauxAssistantMessage('Handwritten words');
      if (String(last).includes('Which existing topic')) return fauxAssistantMessage(JSON.stringify({ choice: NONE, confidence: 0.9, reason: 'none' }));
      seenMessages.push([...c.messages]);
      return proposals[Math.min(idx++, proposals.length - 1)];
    }));
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const slept: number[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
    const workflow = ingestWorkflow({ service: fakeService(), sleep: async (ms) => { slept.push(ms); } });
    const s = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [workflowExtension([workflow])] } });
    try {
      const outcome = await runWorkflow(s.harness, s.root, workflow, input, 'v1');
      const doc = (await s.harness.snapshot(WorkflowDoc, s.root.id, ctx))!;
      const sealed = (await s.harness.snapshot(Artifacts, s.root.id, ctx))?.kinds['remarkable.transcript']?.versions ?? [];
      return { outcome, nameStep: doc.steps.find((st) => st.name === 'name'), sealed, seenMessages, slept };
    } finally {
      await s.close();
      await rm(dir, { recursive: true, force: true });
    }
  };

  const recovered = await runWith([
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 service unavailable' }),
    fauxAssistantMessage('This handwritten document covers far too many different things at once'),
    fauxAssistantMessage('shop layout'),
  ]);
  assert.equal(recovered.outcome.status, 'completed');
  assert.equal((JSON.parse(recovered.sealed[0].content) as Transcript).topic, 'shop layout');
  assert.equal(recovered.nameStep?.turns, 2, 'only completed replies report turns, not stopReason error');
  assert.equal(recovered.seenMessages.length, 3);
  assert.deepEqual(recovered.slept, [1000], 'backs off after a transient model error, not after a format repair');
  assert.equal(recovered.seenMessages[2].length, 3, 'third call carries the failed assistant reply and repair follow-up');
  assert.match(String(recovered.seenMessages[2][2].content), /2 to 4 word topic name/);

  const permanent = await runWith([
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: '400 exceeds context length' }),
    fauxAssistantMessage('unused'),
  ]);
  assert.equal(permanent.outcome.status, 'failed');
  assert.equal(permanent.seenMessages.length, 1, 'permanent model error does not burn retries');
  assert.match(permanent.outcome.status === 'failed' ? permanent.outcome.error.message : '', /^step propose: 400 exceeds context length/);

  const failed = await runWith([
    fauxAssistantMessage('This is still way too long to be a topic name'),
    fauxAssistantMessage('Still far too many words for a short topic'),
    fauxAssistantMessage('Yet another overly long explanation of the document'),
  ]);
  assert.equal(failed.outcome.status, 'failed');
  assert.match(failed.outcome.status === 'failed' ? failed.outcome.error.message : '', /^step propose: the model did not propose a short topic name/);
});

test('renderNotebook enforces AbortSignal and timeoutMs', async () => {
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(renderNotebook(await fixture('notebook'), 'Notes', { signal: ac.signal }), /cancelled/);
  await assert.rejects(renderNotebook(await fixture('notebook'), 'Notes', { timeoutMs: 1 }), /could not read Notes: render timed out/);
});

test('remarkable.ingest omits visionModel from its manifest and falls back to the session model', async () => {
  const wfExt = manifest.workflows?.[INGEST_WORKFLOW]?.spec?.extensions?.workflows as Record<string, unknown> | undefined;
  assert.equal(wfExt?.visionModel, undefined);
  const r = await ingest(fakeService(), { topic: NONE, proposal: 'field notes' }, [{ version: 'v1' }], { explicitVision: false });
  assert.equal(r.outcomes[0].status, 'completed', JSON.stringify(r.outcomes[0]));
  assert.equal(r.transcript().topic, 'field notes');
  assert.deepEqual(r.calls, ['transcribe Page 1 of 2.', 'transcribe Page 2 of 2.', 'topic', 'propose']);
});
