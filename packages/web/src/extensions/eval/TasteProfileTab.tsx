import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { ActionMenu, Badge, Button, Card, EmptyState, ListCard, MenuDivider, MenuItem, Meter, Select } from '../../ui/index.ts';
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
  if (k >= 0.6) return `${k.toFixed(2)} — judge clearly tracks your taste beyond chance.`;
  if (k >= 0.4) return `${k.toFixed(2)} — moderate alignment; more Arena votes will sharpen it.`;
  return `${k.toFixed(2)} — weak alignment so far.`;
}

function formatModality(m: TraitModality): string {
  if (m === 'ui') return 'UI';
  if (m === 'all') return 'All';
  return m.charAt(0).toUpperCase() + m.slice(1);
}

function traitMetaLine(trait: TasteTrait): string {
  const strength = trait.importance === 'high' ? 'Strong' : trait.importance === 'low' ? 'Mild' : 'Moderate';
  const mods = trait.modalities.map(formatModality).join(', ');
  const votes = trait.evidenceVoteIds.length;
  const parts = [strength, mods, votes > 0 ? `${votes} vote${votes === 1 ? '' : 's'}` : 'Manual'];
  if (trait.pinned) parts.unshift('Pinned');
  return parts.join(' · ');
}

function TraitRow({ trait, expanded, editing, evidence, onPin, onStartEdit, onSaveEdit, onCancelEdit, onDelete, onToggleEvidence }: {
  trait: TasteTrait; expanded: boolean; editing: boolean; evidence?: AbPreference[];
  onPin: () => void; onStartEdit: () => void; onSaveEdit: (text: string) => void; onCancelEdit: () => void;
  onDelete: () => void; onToggleEvidence: () => void;
}) {
  const [draft, setDraft] = useState(trait.text);
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`Show evidence for ${trait.text}`}
          onClick={onToggleEvidence}
          className="flex min-w-0 flex-1 cursor-pointer items-start justify-between gap-2 border-0 bg-transparent p-0 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] leading-snug font-medium text-ink">
              {trait.pinned && <span aria-hidden="true" className="mr-1.5 text-accent-ink">★</span>}
              {trait.text}
            </span>
            <span className="mt-0.5 block text-xs text-muted">{traitMetaLine(trait)}</span>
          </span>
        </button>
        <ActionMenu label={`Actions for ${trait.text}`}>
          <MenuItem onSelect={onPin}>{trait.pinned ? 'Unpin preference' : 'Pin preference'}</MenuItem>
          <MenuItem onSelect={() => (setDraft(trait.text), onStartEdit())}>Edit</MenuItem>
          <MenuDivider />
          <MenuItem tone="danger" onSelect={onDelete}>Remove</MenuItem>
        </ActionMenu>
      </div>

      {editing && (
        <div className="mt-2.5 flex flex-col gap-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            className="w-full rounded-[10px] border border-line bg-soft px-3 py-2 text-xs text-ink outline-none focus:border-line-strong focus:bg-surface"
          />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={() => onSaveEdit(draft)}>Save</Button>
            <Button size="sm" onClick={onCancelEdit}>Cancel</Button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="mt-2.5 border-l-2 border-line pl-3 text-xs">
          {!evidence || evidence.length === 0 ? (
            <p className="m-0 text-muted">Added manually — no anchor votes attached.</p>
          ) : (
            evidence.map((ev) => (
              <div key={ev.id} className="border-b border-dashed border-line py-1.5 last:border-b-0">
                <strong className="font-mono text-ink">{ev.caseId}</strong>
                {ev.why && <div className="mt-0.5 text-ink-2">“{ev.why}”</div>}
              </div>
            ))
          )}
        </div>
      )}
    </li>
  );
}

