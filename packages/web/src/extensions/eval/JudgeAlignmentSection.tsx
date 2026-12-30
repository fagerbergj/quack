import { useState, type SubmitEvent } from 'react';
import { errMsg, plural, usePoll } from '../../format.ts';
import { ActionMenu, Badge, Button, DisclosureCard, MenuItem, Select, StatusStrip, Textarea, ToggleChip } from '../../ui/index.ts';
import {
  createTasteTrait, getAbJudgeJob, startAlignmentCheck, startArenaAutomate,
  type AbJudgeJob, type AbWinner, type AgreementDisagreement, type AgreementMetrics, type ComparisonAgreement,
  type DeploymentModelRow, type Modality, type TasteProfile, type TasteProfileScope, type TraitModality,
} from './api.ts';
import { fmtPct } from './format.ts';
import { PreferenceScopeFields } from './ui.tsx';

const READY_AGREEMENT = 0.8;
const READY_MIN_VOTES = 20;
const INITIAL_DISAGREEMENTS = 5;
const NON_JUDGE_RE = /embed|asr|diariz|whisper|transcrib/i;
const MODALITY_LABELS: Record<Modality, string> = { ui: 'UI', prose: 'Prose', code: 'Code', analysis: 'Analysis' };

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
    ? `Judge: Clef (${modelRefStr(clef)})${fallback ? ` + ${modelRefStr(fallback)}` : ''} (v${ver})`
    : judgeChoice === 'vision'
      ? `Judge: Vision LLM (v${ver})`
      : `Judge: ${judgeChoice} (v${ver})`;
  const rules = profile?.traits.map((t) => `- ${t.text}`).join('\n') || 'No preferences yet.';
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

function resolveJudgeChoice(judgeChoice: string, models: DeploymentModelRow[], clefModel: DeploymentModelRow | undefined, llmModels: DeploymentModelRow[]): string {
  const valid = judgeChoice === 'vision' || (judgeChoice === 'clef' && Boolean(clefModel)) || llmModels.some((m) => modelRefStr(m) === judgeChoice);
  return valid || models.length === 0 ? judgeChoice : defaultJudgeChoice(models);
}

function AlignmentStat({ label, obs, paired, kappa, sub }: {
  label: string; obs?: number | null; paired?: number; kappa?: number | null; sub?: string | null;
}) {
  const tip = [paired ? plural(paired, 'voted pair') : 'No paired votes', kappa != null ? `κ ${kappa.toFixed(2)}` : null].filter(Boolean).join(', ');
  return (
    <div title={tip} className="min-w-0">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 text-[22px] font-bold tracking-[-0.02em] text-ink tabular-nums">{fmtPct(obs)}</div>
      <div className="text-xs text-muted">{sub ?? (paired ? plural(paired, 'pair') : 'Not run')}</div>
    </div>
  );
}

function JudgeControls({ clefModel, fallbackLlm, llmModels, judgeChoice, maxCases, running, activeKind, ready, showPreview, onJudgeChange, onMaxCasesChange, onStart, onTogglePreview }: {
  clefModel: DeploymentModelRow | undefined; fallbackLlm: DeploymentModelRow | undefined; llmModels: DeploymentModelRow[];
  judgeChoice: string; maxCases: string; running: boolean; activeKind: 'align' | 'automate' | null; ready: boolean; showPreview: boolean;
  onJudgeChange: (v: string) => void; onMaxCasesChange: (v: string) => void; onStart: (kind: 'align' | 'automate') => void; onTogglePreview: () => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
        <Select compact aria-label="Judge" value={judgeChoice} onChange={(e) => onJudgeChange(e.target.value)}>
          {clefModel && (
            <option value="clef">
              Clef ({modelRefStr(clefModel)}){fallbackLlm ? ` + ${fallbackLlm.modelId}` : ''}
            </option>
          )}
          {llmModels.map((m) => <option key={modelRefStr(m)} value={modelRefStr(m)}>{modelRefStr(m)}</option>)}
          <option value="vision">Vision LLM</option>
        </Select>
        <Select compact aria-label="Sample" value={maxCases} onChange={(e) => onMaxCasesChange(e.target.value)}>
          <option value="20">20 pairs</option>
          <option value="48">48 pairs</option>
          <option value="100">100 pairs</option>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={running} onClick={() => onStart('align')}>
          {running && activeKind === 'align' ? 'Testing…' : 'Test alignment'}
        </Button>
        <Button size="sm" variant={ready ? 'primary' : 'secondary'} disabled={running} onClick={() => onStart('automate')} title={ready ? 'Judge unvoted Arena pairs with your Constitution' : 'Recommended once alignment reaches 80%+'}>
          {running && activeKind === 'automate' ? 'Judging…' : 'Automate'}
        </Button>
        <div className="ml-auto">
          <ActionMenu label="Alignment options">
            <MenuItem onSelect={onTogglePreview}>{showPreview ? 'Hide judge prompt' : 'Preview judge prompt'}</MenuItem>
          </ActionMenu>
        </div>
      </div>
    </div>
  );
}

