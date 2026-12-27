import { useState, type ReactNode } from 'react';
import { errMsg, plural, usePoll } from '../../format.ts';
import { Badge, Button, DisclosureCard, Meter, Select } from '../../ui/index.ts';
import {
  getAbJudgeJob, startAlignmentCheck, startArenaAutomate,
  type AbJudgeJob, type AgreementDisagreement, type AgreementMetrics, type ComparisonAgreement,
  type DeploymentModelRow, type TasteProfile,
} from './api.ts';
import { fmtPct } from './format.ts';

const READY_AGREEMENT = 0.8;
const READY_MIN_VOTES = 20;
const NON_JUDGE_RE = /embed|asr|diariz|whisper|transcrib/i;

const isClassifierModel = (m: DeploymentModelRow): boolean =>
  m.api === 'systemone' || m.provider === 'clef' || /^clef\b/i.test(m.modelId);

const isLlmJudgeModel = (m: DeploymentModelRow): boolean =>
  !isClassifierModel(m) && !NON_JUDGE_RE.test(m.modelId);

const modelRefStr = (m: DeploymentModelRow): string => `${m.provider}/${m.modelId}`;

function defaultJudgeChoice(models: DeploymentModelRow[]): string {
  if (models.some(isClassifierModel)) return 'clef';
  const llm = models.find(isLlmJudgeModel);
  return llm ? modelRefStr(llm) : 'vision';
}

function buildJudgePayload(
  judgeChoice: string,
  maxCases: string,
  profile: TasteProfile | null,
  models: DeploymentModelRow[],
  suiteId: string,
  includeBaseline: boolean,
): Record<string, unknown> {
  const clef = models.find(isClassifierModel);
  const fallback = models.find(isLlmJudgeModel);
  const llmId = judgeChoice === 'clef' || judgeChoice === 'vision'
    ? (fallback ? modelRefStr(fallback) : judgeChoice)
    : judgeChoice;
  return {
    judge: { kind: 'llm', modelId: llmId },
    evaluationMode: judgeChoice === 'vision' ? 'visual' : 'auto',
    maxCases: Number(maxCases) || 48,
    includeBaseline,
    ...(suiteId && { suiteId }),
    tasteProfile: { scope: profile?.scope.type ?? 'global', suiteId: profile?.scope.suiteId ?? null },
    ...(judgeChoice === 'clef' && clef && { decisionModel: { kind: 'classifier', modelId: modelRefStr(clef) } }),
  };
}