function buildJudgePreview(judgeChoice: string, profile: TasteProfile | null): string {
  const ver = profile?.version ?? 1;
  if (judgeChoice === 'vision') {
    const traits = profile?.traits.map((t) => t.text).slice(0, 4).join(' · ') || 'No traits yet';
    return `Vision LLM judge — UI screenshots\nTaste Profile v${ver}: ${traits}`;
  }
  if (judgeChoice === 'decision') {
    return `Decision model + LLM fallback (Taste Profile v${ver})`;
  }
  const guidance = profile?.guidance || profile?.traits.map((t) => `- ${t.text}`).join('\n') || 'No guidance yet.';
  return `Judge instructions (Taste Profile v${ver})\n${guidance}`;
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
        <div className="rounded-xl border border-line p-3 text-xs">
          <div className="flex items-center justify-between font-semibold text-ink">
            <span>Baseline — no profile</span>
            <span className="font-normal text-muted">Before</span>
          </div>
          <div className="mt-2 flex justify-between"><span>Agrees with you</span><strong className="tabular-nums">{fmtPct(baseObs)}</strong></div>
          <div className="my-1.5"><Meter value={(baseObs ?? 0) * 100} max={100} label="Baseline agreement" /></div>
          <div className="flex justify-between"><span>Chance-corrected match (κ)</span><strong className="tabular-nums">{baseKappa != null ? baseKappa.toFixed(2) : '—'}</strong></div>
        </div>
        <div className="rounded-xl border border-accent/50 p-3 text-xs">
          <div className="flex items-center justify-between font-semibold text-ink">
            <span>Taste-aligned — with profile</span>
            <Badge tone="success">With profile</Badge>
          </div>
          <div className="mt-2 flex justify-between"><span>Agrees with you</span><strong className="tabular-nums">{fmtPct(alignObs)}</strong></div>
          <div className="my-1.5"><Meter value={(alignObs ?? 0) * 100} max={100} label="Taste-aligned agreement" tone="accent" /></div>
          <div className="flex justify-between"><span>Chance-corrected match (κ)</span><strong className="tabular-nums">{alignKappa != null ? alignKappa.toFixed(2) : '—'}</strong></div>
          {deltaPts !== null && <p className="m-0 mt-1.5 text-muted">{deltaPts >= 0 ? `+${deltaPts}` : deltaPts} points vs baseline.</p>}
        </div>
      </div>
      <p className="m-0 mt-2.5 text-xs text-muted">{kappaLabel(alignKappa ?? agreement?.kappa)}</p>
    </>
  );
}

function agreementQuality(obs: number | null | undefined, kappa: number | null | undefined, paired: number): { label: string; cls: string } {
  if (obs == null || paired === 0) return { label: 'Not measured yet', cls: 'text-muted' };
  if (obs >= 0.75 && (kappa == null || kappa >= 0.5)) return { label: `Strong · ${fmtPct(obs)}`, cls: 'text-success' };
  if (obs >= 0.55 && (kappa == null || kappa >= 0.25)) return { label: `Moderate · ${fmtPct(obs)}`, cls: 'text-ink-2' };
  return { label: `Poor · ${fmtPct(obs)}`, cls: 'text-danger' };
}

function JudgeAlignmentDisclosure({ profile, models, runs, agreement, onRefreshAgreement, onError }: {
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

  const tc = agreement?.tasteComparison;
  const alignObs = tc?.withTaste?.observedAgreement ?? agreement?.observedAgreement;
  const alignKappa = tc?.withTaste?.kappa ?? agreement?.kappa;
  const paired = tc?.withTaste?.pairedCount ?? agreement?.pairedCount ?? 0;
  const quality = agreementQuality(alignObs, alignKappa, paired);

  return (
    <details className="rounded-xl border border-line bg-surface shadow-card">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-ink">AI judge agreement</span>
          <span className="block text-xs text-muted">How often the AI judge matches your Arena votes</span>
        </span>
        <span className="flex flex-none items-center gap-2 text-xs tabular-nums">
          <span className={`font-medium ${quality.cls}`}>{quality.label}</span>
          <span aria-hidden="true" className="text-muted">›</span>
        </span>
      </summary>
      <div className="border-t border-line px-4 pt-3 pb-4">
        <div className="grid gap-2.5 sm:grid-cols-3">
          <Select label="Judge model" value={judgeChoice} onChange={(e) => setJudgeChoice(e.target.value)}>
            {models.filter((m) => m.provider !== 'clef').map((m) => (
              <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}</option>
            ))}
            <option value="decision">Decision model + LLM fallback</option>
            <option value="vision">Vision LLM judge</option>
          </Select>
          <Select label="Cases" value={maxCases} onChange={(e) => setMaxCases(e.target.value)}>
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
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowPreview((v) => !v)}
            className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-muted hover:text-ink hover:underline"
          >
            {showPreview ? 'Hide judge preview' : 'Preview judge prompt'}
          </button>
          {showPreview && (
            <pre className="m-0 mt-2 whitespace-pre-wrap rounded-xl border border-line bg-soft p-3 font-mono text-[11.5px] text-ink">
              {buildJudgePreview(judgeChoice, profile)}
            </pre>
          )}
        </div>
        <JudgeComparisonBoxes agreement={agreement} />
      </div>
    </details>
  );
}

