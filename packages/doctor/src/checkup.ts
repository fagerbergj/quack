import { randomUUID } from 'node:crypto';
import { submitToSession } from '@quack/sdk';
import type { DoctorDb } from './db.ts';
import type { ActiveCheckup, CheckItem, Checkup, CheckupResult, CheckupScope, Diagnosis, DiagnosisOutcome, RunTrigger, Signal } from './types.ts';

export type CheckupExecutor = (opts: { checkup: Checkup; checks: CheckItem[]; signals: Signal[] }) => Promise<CheckupResult[]>;
export type CheckupManagerDeps = {
  db: DoctorDb; distributorUrl: string; fetch: typeof fetch; now: () => number;
  getChecks: () => CheckItem[]; getActiveSignals: () => Signal[];
  attachDiagnosisToCheck: (checkId: string, diagnosis: Diagnosis) => void;
  executeCheckup?: CheckupExecutor;
};

function buildCheckupPrompt(checkup: Checkup, checks: CheckItem[], signals: Signal[]): string {
  return [
    `Run checkup \`${checkup.id}\` (trigger: ${checkup.trigger}).`,
    'Investigate each scoped issue below using `doctor_status`, `doctor_run_checks`, and `doctor_signals`.',
    `For every subject, call \`doctor_record_diagnosis\` with \`checkup_id: "${checkup.id}"\`, a reproducibility outcome ("still_failing", "cleared", or "inconclusive"), a 1-2 sentence plain-English summary, and a concrete recommendation.`,
    'Then seal a concise `doctor.report` artifact via `deliver_artifact`.',
    ...(checks.length ? ['Scoped checks:\n' + checks.map((c) => `- ${c.id} (${c.name}, ${c.status}): ${c.title}`).join('\n')] : []),
    ...(signals.length ? ['Scoped signals:\n' + signals.map((s) => `- ${s.id} (${s.kind}, ${s.severity}): ${s.title}`).join('\n')] : []),
  ].join('\n\n');
}

function summarizeResults(results: readonly CheckupResult[]): string {
  if (!results.length) return 'No open issues needed investigation.';
  const still = results.filter((r) => r.diagnosis.outcome === 'still_failing').length;
  const cleared = results.filter((r) => r.diagnosis.outcome === 'cleared').length;
  return [`Investigated ${results.length} issue${results.length === 1 ? '' : 's'}`, still && `${still} still failing`, cleared && `${cleared} cleared`].filter(Boolean).join('; ') + '.';
}

const fallbackDiagnosis = (checkupId: string, subjectName: string, stillActive: boolean, investigatedAt: string): Diagnosis => ({
  outcome: stillActive ? 'inconclusive' : 'cleared',
  checkupId,
  summary: stillActive ? `The checkup reviewed ${subjectName}, but could not confirm a single root cause automatically.` : `${subjectName} appears to have cleared during the checkup.`,
  recommendation: stillActive ? 'Review the primary action on this card, then re-run the check.' : 'No further action is needed unless the issue returns.',
  investigatedAt,
});

