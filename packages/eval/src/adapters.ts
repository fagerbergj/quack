import type { JsonObject } from '@earendil-works/pi-durable';
import type { EvalAdapter, ExtensionManifest } from '@quack/sdk';
import { buildEvidence, codeResults, score, type Declaration, type Rubric } from '@quack/judge';
import { asJudged, type SessionRecord } from './record.ts';

export type EvalService = { env: Record<string, string>; captured: unknown[]; close: () => Promise<void> };
export type EvalServices = Record<string, (pin: JsonObject) => Promise<EvalService>>;
export type Blocks = (finals: Record<string, string>) => boolean | undefined;

// An older ref may lack an extension this tree lists (its module exports no manifest yet); it contributes no adapters.
export const adaptersOf = (manifests: Array<ExtensionManifest | undefined>): EvalAdapter[] => manifests.flatMap((m) => m?.evalAdapters ?? []);

/** The service stubs every adapter contributes, by the pinned document kind they serve. */
export const servicesOf = (adapters: EvalAdapter[]): EvalServices => Object.assign({}, ...adapters.map((a) => a.services));

export const blocksOf = (adapters: EvalAdapter[]): Blocks => (finals) => {
  for (const a of adapters) {
    const verdict = finals[a.kind] === undefined ? undefined : a.blocks?.(finals[a.kind]);
    if (verdict !== undefined) return verdict;
  }
  return undefined;
};

/** True when `kind`'s adapter defines at least one weighted (non-gate) code check, so `code_score` is not a degenerate 1. */
export function hasWeightedCodeChecks(adapters: readonly EvalAdapter[], kind: string): boolean {
  return adapters.some((a) => {
    if (a.kind !== kind || !a.judge) return false;
    const rubric = a.judge.rubric as Rubric | undefined;
    return Boolean(rubric?.criteria?.some((c) => c.checks.some((k) => Boolean(k.code) && typeof k.weight === 'number' && k.weight > 0)));
  });
}

/** Each adapter's rubric applied to its kind's final artifact with the rubric's code checks; model checks need a model and are left out. */
export async function adapterScores(adapters: EvalAdapter[], record: SessionRecord): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const a of adapters) {
    const content = record.artifacts[a.kind]?.at(-1)?.content;
    if (!a.judge || content === undefined) continue;
    const rubric = a.judge.rubric as Rubric;
    const judged = asJudged(record, a.kind);
    // An adapter whose inputs throw is declining the recording (it lacks what they are rebuilt from), as in judge replay.
    const inputs = await a.judge.inputs(judged, content).catch(() => undefined);
    if (!inputs) continue;
    const { evidence } = buildEvidence(a.judge.declaration as Declaration, inputs);
    const s = score(rubric, codeResults(rubric, content, evidence));
    out[`${a.kind}.code_score`] = s.score;
    out[`${a.kind}.code_gates_failed`] = s.gatesFailed.length;
  }
  return out;
}
