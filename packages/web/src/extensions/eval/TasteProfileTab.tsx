import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { Badge, Button, Card, EmptyState, IconButton, Meter, Select } from '../../ui/index.ts';
import {
  createTasteTrait,
  deleteTasteTrait,
  getAgreement,
  getTasteProfile,
  getTasteRefreshJob,
  getTasteTraitEvidence,
  refreshTasteProfile,
  runAbJudgeBatch,
  updateTasteTrait,
  type AbPreference,
  type ComparisonAgreement,
  type DeploymentModelRow,
  type EvalRun,
  type EvalSuite,
  type TasteProfile,
  type TasteProfileScope,
  type TasteTrait,
  type TraitModality,
} from './api.ts';
import { fmtPct } from './format.ts';

function kappaLabel(k: number | null | undefined): string {
  if (k == null) return 'Not enough paired votes yet.';
  if (k >= 0.6) return `${k.toFixed(2)} means the judge clearly tracks your taste, well beyond chance.`;
  if (k >= 0.4) return `${k.toFixed(2)} means moderate alignment — more Arena votes will sharpen it.`;
  return `${k.toFixed(2)} means weak alignment so far.`;
}

function TraitRow({ trait, expanded, editing, evidence, onPin, onStartEdit, onSaveEdit, onCancelEdit, onDelete, onToggleEvidence }: {
  trait: TasteTrait; expanded: boolean; editing: boolean; evidence?: AbPreference[];
  onPin: () => void; onStartEdit: () => void; onSaveEdit: (text: string) => void; onCancelEdit: () => void;
  onDelete: () => void; onToggleEvidence: () => void;
}) {
  const [draft, setDraft] = useState(trait.text);
  return (
    <div className="border-b border-line py-3.5 last:border-b-0">
      <div className="flex items-start gap-2.5">
        <div className="min-w-0 flex-1">
          <p className="m-0 text-[14px] font-semibold text-ink">{trait.text}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            <span className={`font-semibold ${trait.importance === 'high' ? 'text-accent-ink' : 'text-muted'}`}>
              {trait.importance === 'high' ? 'Strong' : trait.importance === 'low' ? 'Mild' : 'Moderate'} preference
            </span>
            {trait.modalities.map((m) => <Badge key={m} tone="neutral">{m.toUpperCase()}</Badge>)}
            <span>· {trait.evidenceVoteIds.length} anchor vote{trait.evidenceVoteIds.length === 1 ? '' : 's'}</span>
            {trait.pinned && <Badge tone="accent">Pinned</Badge>}
          </div>
        </div>
        <div className="flex flex-none items-center gap-1">
          <IconButton label={trait.pinned ? `Unpin ${trait.text}` : `Pin ${trait.text}`} size="sm" onClick={onPin} className={trait.pinned ? 'text-accent-ink' : ''}>
            {trait.pinned ? '★' : '☆'}
          </IconButton>
          <IconButton label={`Edit ${trait.text}`} size="sm" onClick={() => (setDraft(trait.text), onStartEdit())}>✎</IconButton>
          <IconButton label={`Remove ${trait.text}`} size="sm" onClick={onDelete}>✕</IconButton>
          <IconButton label={`Show evidence for ${trait.text}`} size="sm" onClick={onToggleEvidence}>{expanded ? '▲' : '▼'}</IconButton>
        </div>
      </div>

      {editing && (
        <div className="mt-2.5 flex flex-col gap-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            className="w-full rounded-xl border border-line bg-surface p-2.5 text-xs text-ink"
          />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={() => onSaveEdit(draft)}>Save</Button>
            <Button size="sm" onClick={onCancelEdit}>Cancel</Button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="mt-2.5 border-l-2 border-line pl-3 text-xs">
          <p className="m-0 mb-1.5 font-semibold text-ink">Why this exists — your anchor votes</p>
          {!evidence || evidence.length === 0 ? (
            <p className="m-0 text-muted">No anchor votes attached yet (added manually).</p>
          ) : (
            evidence.map((ev) => (
              <div key={ev.id} className="border-b border-dashed border-line py-1.5 last:border-b-0">
                <strong className="font-mono text-ink">{ev.caseId}</strong> · score {ev.score != null ? (ev.score > 0 ? `+${ev.score}` : ev.score) : ev.winner}
                {ev.why && <div className="text-muted">“{ev.why}”</div>}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function buildJudgePreview(judgeChoice: string, profile: TasteProfile | null): string {
  const ver = profile?.version ?? 1;
  if (judgeChoice === 'vision') {
    const traits = profile?.traits.map((t) => t.text).slice(0, 4).join(' · ') || 'No traits yet';
    return `Vision LLM judge — UI screenshots\n[Desktop + Mobile screenshots of Model A & Model B]\nTaste Profile v${ver}: ${traits}\nRaw HTML is NOT passed — only rendered screenshots.`;
  }
  if (judgeChoice === 'decision') {
    return `Decision model + LLM fallback\nStep 1: fast classifier scores both answers against Taste Profile v${ver}.\nStep 2: low-confidence or over-budget pairs escalate to the LLM judge with the same profile.`;
  }
  const guidance = profile?.guidance || profile?.traits.map((t) => `- ${t.text}`).join('\n') || 'No guidance yet.';
  return `Judge instructions (with Taste Profile v${ver})\n${guidance}`;
}

function buildJudgeBatchBody(leftRunId: string, rightRunId: string, judgeChoice: string, maxCases: string, models: DeploymentModelRow[]): Record<string, unknown> {
  const firstLlm = models.find((m) => m.provider !== 'clef');
  const firstClef = models.find((m) => m.provider === 'clef');
  const llmId = firstLlm ? `${firstLlm.provider}/${firstLlm.modelId}` : judgeChoice;
  return {
    leftRunId,
    rightRunId,
    judge: { kind: 'llm', modelId: judgeChoice === 'decision' || judgeChoice === 'vision' ? llmId : judgeChoice },
    evaluationMode: judgeChoice === 'vision' ? 'visual' : 'auto',
    maxCases: Number(maxCases) || 48,
    async: true,
    ...(judgeChoice === 'decision' && firstClef && {
      decisionModel: { kind: 'classifier', modelId: `${firstClef.provider}/${firstClef.modelId}` },
    }),
  };
}

function JudgeComparisonBoxes({ agreement }: { agreement: ComparisonAgreement | null }) {
  const tc = agreement?.tasteComparison;
  const baseObs = tc?.withoutTaste?.observedAgreement;
  const alignObs = tc?.withTaste?.observedAgreement;
  const baseKappa = tc?.withoutTaste?.kappa;
  const alignKappa = tc?.withTaste?.kappa;
  const deltaPts = tc?.deltaObservedAgreement != null ? Math.round(tc.deltaObservedAgreement * 100) : null;
  return (
    <>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-line p-3.5 text-xs">
          <div className="flex items-center justify-between font-semibold text-ink">
            <span>Baseline — no profile</span>
            <span className="font-normal text-muted">Before</span>
          </div>
          <div className="mt-2.5 flex justify-between"><span>Agrees with you</span><strong className="tabular-nums">{fmtPct(baseObs)}</strong></div>
          <div className="my-1.5"><Meter value={(baseObs ?? 0) * 100} max={100} label="Baseline agreement" /></div>
          <div className="flex justify-between"><span>Chance-corrected match (κ)</span><strong className="tabular-nums">{baseKappa != null ? baseKappa.toFixed(2) : '—'}</strong></div>
        </div>
        <div className="rounded-xl border border-accent p-3.5 text-xs">
          <div className="flex items-center justify-between font-semibold text-ink">
            <span>Taste-aligned — with profile</span>
            <Badge tone="success">With profile</Badge>
          </div>
          <div className="mt-2.5 flex justify-between"><span>Agrees with you</span><strong className="tabular-nums">{fmtPct(alignObs)}</strong></div>
          <div className="my-1.5"><Meter value={(alignObs ?? 0) * 100} max={100} label="Taste-aligned agreement" tone="accent" /></div>
          <div className="flex justify-between"><span>Chance-corrected match (κ)</span><strong className="tabular-nums">{alignKappa != null ? alignKappa.toFixed(2) : '—'}</strong></div>
          {deltaPts !== null && <p className="m-0 mt-2 text-muted">{deltaPts >= 0 ? `+${deltaPts}` : deltaPts} points vs baseline.</p>}
        </div>
      </div>
      <p className="m-0 mt-3 rounded-xl bg-soft px-3.5 py-2.5 text-xs text-ink-2">
        <strong>How to read this:</strong> “Agrees with you” is how often the judge picks the same side as you. <strong>κ (kappa)</strong> removes chance agreement. {kappaLabel(alignKappa ?? agreement?.kappa)}
      </p>
    </>
  );
}

function JudgeAlignmentCard({ profile, models, runs, agreement, onRefreshAgreement, onError }: {
  profile: TasteProfile | null;
  models: DeploymentModelRow[];
  runs: EvalRun[];
  agreement: ComparisonAgreement | null;
  onRefreshAgreement: () => void;
  onError: (msg: string) => void;
}) {
  const defaultModel = models[0] ? `${models[0].provider}/${models[0].modelId}` : 'decision';
  const [judgeChoice, setJudgeChoice] = useState(defaultModel);
  const [maxCases, setMaxCases] = useState('48');
  const [showPreview, setShowPreview] = useState(false);
  const [running, setRunning] = useState(false);

  const onRunComparison = async () => {
    const completed = runs.filter((r) => r.status === 'completed');
    const first = completed[0];
    const second = completed.find((r) => r.id !== first?.id && r.datasetId === first?.datasetId);
    if (!first || !second) {
      onError('Need at least two completed runs on the same dataset to run a judge comparison.');
      return;
    }
    setRunning(true);
    try {
      const baseBody = buildJudgeBatchBody(first.id, second.id, judgeChoice, maxCases, models);
      await Promise.all([
        runAbJudgeBatch(baseBody),
        runAbJudgeBatch({ ...baseBody, tasteProfile: { scope: profile?.scope.type ?? 'global', suiteId: profile?.scope.suiteId ?? null } }),
      ]);
      onRefreshAgreement();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="m-0 text-[16px] font-semibold text-ink">Judge Alignment</h3>
          <p className="m-0 mt-0.5 text-xs text-muted">Check whether giving the automated judge your Taste Profile makes it pick the way you would.</p>
        </div>
        {agreement && <span className="text-xs text-muted tabular-nums">{agreement.pairedCount} paired verdicts</span>}
      </div>

      <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
        <Select label="Judge model" value={judgeChoice} onChange={(e) => setJudgeChoice(e.target.value)}>
          {models.filter((m) => m.provider !== 'clef').map((m) => (
            <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}</option>
          ))}
          <option value="decision">Decision model + LLM fallback (fast)</option>
          <option value="vision">Vision LLM judge (UI screenshots)</option>
        </Select>
        <Select label="Cases to judge" value={maxCases} onChange={(e) => setMaxCases(e.target.value)}>
          <option value="20">20 cases</option>
          <option value="48">48 cases</option>
          <option value="100">100 cases</option>
        </Select>
        <div className="flex items-end">
          <Button variant="primary" disabled={running} onClick={() => void onRunComparison()} className="w-full">
            {running ? 'Judging…' : 'Run comparison'}
          </Button>
        </div>
      </div>

      <div className="mt-2.5">
        <Button size="sm" variant="ghost" onClick={() => setShowPreview((v) => !v)}>
          {showPreview ? 'Hide judge preview' : 'Preview what the judge sees'}
        </Button>
        {showPreview && (
          <pre className="m-0 mt-2 whitespace-pre-wrap rounded-xl border border-line bg-soft p-3 font-mono text-[11.5px] text-ink">
            {buildJudgePreview(judgeChoice, profile)}
          </pre>
        )}
      </div>

      <JudgeComparisonBoxes agreement={agreement} />
    </Card>
  );
}

export function TasteProfileTab({ suites, models, runs, onProfileChange, onError }: {
  suites: EvalSuite[];
  models: DeploymentModelRow[];
  runs: EvalRun[];
  onProfileChange?: (p: TasteProfile) => void;
  onError: (msg: string) => void;
}) {
  const [scopeType, setScopeType] = useState<'global' | 'suite'>('global');
  const [suiteId, setSuiteId] = useState<string>('');
  const [profile, setProfile] = useState<TasteProfile | null>(null);
  const [missingSuiteOverride, setMissingSuiteOverride] = useState(false);
  const [agreement, setAgreement] = useState<ComparisonAgreement | null>(null);
  const [expandedTraitId, setExpandedTraitId] = useState<string | null>(null);
  const [editingTraitId, setEditingTraitId] = useState<string | null>(null);
  const [evidenceMap, setEvidenceMap] = useState<Record<string, AbPreference[]>>({});
  const [adding, setAdding] = useState(false);
  const [newText, setNewText] = useState('');
  const [newModality, setNewModality] = useState<TraitModality>('prose');
  const [newImportance, setNewImportance] = useState<'low' | 'medium' | 'high'>('medium');
  const [refreshing, setRefreshing] = useState(false);

  const [reloadTick, setReloadTick] = useState(0);
  const currentScope: TasteProfileScope = scopeType === 'suite' ? { type: 'suite', suiteId } : { type: 'global', suiteId: null };

  const loadProfile = useCallback(() => { setReloadTick((n) => n + 1); }, []);
  const loadAgreement = useCallback(() => {
    getAgreement(scopeType === 'suite' && suiteId ? { suiteId } : undefined)
      .then((a) => setAgreement(a))
      .catch(() => {});
  }, [scopeType, suiteId]);

  useEffect(() => {
    let alive = true;
    getTasteProfile(scopeType, scopeType === 'suite' ? suiteId : undefined)
      .then((p) => {
        if (!alive) return;
        setMissingSuiteOverride(false);
        setProfile(p);
        if (scopeType === 'global') onProfileChange?.(p);
      })
      .catch(() => {
        if (!alive || scopeType !== 'suite') return;
        setProfile(null);
        setMissingSuiteOverride(true);
      });
    getAgreement(scopeType === 'suite' && suiteId ? { suiteId } : undefined)
      .then((a) => { if (alive) setAgreement(a); })
      .catch(() => {});
    return () => { alive = false; };
  }, [scopeType, suiteId, reloadTick, onProfileChange]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      const job = await refreshTasteProfile(currentScope);
      let status = job.status;
      for (let i = 0; i < 15 && (status === 'queued' || status === 'running'); i++) {
        await new Promise((r) => setTimeout(r, 150));
        status = (await getTasteRefreshJob(job.jobId)).status;
      }
      loadProfile();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  const onAddTrait = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!newText.trim()) return;
    try {
      await createTasteTrait({ text: newText.trim(), modalities: [newModality], importance: newImportance, scope: currentScope });
      setNewText('');
      setAdding(false);
      loadProfile();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const onToggleEvidence = async (id: string) => {
    if (expandedTraitId === id) return setExpandedTraitId(null);
    setExpandedTraitId(id);
    if (!evidenceMap[id]) {
      try {
        const res = await getTasteTraitEvidence(id);
        setEvidenceMap((prev) => ({ ...prev, [id]: res.data }));
      } catch (err) {
        onError((err as Error).message);
      }
    }
  };

  const sortedTraits = [...(profile?.traits ?? [])].sort((a, b) => Number(b.pinned) - Number(a.pinned));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="m-0 text-[18px] font-semibold text-ink">Taste Profile</h2>
            {profile && <Badge tone="neutral">Profile v{profile.version}</Badge>}
          </div>
          <p className="m-0 mt-0.5 text-xs text-muted">What you prefer, learned from your Arena votes. Edit it — the judge listens to this.</p>
        </div>

        <div role="tablist" aria-label="Profile scope" className="inline-flex flex-wrap gap-1 rounded-xl border border-line bg-soft p-1">
          <button
            type="button" role="tab" aria-selected={scopeType === 'global'}
            onClick={() => (setScopeType('global'), setSuiteId(''))}
            className={`cursor-pointer rounded-lg border-0 px-2.5 py-1 text-xs font-semibold ${scopeType === 'global' ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}
          >
            Global
          </button>
          {suites.map((s) => (
            <button
              key={s.id} type="button" role="tab" aria-selected={scopeType === 'suite' && suiteId === s.id}
              onClick={() => (setScopeType('suite'), setSuiteId(s.id))}
              className={`cursor-pointer rounded-lg border-0 px-2.5 py-1 text-xs font-semibold ${scopeType === 'suite' && suiteId === s.id ? 'bg-surface text-ink shadow-thumb' : 'bg-transparent text-muted'}`}
            >
              {s.name}
            </button>
          ))}
        </div>
      </div>

      {profile && profile.pendingVoteCount > 0 && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning-bg px-3.5 py-2.5 text-xs">
          <div>
            <strong className="text-ink">{profile.pendingVoteCount} new Arena vote{profile.pendingVoteCount === 1 ? '' : 's'} since v{profile.version}.</strong>
            <div className="text-muted">Refresh to fold the new votes in — pinned and edited traits are preserved.</div>
          </div>
          <Button size="sm" disabled={refreshing} onClick={() => void onRefresh()}>
            {refreshing ? 'Refreshing…' : 'Refresh profile'}
          </Button>
        </div>
      )}

      <Card>
        {missingSuiteOverride ? (
          <EmptyState title="Using your Global Taste Profile for this suite." detail="Add a preference below or refresh to create a suite-specific override." />
        ) : sortedTraits.length === 0 ? (
          <EmptyState title="No preferences yet for this scope." detail="Add one below, or vote in the Arena and refresh." />
        ) : (
          sortedTraits.map((t) => (
            <TraitRow
              key={t.id}
              trait={t}
              expanded={expandedTraitId === t.id}
              editing={editingTraitId === t.id}
              evidence={evidenceMap[t.id]}
              onPin={() => void updateTasteTrait(t.id, { pinned: !t.pinned }).then(loadProfile).catch((e) => onError((e as Error).message))}
              onStartEdit={() => (setEditingTraitId(t.id), setExpandedTraitId(null))}
              onSaveEdit={(text) => void updateTasteTrait(t.id, { text }).then(() => (setEditingTraitId(null), loadProfile())).catch((e) => onError((e as Error).message))}
              onCancelEdit={() => setEditingTraitId(null)}
              onDelete={() => void deleteTasteTrait(t.id).then(loadProfile).catch((e) => onError((e as Error).message))}
              onToggleEvidence={() => void onToggleEvidence(t.id)}
            />
          ))
        )}
      </Card>

      <div className="flex flex-wrap items-center gap-2.5">
        <Button onClick={() => setAdding((v) => !v)}>+ Add a preference</Button>
        <Button variant="ghost" disabled={refreshing} onClick={() => void onRefresh()}>
          {refreshing ? 'Refreshing…' : 'Refresh profile'}
        </Button>
        <span className="text-xs text-muted">Pinned preferences stay at the top and are always shown to the judge.</span>
      </div>

      {adding && (
        <Card>
          <form onSubmit={(e) => void onAddTrait(e)} className="flex flex-col gap-3">
            <label className="text-xs font-semibold text-ink">
              Preference, in plain words
              <input
                required value={newText} onChange={(e) => setNewText(e.target.value)} maxLength={500}
                placeholder="e.g. Prefers a short answer with the takeaway first"
                className="mt-1 block w-full rounded-xl border border-line bg-surface px-3 py-2 text-xs text-ink"
              />
            </label>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Select label="Modality" value={newModality} onChange={(e) => setNewModality(e.target.value as TraitModality)}>
                <option value="prose">Prose</option>
                <option value="ui">UI</option>
                <option value="code">Code</option>
                <option value="analysis">Analysis</option>
                <option value="all">All modalities</option>
              </Select>
              <Select label="Strength" value={newImportance} onChange={(e) => setNewImportance(e.target.value as 'low' | 'medium' | 'high')}>
                <option value="high">Strong</option>
                <option value="medium">Moderate</option>
                <option value="low">Mild</option>
              </Select>
            </div>
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="primary">Add preference</Button>
              <Button size="sm" onClick={() => setAdding(false)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}

      <JudgeAlignmentCard
        profile={profile}
        models={models}
        runs={runs}
        agreement={agreement}
        onRefreshAgreement={loadAgreement}
        onError={onError}
      />
    </div>
  );
}
