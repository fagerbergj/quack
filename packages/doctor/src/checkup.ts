import { randomUUID } from 'node:crypto';
import { submitToSession } from '@quack/sdk';
import type { DoctorDb } from './db.ts';
import type {
  ActiveCheckup,
  CheckItem,
  Checkup,
  CheckupResult,
  CheckupScope,
  Diagnosis,
  DiagnosisOutcome,
  RunTrigger,
  Signal,
} from './types.ts';

export type CheckupExecutor = (opts: {
  checkup: Checkup;
  checks: CheckItem[];
  signals: Signal[];
}) => Promise<CheckupResult[]>;

export type CheckupManagerDeps = {
  db: DoctorDb;
  distributorUrl: string;
  fetch: typeof fetch;
  now: () => number;
  getChecks: () => CheckItem[];
  getActiveSignals: () => Signal[];
  attachDiagnosisToCheck: (checkId: string, diagnosis: Diagnosis) => void;
  executeCheckup?: CheckupExecutor;
};

function buildCheckupPrompt(checkup: Checkup, checks: CheckItem[], signals: Signal[]): string {
  const lines = [
    `Load the doctor skill and run checkup \`${checkup.id}\` (trigger: ${checkup.trigger}).`,
    'Investigate each scoped issue below using `doctor_status`, `doctor_run_checks`, and `doctor_signals`.',
    `For every subject, call \`doctor_record_diagnosis\` with \`checkup_id: "${checkup.id}"\`, a reproducibility outcome ("still_failing", "cleared", or "inconclusive"), a 1-2 sentence plain-English summary, and a concrete recommendation.`,
    'Then seal a concise `doctor.report` artifact via `deliver_artifact`.',
  ];
  if (checks.length > 0) {
    lines.push('Scoped checks:\n' + checks.map((c) => `- ${c.id} (${c.name}, ${c.status}): ${c.title}`).join('\n'));
  }
  if (signals.length > 0) {
    lines.push('Scoped signals:\n' + signals.map((s) => `- ${s.id} (${s.kind}, ${s.severity}): ${s.title}`).join('\n'));
  }
  return lines.join('\n\n');
}

function summarizeResults(results: readonly CheckupResult[]): string {
  if (results.length === 0) return 'No open issues needed investigation.';
  const still = results.filter((r) => r.diagnosis.outcome === 'still_failing').length;
  const cleared = results.filter((r) => r.diagnosis.outcome === 'cleared').length;
  const parts = [`Investigated ${results.length} issue${results.length === 1 ? '' : 's'}`];
  if (still > 0) parts.push(`${still} still failing`);
  if (cleared > 0) parts.push(`${cleared} cleared`);
  return `${parts.join('; ')}.`;
}

function fallbackDiagnosis(checkupId: string, subjectName: string, stillActive: boolean, investigatedAt: string): Diagnosis {
  return {
    outcome: stillActive ? 'inconclusive' : 'cleared',
    checkupId,
    summary: stillActive
      ? `The checkup reviewed ${subjectName}, but could not confirm a single root cause automatically.`
      : `${subjectName} appears to have cleared during the checkup.`,
    recommendation: stillActive
      ? 'Review the primary action on this card, then re-run the check.'
      : 'No further action is needed unless the issue returns.',
    investigatedAt,
  };
}

