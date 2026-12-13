import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID, type ConversationId, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { artifactDeliveryExtension, Artifacts, artifactsExtension, latestSealed, sealedVersions, unsubmitted, type ArtifactKind, type SealedArtifact } from '../src/index.ts';

const note: ArtifactKind = { kind: 'test.note', path: 'artifacts/note.md', tool: 'submit_note' };
const delivered = (): SealedArtifact => ({ kind: note.kind, version: 1, hash: 'h1', content: 'ok', sealedAt: 0, verdict: { passed: true }, final: { input: 'in-1', refused: 0 } });

// One call of the seal tool as its task sees the session: a changed file, the run's one input, the artifacts doc, and the call's memos, which a replay of the call shares.
function callApi(doc: { kinds: Record<string, { versions: SealedArtifact[] }> }, memo = new Map<string, unknown>(), conversationId: ConversationId = ROOT_CONVERSATION_ID) {
  const api = {
    conversationId,
    now: () => 0,
    env: { readTextFile: async () => ({ ok: true, value: 'ok, and better' }) },
    snapshot: async (token: unknown) => (token === LiveDoc ? { run: { inputs: ['in-1'] } } : token === Artifacts ? structuredClone(doc) : undefined),
    commit: async (change: (tx: unknown) => unknown) => change({ doc: async () => doc }),
    memo: async (name: string, ...rest: unknown[]) => {
      if (rest.length === 2 && !memo.has(name)) memo.set(name, rest[0]);
      return memo.get(name);
    },
  };
  return { api: api as unknown as ToolExecutionApi, memo };
}

const sealTool = (artifactsExtension([note]) as unknown as { tools: ToolRegistration[] }).tools[0];
const outcome = (r: { isError?: boolean; control?: { terminate?: boolean } }) => (r.control?.terminate ? 'deny' : r.isError ? 'refused' : 'sealed');

test('a seal call replayed after a crash counts its refusal once; only a later call ends the run', async () => {
  const doc = { kinds: { [note.kind]: { versions: [delivered()] } } };
  const first = callApi(doc);
  assert.equal(outcome(await sealTool.execute({}, first.api, BACKGROUND_CONTEXT)), 'refused');
  assert.equal(doc.kinds[note.kind].versions[0].final!.refused, 1);
  // The runtime reruns a replay-safe call whose result was not committed, with that call's memos.
  assert.equal(outcome(await sealTool.execute({}, callApi(doc, first.memo).api, BACKGROUND_CONTEXT)), 'refused', 'the replay is still the first refusal');
  assert.equal(doc.kinds[note.kind].versions[0].final!.refused, 1);
  assert.equal(outcome(await sealTool.execute({}, callApi(doc).api, BACKGROUND_CONTEXT)), 'deny', 'a second call is the second refusal');
  assert.deepEqual(doc.kinds[note.kind].versions.map((v) => v.version), [1], 'nothing past the delivered version is sealed');
});

test('sealedVersions and latestSealed read a doc that has none, an empty kind, and a sealed one', () => {
  const [one, two] = [delivered(), { ...delivered(), version: 2 }];
  const doc = { kinds: { [note.kind]: { versions: [one, two] }, empty: { versions: [] } } };
  assert.deepEqual(sealedVersions(undefined, note.kind), []);
  assert.deepEqual(sealedVersions(doc, 'missing'), []);
  assert.deepEqual(sealedVersions(doc, 'empty'), []);
  assert.equal(latestSealed(doc, 'missing'), undefined);
  assert.equal(latestSealed(doc, 'empty'), undefined);
  assert.equal(latestSealed(doc, note.kind), two);
});

test('a non-root conversation is refused from sealing artifacts', async () => {
  const doc = { kinds: {} as Record<string, { versions: SealedArtifact[] }> };
  const child = callApi(doc, new Map(), 2 as ConversationId);
  const res = await sealTool.execute({}, child.api, BACKGROUND_CONTEXT);
  assert.equal(res.isError, true);
  assert.match(JSON.stringify(res.output), /Only the root conversation may seal/);
  assert.equal(doc.kinds[note.kind]?.versions.length ?? 0, 0);
});

