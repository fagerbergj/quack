import type { Context } from '@earendil-works/chord/context';
import { defineExtension, type Extension, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { judged } from '@quack/judge';
import { artifactsExtension, deferTools, gate, isPlanningSessionKey, sealedVersion, setDefaultSessionTitle, type ArtifactKind, type GateVerdict, type SealedArtifact } from '@quack/sdk';
import { awaitingApproval, proposeVersion, supersedeProposals } from './approval.ts';
import { contractDeclaration, contractRubric, specInputs } from './rubric.ts';
import { CONTRACT_KIND, CONTRACT_PATH, parseSpec, summarizeSpec, validateSpec } from './spec.ts';
import { contractTools } from './tools.ts';

export { APPROVED_KIND, CHANGES_KIND, DISCARDED_KIND, discardDraftTool, proposeContractTool, routesOf } from './approval.ts';
export { defineContract } from './action.ts';
export { askQuestionTool, YOU_DECIDE } from './ask.ts';
export { jsonSchemaKind, kinds, restKind, typescriptKind, type ContractKind } from './kinds.ts';
export { breakingChanges, type Break } from './oasdiff.ts';
export { lintOpenApi, type Finding } from './rest-rules.ts';
export { lintJsonSchema } from './json-schema-rules.ts';
export { schemaBreaks } from './json-schema-diff.ts';
export { lintTypeScript } from './typescript-rules.ts';
export { typeScriptBreaks } from './typescript-diff.ts';
export { contractDeclaration, contractRubric, guideAnchors, guideRules, recordedSpecInputs, specInputs } from './rubric.ts';
export { CONTRACT_KIND, CONTRACT_PATH, parseSpec, summarizeSpec, validateSpec, type Breaking, type Change, type Choice, type Compatibility, type ContractSpec, type Intent, type Why } from './spec.ts';
export { factProblems, type Fact } from './facts.ts';
export { lastReviewBlock, reviewReason, type Anchor, type ReviewBlock } from './reason.ts';
export { REPLY_KIND } from './reply.ts';
export { manifest } from './manifest.ts';

// The version is data on the artifact: the summary is cut at 80 characters, which a long title would take it with.
const specOutcome = (content: string) => { const s = parseSpec(content); return typeof s === 'string' ? undefined : s.kind === 'rest' ? `v${s.version}` : `v${s.version} ${s.kind}`; };

export const specKind: ArtifactKind = {
  kind: CONTRACT_KIND,
  path: CONTRACT_PATH,
  description: 'REST OpenAPI, JSON Schema, or TypeScript interface contract rendered in Contract Studio.',
  schema: 'Write a ContractSpec JSON object to artifacts/spec.json: kind ("rest" | "json-schema" | "typescript"), version, title, intent (purpose, audience, consumers, nonGoals, guarantees), document (the OpenAPI 3.1 object, JSON Schema 2020-12 schema, or .d.ts source string), and choices (each with id, pointer, decision, why). Add baseline, changes, and compatibility only against an approved version or "shipped".',
  tool: 'submit_contract',
  validate: validateSpec,
  summarize: summarizeSpec,
  outcome: specOutcome,
};

// A pass puts that version to the person at once and waits for them, so no separate proposal round is needed; one released unpassed at the limit is never put up.
// The gate runs after the judge's and reads the version back with its verdict; an unjudged version is not proposed.
async function proposeGate(event: { data: SealedArtifact }, p: { api?: ToolExecutionApi; ctx?: Context }): Promise<GateVerdict | undefined> {
  if (event.data.kind !== CONTRACT_KIND) return undefined;
  await supersedeProposals(event.data.version, p.api!, p.ctx!);
  const sealed = (await sealedVersion(p.api!, CONTRACT_KIND, event.data.version, p.ctx!))!;
  const v = sealed.verdict as { passed: boolean } | null;
  const spec = parseSpec(sealed.content);
  // A version its checks did not fail names the session, before the person is asked about it: the approval's push carries the name.
  // A planning session keeps the title its trigger gave it; only a contract session takes the spec's title.
  if (v?.passed !== false && typeof spec !== 'string' && !isPlanningSessionKey(process.env.QUACK_SESSION_KEY)) await setDefaultSessionTitle(p.api!, spec.title, p.ctx!);
  if (!v) return undefined;
  const out = v.passed ? await proposeVersion(sealed, p.api!, p.ctx!) : { text: 'This version did not pass its checks, so it cannot be put to the person for approval. Tell them what failed and ask how to go on.' };
  return 'isError' in out && out.isError ? { kind: 'continue', feedback: out.text } : { kind: 'pass', note: out.text };
}

let unregister: (() => void) | undefined;

/** The contracts extension's session half: the question tool, and the spec artifact, judged against the kind's guide when the agent enables the judge and proposed once it passes; `inputs` is a seam for tests to watch what the judge reads. */
export function contractsSessionExtensions(inputs = specInputs(), opts: { deferred?: boolean } = {}): Extension[] {
  judged(specKind.kind, { rubric: contractRubric, declaration: contractDeclaration, inputs, optional: Boolean(opts.deferred) });
  unregister?.();
  // The person's wait is exempt from the gate's bound (whileWaiting); the model checks their approve runs are not, so the bound is the judge's.
  unregister = gate('artifact.sealed', proposeGate, { timeoutMs: 60 * 60_000 });
  return [
    defineExtension({ name: 'contracts', tools: deferTools(contractTools as unknown as ToolRegistration[], opts.deferred), hooks: [awaitingApproval()] }),
    artifactsExtension([specKind], { deferred: opts.deferred }),
  ];
}
export { contractOf as contractRecordOf, contractsApp, type ContractRecord } from './app.ts';
