import type { TestContext } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { runJudgeTrial, type BlobStore } from '@quack/eval';
import { buildEvidence } from '@quack/judge';
import { contractDeclaration, manifest, recordedSpecInputs, type ContractSpec } from '../src/index.ts';
import { fakeClef } from './clef.ts';

/** The judge's inputs for a spec sealed as version 1 of a session that recorded nothing else. */
export const inputsOf = (spec: ContractSpec) => {
  const content = JSON.stringify(spec);
  const sealed = { kind: 'contract.spec', version: 1, hash: '', content, sealedAt: 10, verdict: null };
  return recordedSpecInputs({ docs: {}, artifacts: { 'contract.spec': [sealed] }, readFile: async () => undefined }, content);
};

export const builtOf = async (spec: ContractSpec) => buildEvidence(contractDeclaration, await inputsOf(spec));
export const evidenceOf = async (spec: ContractSpec) => (await builtOf(spec)).evidence;

/** Judges `checks` with Clef answering by `pick`; the judge model answers every question it gets with `judge`, or, without one, gives
 * no reply, so a question that reached it would stay undecided. */
export async function judged(t: TestContext, spec: ContractSpec, checks: string[], pick: (q: string) => string, judge?: { choice: string; reason: string } | ((i: number) => { choice: string; reason: string })) {
  const models = createModels();
  const faux = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
  if (judge) faux.setResponses(Array.from({ length: 50 }, (_, i) => () => fauxAssistantMessage(JSON.stringify({ ...(typeof judge === 'function' ? judge(i) : judge), confidence: 0.9 }))));
  models.setProvider(faux.provider);
  const clef = await fakeClef(t, pick);
  models.setProvider(clef.provider);
  const inputsJson = JSON.stringify(await inputsOf(spec));
  const blobs = { getText: () => inputsJson } as unknown as BlobStore;
  const { verdict, metrics } = await runJudgeTrial(
    { id: 'c', datasetId: 'd', hash: 'h', title: 'spec', track: 'judge', tags: [], body: { artifactKind: 'contract.spec', checks, versions: [{ version: 1, content: JSON.stringify(spec), evidenceInputsBlob: 'inline' }] }, labels: {}, provenance: { capturedAt: '' }, draft: false, createdAt: '' },
    { track: 'judge', artifactKind: 'contract.spec', judgeModel: { provider: 'judge', modelId: 'j' }, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } },
    { track: 'judge' },
    { adapters: manifest.evalAdapters!, models, blobs, rateOf: () => undefined },
    'spec',
  );
  return { verdict: verdict!, check: (id: string) => verdict!.checks.find((k) => k.id === id)!, asked: clef.requests.flatMap((r) => Object.values(r.questions)), requests: clef.requests, metrics };
}