/** Manages on-demand and scheduled Doctor v2 agent checkups and attaches structured diagnoses. */
export function createCheckupManager(deps: CheckupManagerDeps) {
  let active: { checkup: Checkup; recorded: Map<string, CheckupResult> } | undefined;
  const tasks = new Set<Promise<void>>();

  function finalize(checkup: Checkup, results: CheckupResult[]): void {
    for (const r of results) {
      if (r.subjectType === 'check' && r.checkId) deps.attachDiagnosisToCheck(r.checkId, r.diagnosis);
      else if (r.subjectType === 'signal' && r.signalId) deps.db.attachDiagnosisToSignal(r.signalId, r.diagnosis, deps.now());
    }
    Object.assign(checkup, { status: 'completed', completedAt: new Date(deps.now()).toISOString(), results, summary: summarizeResults(results) });
    deps.db.saveCheckup(checkup);
    if (active?.checkup.id === checkup.id) active = undefined;
  }

  function fail(checkup: Checkup, message: string): void {
    Object.assign(checkup, { status: 'failed', completedAt: new Date(deps.now()).toISOString(), error: message.slice(0, 240) });
    deps.db.saveCheckup(checkup);
    if (active?.checkup.id === checkup.id) active = undefined;
  }

  function resolveScopeTargets(scope: CheckupScope): { checks: CheckItem[]; signals: Signal[] } {
    const allChecks = deps.getChecks();
    if (!scope.checkIds && !scope.signalIds) {
      return { checks: allChecks.filter((c) => c.status === 'failing' || c.status === 'warning'), signals: deps.getActiveSignals() };
    }
    const checkSet = new Set(scope.checkIds ?? []);
    return {
      checks: allChecks.filter((c) => checkSet.has(c.id)),
      signals: (scope.signalIds ?? []).map((id) => deps.db.getSignal(id)).filter((s): s is Signal => Boolean(s)),
    };
  }

  function start(trigger: RunTrigger, scope: CheckupScope): { ok: true; checkup: Checkup } | { ok: false; activeCheckupId: string } {
    if (active) return { ok: false, activeCheckupId: active.checkup.id };
    const id = `chk_${randomUUID().slice(0, 12)}`;
    const sessionKey = `doctor:checkup-${id.slice(4, 12)}`;
    const targets = resolveScopeTargets(scope);
    const checkup: Checkup = {
      id, status: 'running', trigger, startedAt: new Date(deps.now()).toISOString(), sessionKey,
      scope: { ...(targets.checks.length && { checkIds: targets.checks.map((c) => c.id) }), ...(targets.signals.length && { signalIds: targets.signals.map((s) => s.id) }) },
    };
    deps.db.saveCheckup(checkup);
    active = { checkup, recorded: new Map() };
    const task = (async () => {
      try {
        if (deps.executeCheckup) return finalize(checkup, await deps.executeCheckup({ checkup, checks: targets.checks, signals: targets.signals }));
        if (!targets.checks.length && !targets.signals.length) return finalize(checkup, []);
        const reply = await submitToSession(deps.distributorUrl, {
          key: sessionKey, agent: 'quack', title: 'Doctor Checkup', requestId: `doctor-checkup:${id}`,
          skills: ['doctor'],
          input: buildCheckupPrompt(checkup, targets.checks, targets.signals),
        }, deps.fetch);
        if (!reply.ok) fail(checkup, `Could not start checkup session (HTTP ${reply.status}).`);
      } catch (err) {
        fail(checkup, err instanceof Error ? err.message : String(err));
      }
    })();
    tasks.add(task);
    void task.finally(() => { tasks.delete(task); });
    return { ok: true, checkup: { ...checkup } };
  }

  function recordDiagnosis(input: {
    checkupId?: string; subjectType: 'check' | 'signal'; subjectId: string;
    outcome: DiagnosisOutcome; summary: string; recommendation: string;
  }): { ok: boolean; detail: string } {
    const investigatedAt = new Date(deps.now()).toISOString();
    const checkupId = input.checkupId ?? active?.checkup.id;
    const diagnosis: Diagnosis = { outcome: input.outcome, ...(checkupId && { checkupId }), summary: input.summary, recommendation: input.recommendation, investigatedAt };
    if (input.subjectType === 'check') {
      if (!deps.getChecks().some((c) => c.id === input.subjectId)) return { ok: false, detail: `Unknown check: ${input.subjectId}` };
      deps.attachDiagnosisToCheck(input.subjectId, diagnosis);
    } else if (!deps.db.attachDiagnosisToSignal(input.subjectId, diagnosis, deps.now())) {
      return { ok: false, detail: `Unknown signal: ${input.subjectId}` };
    }
    if (active && (!input.checkupId || input.checkupId === active.checkup.id)) {
      const result: CheckupResult = input.subjectType === 'check'
        ? { subjectType: 'check', checkId: input.subjectId, diagnosis, investigatedAt }
        : { subjectType: 'signal', signalId: input.subjectId, diagnosis, investigatedAt };
      active.recorded.set(`${input.subjectType}:${input.subjectId}`, result);
    }
    return { ok: true, detail: `Recorded ${input.outcome} diagnosis for ${input.subjectType} ${input.subjectId}.` };
  }

  function onSessionRunEnded(sessionKey: string, outcome?: string): void {
    if (!active || active.checkup.sessionKey !== sessionKey) return;
    const { checkup, recorded } = active;
    if (outcome === 'failed' || outcome === 'aborted') return fail(checkup, `Checkup session ended with status: ${outcome}.`);
    const investigatedAt = new Date(deps.now()).toISOString();
    const results: CheckupResult[] = [...recorded.values()];
    const checksById = new Map(deps.getChecks().map((c) => [c.id, c]));
    for (const cid of checkup.scope.checkIds ?? []) {
      if (recorded.has(`check:${cid}`)) continue;
      const ch = checksById.get(cid);
      results.push({ subjectType: 'check', checkId: cid, diagnosis: fallbackDiagnosis(checkup.id, ch?.name ?? cid, Boolean(ch && (ch.status === 'failing' || ch.status === 'warning')), investigatedAt), investigatedAt });
    }
    for (const sid of checkup.scope.signalIds ?? []) {
      if (recorded.has(`signal:${sid}`)) continue;
      const sig = deps.db.getSignal(sid);
      results.push({ subjectType: 'signal', signalId: sid, diagnosis: fallbackDiagnosis(checkup.id, sig?.title ?? sid, sig?.state === 'active', investigatedAt), investigatedAt });
    }
    finalize(checkup, results);
  }

  return {
    start, recordDiagnosis, onSessionRunEnded,
    getActive: (): ActiveCheckup | undefined => active
      ? { id: active.checkup.id, status: active.checkup.status as 'queued' | 'running', trigger: active.checkup.trigger, startedAt: active.checkup.startedAt, ...(active.checkup.sessionKey && { sessionKey: active.checkup.sessionKey }) }
      : undefined,
    get: deps.db.getCheckup,
    async waitIdle() { while (tasks.size > 0) await Promise.allSettled(tasks); },
  };
}