test('artifact_schema lists kinds and returns schemas; deliver_artifact seals workspace files, literal content, and structured payloads', async () => {
  const docKind: ArtifactKind = {
    kind: 'test.doc',
    path: 'artifacts/doc.md',
    description: 'Markdown note',
    schema: 'Start with a # heading.',
    validate: (text) => (text.startsWith('# ') ? [] : ['must start with "# "']),
  };
  const cardKind: ArtifactKind = {
    kind: 'test.card',
    path: '',
    description: 'Structured JSON card',
    schema: 'Pass { title: string }.',
    serialize: (input) => {
      const obj = input as { title?: unknown };
      if (typeof obj?.title !== 'string') throw new Error('title must be a string');
      return JSON.stringify({ title: obj.title });
    },
    validate: (text) => {
      const parsed = JSON.parse(text) as { title?: string };
      return parsed.title?.trim() ? [] : ['title must be non-empty'];
    },
  };

  const ext = artifactDeliveryExtension([docKind, cardKind]) as unknown as { tools: ToolRegistration[] };
  const schemaTool = ext.tools.find((t) => t.name === 'artifact_schema')!;
  const deliverTool = ext.tools.find((t) => t.name === 'deliver_artifact')!;
  assert.ok(schemaTool && deliverTool);

  const files: Record<string, string> = { 'artifacts/doc.md': '# Hello', 'custom/other.md': '# Custom' };
  const doc = { kinds: {} as Record<string, { versions: SealedArtifact[] }> };
  const base = callApi(doc).api;
  const api = {
    ...base,
    env: {
      readTextFile: async (p: string) => (p in files ? { ok: true, value: files[p] } : { ok: false, error: { message: 'ENOENT' } }),
    },
  } as unknown as ToolExecutionApi;

  const textOf = (r: { output?: Array<{ text?: string }> }) => r.output?.map((p) => p.text ?? '').join('') ?? '';

  // Listing all kinds and reading one schema.
  const listRes = await schemaTool.execute({}, api, BACKGROUND_CONTEXT);
  assert.equal(listRes.isError, undefined);
  assert.match(textOf(listRes as never), /test\.doc/);
  assert.match(textOf(listRes as never), /test\.card/);

  const oneRes = await schemaTool.execute({ type: 'test.doc' }, api, BACKGROUND_CONTEXT);
  assert.match(textOf(oneRes as never), /Start with a # heading\./);
  assert.match(textOf(oneRes as never), /artifacts\/doc\.md/);

  const badType = await schemaTool.execute({ type: 'nope' }, api, BACKGROUND_CONTEXT);
  assert.equal(badType.isError, true);
  assert.match(textOf(badType as never), /test\.doc/);

  // Deliver from default workspace path, custom path, and inline content.
  const fromDefault = await deliverTool.execute({ type: 'test.doc' }, api, BACKGROUND_CONTEXT);
  assert.equal(fromDefault.isError, undefined);
  assert.equal(latestSealed(doc, 'test.doc')?.content, '# Hello');

  const fromCustom = await deliverTool.execute({ type: 'test.doc', path: 'custom/other.md' }, api, BACKGROUND_CONTEXT);
  assert.equal(fromCustom.isError, undefined);
  assert.equal(latestSealed(doc, 'test.doc')?.content, '# Custom');

  const badContent = await deliverTool.execute({ type: 'test.doc', content: 'no heading' }, api, BACKGROUND_CONTEXT);
  assert.equal(badContent.isError, true);
  assert.match(textOf(badContent as never), /must start with "# "/);

  // Deliver structured payload via serialize + error handling on bad payload.
  const badStructured = await deliverTool.execute({ type: 'test.card', content: { title: 42 } }, api, BACKGROUND_CONTEXT);
  assert.equal(badStructured.isError, true);
  assert.match(textOf(badStructured as never), /title must be a string/);

  const okStructured = await deliverTool.execute({ type: 'test.card', content: { title: 'Daily' } }, api, BACKGROUND_CONTEXT);
  assert.equal(okStructured.isError, undefined);
  assert.equal(latestSealed(doc, 'test.card')?.content, '{"title":"Daily"}');

  // Unknown artifact type fails clearly.
  const unknownDeliver = await deliverTool.execute({ type: 'unknown.kind', content: 'x' }, api, BACKGROUND_CONTEXT);
  assert.equal(unknownDeliver.isError, true);
  assert.match(textOf(unknownDeliver as never), /artifact_schema/);

  // No-arg artifactDeliveryExtension() wraps write/edit/bash dynamically and records written hashes for registered file-backed kinds.
  const dynamicExt = artifactDeliveryExtension() as unknown as { wraps?: Array<{ wrap: (t: ToolRegistration) => ToolRegistration }> };
  assert.equal(dynamicExt.wraps?.length, 3);
  const trackDoc = { kinds: {} as Record<string, { versions: SealedArtifact[]; written?: { hash: string; input: string } }> };
  const trackApi = { ...callApi(trackDoc).api, env: api.env } as unknown as ToolExecutionApi;
  const wrappedWrite = dynamicExt.wraps![0]!.wrap({ name: 'write', execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }) } as unknown as ToolRegistration);
  await wrappedWrite.execute({ path: 'artifacts/doc.md' }, trackApi, BACKGROUND_CONTEXT);
  assert.ok(trackDoc.kinds['test.doc']?.written?.hash, 'expected no-arg delivery wrapper to record written hash');
});