function JudgeBreakdownRows({ judges }: { judges: NonNullable<ComparisonAgreement['judges']> }) {
  if (!judges.length) return null;
  return (
    <ul className="m-0 mt-3 list-none divide-y divide-line border-t border-line p-0 text-xs">
      {judges.map((j) => {
        const shown = j.withTaste ?? j.metrics;
        return (
          <li key={j.judgeModel} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-ink">{j.judgeModel}</div>
              <div className="text-muted">{j.withTaste ? 'With Constitution' : 'Baseline only'}</div>
            </div>
            <span className="flex-none font-semibold text-ink tabular-nums">{fmtPct(shown.observedAgreement)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function winnerDisplay(winner: AbWinner, leftModel?: string, rightModel?: string): string {
  if (winner === 'tie') return 'Tie';
  return (winner === 'left' ? leftModel : rightModel) || winner;
}

function ModalityAlignmentStrip({ items, selected, onSelect }: {
  items: NonNullable<ComparisonAgreement['byModality']>;
  selected: Modality | null;
  onSelect: (m: Modality | null) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="mb-2 text-[11px] font-semibold tracking-wider text-muted uppercase">By modality</div>
      <div role="group" aria-label="Alignment by modality" className="flex flex-wrap gap-1.5">
        {items.map((item) => {
          const active = selected === item.modality;
          return (
            <ToggleChip
              key={item.modality}
              active={active}
              onToggle={() => onSelect(active ? null : item.modality)}
              className="inline-flex items-center gap-1.5 text-xs"
            >
              <span>{MODALITY_LABELS[item.modality]}</span>
              <span className="font-semibold tabular-nums">{fmtPct(item.metrics.observedAgreement)}</span>
              <span className="text-[11px] opacity-75 tabular-nums">{plural(item.metrics.pairedCount, 'pair')}</span>
            </ToggleChip>
          );
        })}
      </div>
    </div>
  );
}

function DisagreementRuleComposer({ initialText, initialModality, scope, onSaved, onCancel, onError }: {
  initialText: string; initialModality: Modality; scope: TasteProfileScope;
  onSaved: () => void; onCancel: () => void; onError: (msg: string) => void;
}) {
  const [text, setText] = useState(initialText);
  const [modality, setModality] = useState<TraitModality>(initialModality);
  const [importance, setImportance] = useState<'low' | 'medium' | 'high'>('high');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setSaving(true);
    try {
      await createTasteTrait({ text: text.trim(), modalities: [modality], importance, scope });
      onSaved();
    } catch (err) {
      onError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="mt-2.5 flex flex-col gap-2 border-t border-line pt-2.5">
      <Textarea
        aria-label="Preference rule"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        maxLength={500}
        placeholder="Turn this disagreement into a reusable preference rule"
      />
      <PreferenceScopeFields
        compact
        modalityLabel="Rule modality"
        strengthLabel="Rule strength"
        modality={modality}
        importance={importance}
        onModality={setModality}
        onImportance={setImportance}
      />
      <div className="flex justify-end gap-1.5">
        <Button size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" variant="primary" disabled={saving || !text.trim()}>
          {saving ? 'Saving…' : 'Save rule'}
        </Button>
      </div>
    </form>
  );
}

function DisagreementCard({ item, scope, onTraitAdded, onError }: {
  item: AgreementDisagreement; scope: TasteProfileScope; onTraitAdded?: () => void; onError: (msg: string) => void;
}) {
  const [composing, setComposing] = useState(false);
  const [saved, setSaved] = useState(false);
  const humanPick = winnerDisplay(item.humanWinner, item.leftModel, item.rightModel);
  const judgePick = winnerDisplay(item.judgeWinner, item.leftModel, item.rightModel);

  return (
    <li className="rounded-2xl border border-line bg-soft/40 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-ink" title={item.caseTitle && item.caseTitle !== item.caseId ? item.caseId : undefined}>
            {item.caseTitle || item.caseId}
          </span>
          <Badge tone="neutral">{MODALITY_LABELS[item.modality]}</Badge>
        </div>
        <span className="max-w-[45%] flex-none truncate font-mono text-[11px] text-muted" title={item.judgeModel}>
          {item.judgeModel}
        </span>
      </div>
      <div className="mt-2.5 flex flex-col gap-1.5">
        <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
          <span className="font-semibold text-ink">You</span>
          <div className="min-w-0">
            <div className="truncate font-mono text-ink-2">{humanPick}</div>
            {item.humanWhy && <p className="m-0 mt-0.5 text-ink">{`“${item.humanWhy}”`}</p>}
          </div>
        </div>
        <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
          <span className="font-semibold text-muted">Judge</span>
          <div className="min-w-0">
            <div className="truncate font-mono text-muted">{judgePick}</div>
            {item.judgeReason && <p className="m-0 mt-0.5 text-muted">{item.judgeReason}</p>}
          </div>
        </div>
      </div>
      {composing ? (
        <DisagreementRuleComposer
          initialText={item.humanWhy ?? ''}
          initialModality={item.modality}
          scope={scope}
          onSaved={() => { setComposing(false); setSaved(true); onTraitAdded?.(); }}
          onCancel={() => setComposing(false)}
          onError={onError}
        />
      ) : (
        <div className="mt-2 flex items-center justify-end gap-2">
          {saved && <span className="text-[11px] font-medium text-success">Rule added</span>}
          <Button size="sm" variant="ghost" onClick={() => { setSaved(false); setComposing(true); }}>+ Add rule</Button>
        </div>
      )}
    </li>
  );
}

function DisagreementList({ items, modalityFilter, scope, onClearFilter, onTraitAdded, onError }: {
  items: AgreementDisagreement[]; modalityFilter: Modality | null; scope: TasteProfileScope;
  onClearFilter: () => void; onTraitAdded?: () => void; onError: (msg: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  if (!items.length) return null;
  const visible = modalityFilter ? items.filter((d) => d.modality === modalityFilter) : items;
  const shown = showAll ? visible : visible.slice(0, INITIAL_DISAGREEMENTS);
  const heading = modalityFilter
    ? `${plural(visible.length, 'disagreement')} in ${MODALITY_LABELS[modalityFilter]}`
    : plural(visible.length, 'disagreement');

  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">{heading}</span>
        {modalityFilter && (
          <button type="button" onClick={onClearFilter} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline">
            Show all
          </button>
        )}
      </div>
      {visible.length === 0 ? (
        <p className="m-0 mt-2 text-xs text-muted">{`No disagreements in ${MODALITY_LABELS[modalityFilter!]}.`}</p>
      ) : (
        <>
          <ul aria-label="Judge disagreements" className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
            {shown.map((d, i) => (
              <DisagreementCard key={`${d.datasetId}:${d.caseId}:${d.judgeModel}:${i}`} item={d} scope={scope} onTraitAdded={onTraitAdded} onError={onError} />
            ))}
          </ul>
          {visible.length > INITIAL_DISAGREEMENTS && (
            <div className="mt-2 flex justify-center">
              <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Show fewer' : `Show all ${visible.length}`}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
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
      setLastSummary(`${verb} ${plural(evaluated, noun)}.`);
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

function deriveAlignmentView(
  agreement: ComparisonAgreement | null,
  profile: TasteProfile | null,
  suiteId: string,
  modalityFilter: Modality | null,
) {
  const tc = agreement?.tasteComparison;
  const status = alignmentStatus(tc?.withTaste);
  const deltaPts = tc?.deltaObservedAgreement != null ? Math.round(tc.deltaObservedAgreement * 100) : null;
  const withSub = deltaPts !== null ? `${deltaPts >= 0 ? `+${deltaPts}` : deltaPts} pts vs baseline` : null;
  const scope: TasteProfileScope = profile?.scope ?? (suiteId ? { type: 'suite', suiteId } : { type: 'global', suiteId: null });
  const byModality = agreement?.byModality ?? [];
  const activeModality = modalityFilter && byModality.some((m) => m.modality === modalityFilter) ? modalityFilter : null;
  return { tc, status, withSub, scope, byModality, activeModality };
}

export function JudgeAlignmentSection({ profile, suiteId, models, agreement, onRefreshAgreement, onProfileChange, onError }: {
  profile: TasteProfile | null; suiteId: string; models: DeploymentModelRow[];
  agreement: ComparisonAgreement | null; onRefreshAgreement: () => void; onProfileChange?: () => void; onError: (msg: string) => void;
}) {
  const [judgeChoice, setJudgeChoice] = useState(() => defaultJudgeChoice(models));
  const [maxCases, setMaxCases] = useState('48');
  const [showPreview, setShowPreview] = useState(false);
  const [modalityFilter, setModalityFilter] = useState<Modality | null>(null);
  const { activeJob, lastSummary, running, launch } = useJudgeJob(onRefreshAgreement, onError);

  const clefModel = models.find(isClassifierModel);
  const llmModels = models.filter(isLlmJudgeModel);
  const effectiveJudgeChoice = resolveJudgeChoice(judgeChoice, models, clefModel, llmModels);
  const { tc, status, withSub, scope, byModality, activeModality } = deriveAlignmentView(agreement, profile, suiteId, modalityFilter);
  const startJob = (kind: 'align' | 'automate') => {
    const includeBaseline = kind === 'align' && !tc?.withoutTaste;
    void launch(kind, buildJudgePayload(effectiveJudgeChoice, maxCases, profile, models, suiteId, includeBaseline));
  };

  return (
    <DisclosureCard
      title="Judge alignment"
      meta={<span className={`font-medium ${status.cls}`}>{status.label}</span>}
      defaultOpen
      keepMounted
    >
      <JudgeControls
        clefModel={clefModel} fallbackLlm={llmModels[0]} llmModels={llmModels}
        judgeChoice={effectiveJudgeChoice} maxCases={maxCases} running={running} activeKind={activeJob?.kind ?? null}
        ready={status.ready} showPreview={showPreview}
        onJudgeChange={setJudgeChoice} onMaxCasesChange={setMaxCases} onStart={startJob} onTogglePreview={() => setShowPreview((v) => !v)}
      />

      {activeJob && (
        <div className="mt-3">
          <StatusStrip
            tone="info"
            message={`${activeJob.kind === 'align' ? 'Testing' : 'Judging'} ${activeJob.job.progress.completed}/${activeJob.job.progress.total || '…'} pairs`}
          />
        </div>
      )}
      {lastSummary && <p className="m-0 mt-2.5 text-xs text-success">{lastSummary}</p>}

      {showPreview && (
        <pre className="m-0 mt-3 overflow-x-auto rounded-2xl bg-soft p-3 font-mono text-[11.5px] whitespace-pre-wrap text-ink">{buildJudgePreview(effectiveJudgeChoice, profile, models)}</pre>
      )}

      <div className="mt-3 grid grid-cols-2 gap-4 border-t border-line pt-3">
        <AlignmentStat label="With Constitution" obs={tc?.withTaste?.observedAgreement} paired={tc?.withTaste?.pairedCount} kappa={tc?.withTaste?.kappa} sub={withSub} />
        <AlignmentStat label="Baseline" obs={tc?.withoutTaste?.observedAgreement} paired={tc?.withoutTaste?.pairedCount} kappa={tc?.withoutTaste?.kappa} />
      </div>

      <ModalityAlignmentStrip items={byModality} selected={activeModality} onSelect={setModalityFilter} />
      <JudgeBreakdownRows judges={agreement?.judges ?? []} />
      <DisagreementList
        items={agreement?.disagreements ?? []}
        modalityFilter={activeModality}
        scope={scope}
        onClearFilter={() => setModalityFilter(null)}
        onTraitAdded={onProfileChange}
        onError={onError}
      />
    </DisclosureCard>
  );
}