function AddTraitCard({ newText, newModality, newImportance, onText, onModality, onImportance, onSubmit, onCancel }: {
  newText: string; newModality: TraitModality; newImportance: 'low' | 'medium' | 'high';
  onText: (v: string) => void; onModality: (v: TraitModality) => void; onImportance: (v: 'low' | 'medium' | 'high') => void;
  onSubmit: (e: SubmitEvent) => void; onCancel: () => void;
}) {
  return (
    <Card>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <label className="text-xs font-semibold text-ink">
          Preference
          <input
            required value={newText} onChange={(e) => onText(e.target.value)} maxLength={500}
            placeholder="e.g. Lead with the takeaway; skip filler"
            className="mt-1 block w-full rounded-[10px] border border-line bg-soft px-3 py-2 text-xs text-ink outline-none focus:border-line-strong focus:bg-surface"
          />
        </label>
        <div className="grid grid-cols-2 gap-2.5">
          <Select label="Modality" value={newModality} onChange={(e) => onModality(e.target.value as TraitModality)}>
            <option value="prose">Prose</option>
            <option value="ui">UI</option>
            <option value="code">Code</option>
            <option value="analysis">Analysis</option>
            <option value="all">All modalities</option>
          </Select>
          <Select label="Strength" value={newImportance} onChange={(e) => onImportance(e.target.value as 'low' | 'medium' | 'high')}>
            <option value="high">Strong</option>
            <option value="medium">Moderate</option>
            <option value="low">Mild</option>
          </Select>
        </div>
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onCancel}>Cancel</Button>
          <Button type="submit" size="sm" variant="primary">Add</Button>
        </div>
      </form>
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
  const [scopeValue, setScopeValue] = useState<string>('global');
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

  const scopeType: 'global' | 'suite' = scopeValue === 'global' ? 'global' : 'suite';
  const suiteId = scopeType === 'suite' ? scopeValue : '';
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
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Select aria-label="Profile scope" value={scopeValue} onChange={(e) => setScopeValue(e.target.value)} className="min-w-0 max-w-[220px] bg-surface">
          <option value="global">Global (all suites)</option>
          {suites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
        {profile && <span className="text-xs text-muted tabular-nums">Profile v{profile.version}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="primary" onClick={() => setAdding((v) => !v)}>
            {adding ? 'Close' : '+ Add'}
          </Button>
          <ActionMenu label="Profile actions">
            <MenuItem onSelect={() => void onRefresh()}>{refreshing ? 'Refreshing…' : 'Refresh from Arena votes'}</MenuItem>
          </ActionMenu>
        </div>
      </div>

      {profile && profile.pendingVoteCount > 0 && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-line bg-soft px-3.5 py-2 text-xs">
          <span className="flex items-center gap-2 text-ink-2">
            <span aria-hidden="true" className="h-1.5 w-1.5 flex-none rounded-full bg-warning" />
            <span>{profile.pendingVoteCount} new Arena vote{profile.pendingVoteCount === 1 ? '' : 's'} since v{profile.version}</span>
          </span>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void onRefresh()}
            className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-link hover:underline disabled:opacity-50"
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      )}

      {adding && (
        <AddTraitCard
          newText={newText} newModality={newModality} newImportance={newImportance}
          onText={setNewText} onModality={setNewModality} onImportance={setNewImportance}
          onSubmit={(e) => void onAddTrait(e)} onCancel={() => setAdding(false)}
        />
      )}

      {missingSuiteOverride ? (
        <EmptyState title="Using Global Taste Profile" detail="Add a preference or refresh to create a suite-specific override." />
      ) : sortedTraits.length === 0 ? (
        <EmptyState title="No preferences yet" detail="Add one above, or vote in the Arena and refresh." />
      ) : (
        <ListCard>
          {sortedTraits.map((t) => (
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
          ))}
        </ListCard>
      )}

      <JudgeAlignmentDisclosure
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
