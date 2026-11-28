import { randomBytes, randomUUID } from 'node:crypto';
import { langfuse, type LangfuseConfig } from './langfuse.ts';
import type { EvalCase, EvalRun, EvalTrial } from './types.ts';

/** Optional, non-blocking one-way mirror of a completed run and its trials to Langfuse (never blocks or fails Quack evals). */
export async function mirrorRunToLangfuse(
  config: LangfuseConfig,
  datasetName: string,
  cases: EvalCase[],
  run: EvalRun,
  trials: EvalTrial[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ mirrored: number; error?: string }> {
  const lf = langfuse(config, fetchImpl);
  let mirrored = 0;
  try {
    await lf.ensureDataset(datasetName);
    const byHash = new Map(cases.map((c) => [c.hash, c]));
    for (const c of cases) {
      await lf.upsertItem(datasetName, {
        id: c.id,
        input: { track: c.track, title: c.title, hash: c.hash },
        expectedOutput: c.labels as never,
        metadata: { datasetId: c.datasetId, version: run.datasetVersion, tags: c.tags, provenance: c.provenance },
      });
    }
    for (const t of trials) {
      if (t.status !== 'completed') continue;
      const traceId = randomBytes(16).toString('hex');
      const endMs = t.finishedAt ? Date.parse(t.finishedAt) : Date.now();
      const startMs = Math.max(0, endMs - t.metrics.wallMs);
      const c = byHash.get(t.caseHash);
      await lf.trace({
        traceId,
        name: `eval:${run.name}:${t.caseId}`,
        input: { runId: run.id, caseId: t.caseId, title: c?.title, repeat: t.repeatIndex, subject: run.subject },
        output: { passed: t.passed, assertions: t.assertions, metrics: t.metrics, sessionKey: t.sessionKey },
        startMs,
        endMs,
      });
      await lf.linkRun({ runName: `${run.name}-${run.id}`, datasetItemId: t.caseId, traceId, metadata: { runId: run.id, gitSha: run.gitSha, track: run.track } });
      const scores: Array<[string, number]> = [
        ['passed', t.passed ? 1 : 0],
        ['active_ms', t.metrics.activeMs],
        ['judge_ms', t.metrics.judgeMs],
        ['cost_usd', t.metrics.estimatedCostUsd],
      ];
      if (typeof t.verdict?.score === 'number') scores.push(['rubric_score', t.verdict.score]);
      await lf.ingest(scores.map(([name, value]) => ({ id: randomUUID(), type: 'score-create', body: { id: randomUUID(), traceId, name, value } })));
      mirrored++;
    }
    return { mirrored };
  } catch (err) {
    return { mirrored, error: (err as Error).message };
  }
}