test('unsubmitted names deliver_artifact when a kind omits a dedicated legacy submit tool', async () => {
  const kind: ArtifactKind = { kind: 'test.mockup', path: 'artifacts/mockup.html' };
  const doc = {
    kinds: {
      [kind.kind]: {
        versions: [{ kind: kind.kind, version: 1, hash: 'h1', content: 'old', sealedAt: 0, verdict: null }],
        written: { hash: 'h2', input: 'in-1' },
      },
    },
  };
  const { api } = callApi(doc);
  const msg = await unsubmitted(api, kind, BACKGROUND_CONTEXT);
  assert.ok(msg);
  assert.match(msg, /Call deliver_artifact \(type: "test\.mockup"\)/);
  assert.doesNotMatch(msg, /undefined/);
});

test('composing artifactDeliveryExtension with multiple artifactsExtension wraps write/edit/bash once without duplicate reads or errors', async () => {
  const kindA: ArtifactKind = {
    kind: 'test.dedupe.a',
    path: 'artifacts/a.md',
    validate: (text) => (text.startsWith('# ') ? [] : ['missing heading']),
  };
  const kindB: ArtifactKind = {
    kind: 'test.dedupe.b',
    path: 'artifacts/b.md',
    validate: (text) => (text.trim().length > 0 ? [] : ['empty']),
  };

  type Wrap = { tool: string; wrap: (t: ToolRegistration) => ToolRegistration };
  const exts = [artifactDeliveryExtension(), artifactsExtension([kindA]), artifactsExtension([kindB])] as unknown as Array<{ wraps?: Wrap[] }>;
  const compose = (name: string, base: ToolRegistration) =>
    exts.flatMap((e) => e.wraps ?? []).filter((w) => w.tool === name).reduce((t, w) => w.wrap(t), base);

  let reads = 0;
  let commits = 0;
  const files: Record<string, string> = { 'artifacts/a.md': 'no heading', 'artifacts/b.md': 'ok' };
  const doc = { kinds: {} as Record<string, { versions: SealedArtifact[]; written?: { hash: string; input: string } }> };
  const baseApi = callApi(doc).api;
  const api = {
    ...baseApi,
    commit: async (change: (tx: unknown) => unknown) => {
      commits++;
      return change({ doc: async () => doc });
    },
    env: {
      readTextFile: async (p: string) => {
        reads++;
        return p in files ? { ok: true, value: files[p] } : { ok: false, error: { message: 'ENOENT' } };
      },
    },
  } as unknown as ToolExecutionApi;

  const baseWrite = { name: 'write', execute: async () => ({ output: [{ type: 'text', text: 'wrote' }] }) } as unknown as ToolRegistration;
  const wrappedWrite = compose('write', baseWrite);
  const writeRes = await wrappedWrite.execute({ path: 'artifacts/a.md' }, api, BACKGROUND_CONTEXT);
  const notes = (writeRes.output ?? []).filter((p): p is { type: 'text'; text: string } => p.type === 'text' && p.text.includes('missing heading'));
  assert.equal(notes.length, 1, 'validation note should be appended once');
  assert.equal(reads, 1, 'write wrapper should read the file once');
  assert.equal(commits, 1, 'write wrapper should commit written hash once');

  reads = 0;
  commits = 0;
  const baseBash = { name: 'bash', execute: async () => ({ output: [{ type: 'text', text: 'ran' }] }) } as unknown as ToolRegistration;
  const wrappedBash = compose('bash', baseBash);
  await wrappedBash.execute({ command: 'echo hi' }, api, BACKGROUND_CONTEXT);
  assert.equal(commits, 1, 'bash wrapper should commit changed hashes once');
  assert.equal(doc.kinds['test.dedupe.b']?.written?.hash?.length, 64);
});