function buildJudgePreview(judgeChoice: string, profile: TasteProfile | null, models: DeploymentModelRow[]): string {
  const ver = profile?.version ?? 1;
  const clef = models.find(isClassifierModel);
  const fallback = models.find(isLlmJudgeModel);
  const header = judgeChoice === 'clef' && clef
    ? `Judge: Clef (${modelRefStr(clef)})${fallback ? ` with ${modelRefStr(fallback)} fallback` : ''} — Constitution v${ver}`
    : judgeChoice === 'vision'
      ? `Judge: Vision LLM (UI screenshots) — Constitution v${ver}`
      : `Judge: ${judgeChoice} — Constitution v${ver}`;
  const rules = profile?.traits.map((t) => `- ${t.text}`).join('\n') || 'No rules yet.';
  const intro = profile?.guidance?.trim() && !/^User preferences \(\d+ votes/i.test(profile.guidance.trim()) ? `${profile.guidance.trim()}\n\n` : '';
  return `${header}\n\n${intro}${rules}`;
}

function alignmentStatus(withTaste: AgreementMetrics | null | undefined) {
  const paired = withTaste?.pairedCount ?? 0;
  const obs = withTaste?.observedAgreement;
  if (obs == null || paired === 0) return { label: 'Not tested yet', cls: 'text-muted', ready: false };
  if (obs >= READY_AGREEMENT && paired >= READY_MIN_VOTES) return { label: `Ready (${fmtPct(obs)})`, cls: 'text-success', ready: true };
  if (obs >= 0.75) return { label: `Strong (${fmtPct(obs)})`, cls: 'text-success', ready: false };
  if (obs >= 0.55) return { label: `Moderate (${fmtPct(obs)})`, cls: 'text-ink-2', ready: false };
  return { label: `Needs work (${fmtPct(obs)})`, cls: 'text-danger', ready: false };
}

function AlignmentBox({ title, badge, obs, paired, kappa, meterLabel, accent, footer }: {
  title: string; badge: ReactNode; obs?: number | null; paired?: number; kappa?: number | null;
  meterLabel: string; accent?: boolean; footer?: string | null;
}) {
  const tip = kappa != null ? `Chance-corrected agreement (κ): ${kappa.toFixed(2)}` : undefined;
  return (
    <div title={tip} className={`rounded-xl border ${accent ? 'border-accent/50' : 'border-line'} p-3 text-xs`}>
      <div className="flex items-center justify-between font-semibold text-ink"><span>{title}</span>{badge}</div>
      <div className="mt-2 flex justify-between">
        <span className="text-muted">{paired ? `${plural(paired, 'voted pair')}` : 'No paired votes'}</span>
        <strong className="tabular-nums text-ink">{fmtPct(obs)}</strong>
      </div>
      <div className="my-1.5"><Meter value={(obs ?? 0) * 100} max={100} label={meterLabel} tone={accent ? 'accent' : undefined} /></div>
      {footer && <p className="m-0 text-muted">{footer}</p>}
    </div>
  );
}

function DisagreementList({ items }: { items: AgreementDisagreement[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="mt-3">
      <button type="button" onClick={() => setOpen((v) => !v)} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-muted hover:text-ink hover:underline">
        {open ? 'Hide disagreements' : `Inspect ${plural(items.length, 'disagreement')}`}
      </button>
      {open && (
        <ul className="mt-2 divide-y divide-line rounded-xl border border-line bg-soft p-0 list-none text-xs">
          {items.map((d, i) => (
            <li key={`${d.datasetId}:${d.caseId}:${d.judgeModel}:${i}`} className="px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-medium text-ink">{d.caseId}</span>
                <span className="text-muted">You: {d.humanWinner} / Judge: {d.judgeWinner}</span>
              </div>
              {d.humanWhy && <p className="m-0 mt-1 text-ink-2">Your note: “{d.humanWhy}”</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ActiveJobBar({ job, kind }: { job: AbJudgeJob; kind: 'align' | 'automate' }) {
  const { completed, total } = job.progress;
  const label = kind === 'align' ? 'Testing alignment against Arena votes' : 'Automating unvoted Arena pairs';
  return (
    <div className="mt-3 rounded-xl border border-line bg-soft px-3 py-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-ink">{label}</span>
        <span className="tabular-nums text-muted">{completed}/{total || '…'}</span>
      </div>
      <div className="mt-1.5"><Meter value={completed} max={Math.max(1, total)} label={label} tone="accent" /></div>
    </div>
  );
}

function JudgeControlsRow({ clefModel, fallbackLlm, llmModels, judgeChoice, maxCases, running, activeKind, ready, onJudgeChange, onMaxCasesChange, onStart }: {
  clefModel: DeploymentModelRow | undefined; fallbackLlm: DeploymentModelRow | undefined; llmModels: DeploymentModelRow[];
  judgeChoice: string; maxCases: string; running: boolean; activeKind: 'align' | 'automate' | null; ready: boolean;
  onJudgeChange: (v: string) => void; onMaxCasesChange: (v: string) => void; onStart: (kind: 'align' | 'automate') => void;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-3">
      <Select label="Judge" value={judgeChoice} onChange={(e) => onJudgeChange(e.target.value)}>
        {clefModel && (
          <option value="clef">
            Clef ({modelRefStr(clefModel)}){fallbackLlm ? ` + ${fallbackLlm.modelId}` : ''}
          </option>
        )}
        {llmModels.map((m) => <option key={modelRefStr(m)} value={modelRefStr(m)}>{modelRefStr(m)}</option>)}
        <option value="vision">Vision LLM (UI screenshots)</option>
      </Select>
      <Select label="Sample" value={maxCases} onChange={(e) => onMaxCasesChange(e.target.value)}>
        <option value="20">20 pairs</option>
        <option value="48">48 pairs</option>
        <option value="100">100 pairs</option>
      </Select>
      <div className="flex items-end gap-2">
        <Button variant="primary" disabled={running} onClick={() => onStart('align')} className="flex-1">
          {running && activeKind === 'align' ? 'Testing…' : 'Test alignment'}
        </Button>
        <Button variant={ready ? 'primary' : 'secondary'} disabled={running} onClick={() => onStart('automate')} title={ready ? 'Judge unvoted Arena pairs with your Constitution' : 'Recommended once Constitution agreement reaches 80%+'}>
          {running && activeKind === 'automate' ? 'Judging…' : 'Automate'}
        </Button>
      </div>
    </div>
  );
}

function JudgeBreakdownList({ judges }: { judges: NonNullable<ComparisonAgreement['judges']> }) {
  if (!judges.length) return null;
  return (
    <ul className="mt-3 divide-y divide-line rounded-xl border border-line p-0 list-none text-xs">
      {judges.map((j) => {
        const shown = j.withTaste ?? j.metrics;
        return (
          <li key={j.judgeModel} className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <span className="font-mono text-ink">{j.judgeModel}</span>
              <span className="ml-2 text-muted">{j.withTaste ? 'Constitution' : 'Baseline only'}</span>
            </div>
            <div className="flex flex-none items-center gap-2">
              {j.judgeKind === 'classifier' && <Badge tone="accent">Clef</Badge>}
              <span className="tabular-nums font-medium text-ink">{fmtPct(shown.observedAgreement)}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function alignmentFooter(deltaPts: number | null, humanCount: number): string {
  if (deltaPts !== null) return `${deltaPts >= 0 ? `+${deltaPts}` : deltaPts} points vs baseline.`;
  return humanCount > 0 ? `${plural(humanCount, 'Arena vote')} ready to test against.` : 'Vote in the Arena to calibrate the judge.';
}

function resolveJudgeChoice(judgeChoice: string, models: DeploymentModelRow[], clefModel: DeploymentModelRow | undefined, llmModels: DeploymentModelRow[]): string {
  const valid = judgeChoice === 'vision' || (judgeChoice === 'clef' && Boolean(clefModel)) || llmModels.some((m) => modelRefStr(m) === judgeChoice);
  return valid || models.length === 0 ? judgeChoice : defaultJudgeChoice(models);
}

function useJudgeJob(onRefreshAgreement: () => void, onError: (msg: string) => void) {
  const [activeJob, setActiveJob] = useState<{ job: AbJudgeJob; kind: 'align' | 'automate' } | null>(null);
  const [lastSummary, setLastSummary] = useState<string | null>(null);
  const running = Boolean(activeJob && (activeJob.job.status === 'queued' || activeJob.job.status === 'running'));

  usePoll(running, () => {
    if (!activeJob) return;
    return getAbJudgeJob(activeJob.job.jobId).then((next) => {
      if (next.status === 'queued' || next.status === 'running') return setActiveJob({ ...activeJob, job: next });
      setActiveJob(null);
      if (next.status === 'failed') return onError(next.error || 'Judge job failed.');
      const { evaluated, skipped, errors } = next.progress;
      if (evaluated === 0 && (skipped > 0 || errors > 0)) {
        const details = [skipped > 0 && `${skipped} skipped`, errors > 0 && `${errors} failed`].filter(Boolean).join(', ');
        return onError(`No pairs could be judged (${details}).`);
      }
      const noun = activeJob.kind === 'align' ? 'voted pair' : 'unvoted Arena pair';
      const verb = activeJob.kind === 'align' ? 'Checked' : 'Judged';
      setLastSummary(`${verb} ${plural(evaluated, noun)} with ${next.judgeModel}.`);
      onRefreshAgreement();
    }).catch((err) => { setActiveJob(null); onError(errMsg(err)); });
  }, 1200);

  const launch = async (kind: 'align' | 'automate', payload: Record<string, unknown>) => {
    setLastSummary(null);
    try {
      const job = kind === 'align' ? await startAlignmentCheck(payload) : await startArenaAutomate(payload);
      setActiveJob({ job, kind });
    } catch (err) {
      onError(errMsg(err));
    }
  };
  return { activeJob, lastSummary, running, launch };
}

export function JudgeAlignmentSection({ profile, suiteId, models, agreement, onRefreshAgreement, onError }: {
  profile: TasteProfile | null; suiteId: string; models: DeploymentModelRow[];
  agreement: ComparisonAgreement | null; onRefreshAgreement: () => void; onError: (msg: string) => void;
}) {
  const [judgeChoice, setJudgeChoice] = useState(() => defaultJudgeChoice(models));
  const [maxCases, setMaxCases] = useState('48');
  const [showPreview, setShowPreview] = useState(false);
  const { activeJob, lastSummary, running, launch } = useJudgeJob(onRefreshAgreement, onError);

  const clefModel = models.find(isClassifierModel);
  const llmModels = models.filter(isLlmJudgeModel);
  const effectiveJudgeChoice = resolveJudgeChoice(judgeChoice, models, clefModel, llmModels);
  const startJob = (kind: 'align' | 'automate') => {
    const includeBaseline = kind === 'align' && !agreement?.tasteComparison?.withoutTaste;
    void launch(kind, buildJudgePayload(effectiveJudgeChoice, maxCases, profile, models, suiteId, includeBaseline));
  };

  const tc = agreement?.tasteComparison;
  const status = alignmentStatus(tc?.withTaste);
  const deltaPts = tc?.deltaObservedAgreement != null ? Math.round(tc.deltaObservedAgreement * 100) : null;

  return (
    <DisclosureCard
      title="Judge alignment"
      subtitle={status.ready ? 'Aligned with your votes and ready to automate the Arena' : 'Test Clef against your Arena votes as you tune the Constitution'}
      meta={<span className={`font-medium ${status.cls}`}>{status.label}</span>}
      defaultOpen
      keepMounted
    >
      <JudgeControlsRow
        clefModel={clefModel} fallbackLlm={llmModels[0]} llmModels={llmModels}
        judgeChoice={effectiveJudgeChoice} maxCases={maxCases} running={running} activeKind={activeJob?.kind ?? null} ready={status.ready}
        onJudgeChange={setJudgeChoice} onMaxCasesChange={setMaxCases} onStart={startJob}
      />

      {activeJob && <ActiveJobBar job={activeJob.job} kind={activeJob.kind} />}
      {lastSummary && <p className="m-0 mt-2.5 text-xs text-success">{lastSummary}</p>}

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <AlignmentBox
          title="Without Constitution"
          badge={<span className="font-normal text-muted">Baseline</span>}
          obs={tc?.withoutTaste?.observedAgreement}
          paired={tc?.withoutTaste?.pairedCount}
          kappa={tc?.withoutTaste?.kappa}
          meterLabel="Baseline agreement"
        />
        <AlignmentBox
          title="With Constitution"
          badge={<Badge tone={status.ready ? 'success' : 'neutral'}>{status.ready ? 'Ready' : `v${profile?.version ?? 1}`}</Badge>}
          obs={tc?.withTaste?.observedAgreement}
          paired={tc?.withTaste?.pairedCount}
          kappa={tc?.withTaste?.kappa}
          meterLabel="Constitution agreement"
          accent
          footer={alignmentFooter(deltaPts, agreement?.humanCount ?? 0)}
        />
      </div>

      <JudgeBreakdownList judges={agreement?.judges ?? []} />
      <DisagreementList items={agreement?.disagreements ?? []} />

      <div className="mt-2.5">
        <button type="button" onClick={() => setShowPreview((v) => !v)} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-muted hover:text-ink hover:underline">
          {showPreview ? 'Hide judge prompt' : 'Preview judge prompt'}
        </button>
        {showPreview && <pre className="m-0 mt-2 whitespace-pre-wrap rounded-xl border border-line bg-soft p-3 font-mono text-[11.5px] text-ink">{buildJudgePreview(effectiveJudgeChoice, profile, models)}</pre>}
      </div>
    </DisclosureCard>
  );
}