/** Manages on-demand and scheduled Doctor v2 agent checkups and attaches structured diagnoses. */
export function createCheckupManager(deps: CheckupManagerDeps) {
  let active: { checkup: Checkup; recorded: Map<string, CheckupResult> } | undefined;
  const tasks = new Set<Promise<void>>();

  function applyResult(res: CheckupResult): void {
    if (res.subjectType === 'check' && res.checkId) {
      deps.attachDiagnosisToCheck(res.checkId, res.diagnosis);
    } else if (res.subjectType === 'signal' && res.signalId) {
      deps.db.attachDiagnosisToSignal(res.signalId, res.diagnosis, deps.now());
    }
  }

  function finalize(checkup: Checkup, results: CheckupResult[]): void {
    for (const r of results) applyResult(r);
    checkup.status = 'completed';
    checkup.completedAt = new Date(deps.now()).toISOString();
    checkup.results = results;
    checkup.summary = summarizeResults(results);
    deps.db.saveCheckup(checkup);
    if (active?.checkup.id === checkup.id) active = undefined;
  }

  function fail(checkup: Checkup, message: string): void {
    checkup.status = 'failed';
    checkup.completedAt = new Date(deps.now()).toISOString();
    checkup.error = message.slice(0, 240);
    deps.db.saveCheckup(checkup);
    if (active?.checkup.id === checkup.id) active = undefined;
  }

  function resolveScopeTargets(scope: CheckupScope): { checks: CheckItem[]; signals: Signal[] } {
    const allChecks = deps.getChecks();
    const activeSignals = deps.getActiveSignals();
    if (!scope.checkIds && !scope.signalIds) {
      return {
        checks: allChecks.filter((c) => c.status === 'failing' || c.status === 'warning'),
        signals: activeSignals,
      };
    }
    const checkSet = new Set(scope.checkIds ?? []);
    const signalIds = scope.signalIds ?? [];
    const checks = allChecks.filter((c) => checkSet.has(c.id));
    const signals = signalIds.map((id) => deps.db.getSignal(id)).filter((s): s is Signal => Boolean(s));
    return { checks, signals };
  }

  function start(trigger: RunTrigger, scope: CheckupScope): { ok: true; checkup: Checkup } | { ok: false; activeCheckupId: string } {
    if (active) return { ok: false, activeCheckupId: active.checkup.id };
    const id = `chk_${randomUUID().slice(0, 12)}`;
    const sessionKey = `doctor:checkup-${id.slice(4, 12)}`;
    const targets = resolveScopeTargets(scope);
    const effectiveScope: CheckupScope = {
      ...(targets.checks.length > 0 && { checkIds: targets.checks.map((c) => c.id) }),
      ...(targets.signals.length > 0 && { signalIds: targets.signals.map((s) => s.id) }),
    };
    const checkup: Checkup = {
      id,
      status: 'running',
      trigger,
      scope: effectiveScope,
      startedAt: new Date(deps.now()).toISOString(),
      sessionKey,
    };
    deps.db.saveCheckup(checkup);
    active = { checkup, recorded: new Map() };

    const task = (async () => {
      try {
        if (deps.executeCheckup) {
          const results = await deps.executeCheckup({ checkup, checks: targets.checks, signals: targets.signals });
          finalize(checkup, results);
          return;
        }
        if (targets.checks.length === 0 && targets.signals.length === 0) {
          finalize(checkup, []);
          return;
        }
        const reply = await submitToSession(
          deps.distributorUrl,
          {
            key: sessionKey,
            agent: 'quack',
            title: 'Doctor Checkup',
            requestId: `doctor-checkup:${id}`,
            input: buildCheckupPrompt(checkup, targets.checks, targets.signals),
          },
          deps.fetch,
        );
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
    checkupId?: string;
    subjectType: 'check' | 'signal';
    subjectId: string;
    outcome: DiagnosisOutcome;
    summary: string;
    recommendation: string;
  }): { ok: boolean; detail: string } {
    const investigatedAt = new Date(deps.now()).toISOString();
    const checkupId = input.checkupId ?? active?.checkup.id;
    const diagnosis: Diagnosis = {
      outcome: input.outcome,
      ...(checkupId && { checkupId }),
      summary: input.summary,
      recommendation: input.recommendation,
      investigatedAt,
    };
    const result: CheckupResult = input.subjectType === 'check'
      ? { subjectType: 'check', checkId: input.subjectId, diagnosis, investigatedAt }
      : { subjectType: 'signal', signalId: input.subjectId, diagnosis, investigatedAt };

    if (input.subjectType === 'check') {
      if (!deps.getChecks().some((c) => c.id === input.subjectId)) return { ok: false, detail: `Unknown check: ${input.subjectId}` };
      deps.attachDiagnosisToCheck(input.subjectId, diagnosis);
    } else {
      if (!deps.db.attachDiagnosisToSignal(input.subjectId, diagnosis, deps.now())) return { ok: false, detail: `Unknown signal: ${input.subjectId}` };
    }
    if (active && (!input.checkupId || input.checkupId === active.checkup.id)) {
      active.recorded.set(`${input.subjectType}:${input.subjectId}`, result);
    }
    return { ok: true, detail: `Recorded ${input.outcome} diagnosis for ${input.subjectType} ${input.subjectId}.` };
  }

  function onSessionRunEnded(sessionKey: string, outcome?: string): void {
    if (!active || active.checkup.sessionKey !== sessionKey) return;
    const { checkup, recorded } = active;
    if (outcome === 'failed' || outcome === 'aborted') {
      fail(checkup, `Checkup session ended with status: ${outcome}.`);
      return;
    }
    const investigatedAt = new Date(deps.now()).toISOString();
    const results: CheckupResult[] = [...recorded.values()];
    const checksById = new Map(deps.getChecks().map((c) => [c.id, c]));
    for (const cid of checkup.scope.checkIds ?? []) {
      if (recorded.has(`check:${cid}`)) continue;
      const ch = checksById.get(cid);
      const still = ch ? ch.status === 'failing' || ch.status === 'warning' : false;
      results.push({ subjectType: 'check', checkId: cid, diagnosis: fallbackDiagnosis(checkup.id, ch?.name ?? cid, still, investigatedAt), investigatedAt });
    }
    for (const sid of checkup.scope.signalIds ?? []) {
      if (recorded.has(`signal:${sid}`)) continue;
      const sig = deps.db.getSignal(sid);
      const still = sig?.state === 'active';
      results.push({ subjectType: 'signal', signalId: sid, diagnosis: fallbackDiagnosis(checkup.id, sig?.title ?? sid, Boolean(still), investigatedAt), investigatedAt });
    }
    finalize(checkup, results);
  }

  function getActive(): ActiveCheckup | undefined {
    if (!active) return undefined;
    const c = active.checkup;
    return { id: c.id, status: c.status as 'queued' | 'running', trigger: c.trigger, startedAt: c.startedAt, ...(c.sessionKey && { sessionKey: c.sessionKey }) };
  }

  async function waitIdle(): Promise<void> {
    while (tasks.size > 0) await Promise.allSettled(tasks);
  }

  return { start, recordDiagnosis, onSessionRunEnded, getActive, get: deps.db.getCheckup, waitIdle };
}
