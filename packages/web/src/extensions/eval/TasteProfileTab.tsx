import { useCallback, useEffect, useState, type ReactNode, type SubmitEvent } from 'react';
import { errMsg, plural } from '../../format.ts';
import { ActionMenu, Badge, Button, Card, DisclosureCard, EmptyState, ListCard, MenuDivider, MenuItem, Meter, Select, StatusStrip } from '../../ui/index.ts';
import {
  createTasteTrait, deleteTasteTrait, getAgreement, getTasteProfile, getTasteRefreshJob, getTasteTraitEvidence,
  refreshTasteProfile, runAbJudgeBatch, updateTasteTrait,
  type AbPreference, type ComparisonAgreement, type DeploymentModelRow, type EvalRun, type EvalSuite,
  type TasteProfile, type TasteProfileScope, type TasteTrait, type TraitModality,
} from './api.ts';
import { fmtPct } from './format.ts';

function kappaLabel(k: number | null | undefined): string {
  if (k == null) return 'Not enough paired votes yet.';
  if (k >= 0.6) return `${k.toFixed(2)} — judge clearly tracks your taste beyond chance.`;
  if (k >= 0.4) return `${k.toFixed(2)} — moderate alignment; more Arena votes will sharpen it.`;
  return `${k.toFixed(2)} — weak alignment so far.`;
}

const formatModality = (m: TraitModality) => (m === 'ui' ? 'UI' : m === 'all' ? 'All' : m.charAt(0).toUpperCase() + m.slice(1));
const STRENGTH_LABEL = { high: 'Strong', medium: 'Moderate', low: 'Mild' } as const;

function traitMeta(trait: TasteTrait) {
  const strength = STRENGTH_LABEL[trait.importance];
  const mods = trait.modalities.map(formatModality).join(', ');
  const votes = trait.evidenceVoteIds.length;
  const title = [trait.pinned && 'Pinned', strength, mods, votes > 0 ? plural(votes, 'vote') : 'Manual'].filter(Boolean).join(', ');
  return { mods, strength, title };
}

function TraitRow({ trait, expanded, editing, evidence, onPin, onStartEdit, onSaveEdit, onCancelEdit, onDelete, onToggleEvidence }: {
  trait: TasteTrait; expanded: boolean; editing: boolean; evidence?: AbPreference[];
  onPin: () => void; onStartEdit: () => void; onSaveEdit: (text: string) => void; onCancelEdit: () => void; onDelete: () => void; onToggleEvidence: () => void;
}) {
  const [draft, setDraft] = useState(trait.text);
  const meta = traitMeta(trait);
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-2">
        <button type="button" aria-expanded={expanded} aria-label={`Show evidence for ${trait.text}`} onClick={onToggleEvidence} className="flex min-w-0 flex-1 cursor-pointer items-start justify-between gap-3 border-0 bg-transparent p-0 text-left">
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] leading-snug font-medium text-ink">
              {trait.pinned && <span aria-hidden="true" className="mr-1.5 text-accent-ink">★</span>}
              {trait.text}
            </span>
            <span title={meta.title} className="mt-0.5 block text-xs text-muted">{meta.mods}</span>
          </span>
          <span title={meta.title} className="flex-none text-xs text-muted">{meta.strength}</span>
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
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} className="w-full rounded-[10px] border border-line bg-soft px-3 py-2 text-xs text-ink outline-none focus:border-line-strong focus:bg-surface" />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={() => onSaveEdit(draft)}>Save</Button>
            <Button size="sm" onClick={onCancelEdit}>Cancel</Button>
          </div>
        </div>
      )}
      {expanded && (
        <div className="mt-2.5 border-l-2 border-line pl-3 text-xs">
          {!evidence?.length ? <p className="m-0 text-muted">Added manually — no anchor votes attached.</p> : evidence.map((ev) => (
            <div key={ev.id} className="border-b border-dashed border-line py-1.5 last:border-b-0">
              <strong className="font-mono text-ink">{ev.caseId}</strong>
              {ev.why && <div className="mt-0.5 text-ink-2">“{ev.why}”</div>}
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function buildJudgePreview(judgeChoice: string, profile: TasteProfile | null): string {
  const ver = profile?.version ?? 1;
  if (judgeChoice === 'vision') return `Vision LLM judge — UI screenshots\nTaste Profile v${ver}: ${profile?.traits.map((t) => t.text).slice(0, 4).join('; ') || 'No traits yet'}`;
  if (judgeChoice === 'decision') return `Decision model + LLM fallback (Taste Profile v${ver})`;
  return `Judge instructions (Taste Profile v${ver})\n${profile?.guidance || profile?.traits.map((t) => `- ${t.text}`).join('\n') || 'No guidance yet.'}`;
}

function buildJudgeBatchBody(leftRunId: string, rightRunId: string, judgeChoice: string, maxCases: string, models: DeploymentModelRow[]): Record<string, unknown> {
  const firstLlm = models.find((m) => m.provider !== 'clef');
  const firstClef = models.find((m) => m.provider === 'clef');
  const llmId = firstLlm ? `${firstLlm.provider}/${firstLlm.modelId}` : judgeChoice;
  return {
    leftRunId, rightRunId,
    judge: { kind: 'llm', modelId: judgeChoice === 'decision' || judgeChoice === 'vision' ? llmId : judgeChoice },
    evaluationMode: judgeChoice === 'vision' ? 'visual' : 'auto',
    maxCases: Number(maxCases) || 48,
    async: true,
    ...(judgeChoice === 'decision' && firstClef && { decisionModel: { kind: 'classifier', modelId: `${firstClef.provider}/${firstClef.modelId}` } }),
  };
}

function AlignmentBox({ title, badge, obs, kappa, meterLabel, accent, footer }: {
  title: string; badge: ReactNode; obs?: number | null; kappa?: number | null; meterLabel: string; accent?: boolean; footer?: string | null;
}) {
  return (
    <div className={`rounded-xl border ${accent ? 'border-accent/50' : 'border-line'} p-3 text-xs`}>
      <div className="flex items-center justify-between font-semibold text-ink"><span>{title}</span>{badge}</div>
      <div className="mt-2 flex justify-between"><span>Agrees with you</span><strong className="tabular-nums">{fmtPct(obs)}</strong></div>
      <div className="my-1.5"><Meter value={(obs ?? 0) * 100} max={100} label={meterLabel} tone={accent ? 'accent' : undefined} /></div>
      <div className="flex justify-between"><span>Chance-corrected match (κ)</span><strong className="tabular-nums">{kappa != null ? kappa.toFixed(2) : '—'}</strong></div>
      {footer && <p className="m-0 mt-1.5 text-muted">{footer}</p>}
    </div>
  );
}

function agreementQuality(obs: number | null | undefined, kappa: number | null | undefined, paired: number) {
  if (obs == null || paired === 0) return { label: 'Not measured yet', cls: 'text-muted' };
  if (obs >= 0.75 && (kappa == null || kappa >= 0.5)) return { label: `Strong (${fmtPct(obs)})`, cls: 'text-success' };
  if (obs >= 0.55 && (kappa == null || kappa >= 0.25)) return { label: `Moderate (${fmtPct(obs)})`, cls: 'text-ink-2' };
  return { label: `Poor (${fmtPct(obs)})`, cls: 'text-danger' };
}

function JudgeAlignmentDisclosure({ profile, models, runs, agreement, onRefreshAgreement, onError }: {
  profile: TasteProfile | null; models: DeploymentModelRow[]; runs: EvalRun[]; agreement: ComparisonAgreement | null;
  onRefreshAgreement: () => void; onError: (msg: string) => void;
}) {
  const [judgeChoice, setJudgeChoice] = useState(() => (models[0] ? `${models[0].provider}/${models[0].modelId}` : 'decision'));
  const [maxCases, setMaxCases] = useState('48');
  const [showPreview, setShowPreview] = useState(false);
  const [running, setRunning] = useState(false);

  const onRunComparison = async () => {
    const completed = runs.filter((r) => r.status === 'completed');
    const first = completed[0];
    const second = completed.find((r) => r.id !== first?.id && r.datasetId === first?.datasetId);
    if (!first || !second) return onError('Need at least two completed runs on the same dataset to run a judge comparison.');
    setRunning(true);
    try {
      const baseBody = buildJudgeBatchBody(first.id, second.id, judgeChoice, maxCases, models);
      await Promise.all([
        runAbJudgeBatch(baseBody),
        runAbJudgeBatch({ ...baseBody, tasteProfile: { scope: profile?.scope.type ?? 'global', suiteId: profile?.scope.suiteId ?? null } }),
      ]);
      onRefreshAgreement();
    } catch (err) {
      onError(errMsg(err));
    } finally {
      setRunning(false);
    }
  };

  const tc = agreement?.tasteComparison;
  const alignObs = tc?.withTaste?.observedAgreement ?? agreement?.observedAgreement;
  const alignKappa = tc?.withTaste?.kappa ?? agreement?.kappa;
  const quality = agreementQuality(alignObs, alignKappa, tc?.withTaste?.pairedCount ?? agreement?.pairedCount ?? 0);
  const deltaPts = tc?.deltaObservedAgreement != null ? Math.round(tc.deltaObservedAgreement * 100) : null;

  return (
    <DisclosureCard title="AI judge agreement" subtitle="How often the AI judge matches your Arena votes" meta={<span className={`font-medium ${quality.cls}`}>{quality.label}</span>} keepMounted>
      <div className="grid gap-2.5 sm:grid-cols-3">
        <Select label="Judge model" value={judgeChoice} onChange={(e) => setJudgeChoice(e.target.value)}>
          {models.filter((m) => m.provider !== 'clef').map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}</option>)}
          <option value="decision">Decision model + LLM fallback</option>
          <option value="vision">Vision LLM judge</option>
        </Select>
        <Select label="Cases" value={maxCases} onChange={(e) => setMaxCases(e.target.value)}>
          <option value="20">20 cases</option>
          <option value="48">48 cases</option>
          <option value="100">100 cases</option>
        </Select>
        <div className="flex items-end">
          <Button variant="primary" disabled={running} onClick={() => void onRunComparison()} className="w-full">{running ? 'Judging…' : 'Run comparison'}</Button>
        </div>
      </div>
      <div className="mt-2">
        <button type="button" onClick={() => setShowPreview((v) => !v)} className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-muted hover:text-ink hover:underline">
          {showPreview ? 'Hide judge preview' : 'Preview judge prompt'}
        </button>
        {showPreview && <pre className="m-0 mt-2 whitespace-pre-wrap rounded-xl border border-line bg-soft p-3 font-mono text-[11.5px] text-ink">{buildJudgePreview(judgeChoice, profile)}</pre>}
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <AlignmentBox title="Baseline — no profile" badge={<span className="font-normal text-muted">Before</span>} obs={tc?.withoutTaste?.observedAgreement} kappa={tc?.withoutTaste?.kappa} meterLabel="Baseline agreement" />
        <AlignmentBox title="Taste-aligned — with profile" badge={<Badge tone="success">With profile</Badge>} obs={tc?.withTaste?.observedAgreement} kappa={tc?.withTaste?.kappa} meterLabel="Taste-aligned agreement" accent footer={deltaPts !== null ? `${deltaPts >= 0 ? `+${deltaPts}` : deltaPts} points vs baseline.` : null} />
      </div>
      <p className="m-0 mt-2.5 text-xs text-muted">{kappaLabel(tc?.withTaste?.kappa ?? agreement?.kappa)}</p>
    </DisclosureCard>
  );
}

export function TasteProfileTab({ suites, models, runs, onProfileChange, onError }: {
  suites: EvalSuite[]; models: DeploymentModelRow[]; runs: EvalRun[]; onProfileChange?: (p: TasteProfile) => void; onError: (msg: string) => void;
}) {
  const [scopeValue, setScopeValue] = useState('global');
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
  const loadProfile = useCallback(() => setReloadTick((n) => n + 1), []);
  const loadAgreement = useCallback(() => { getAgreement(suiteId ? { suiteId } : undefined).then(setAgreement).catch(() => {}); }, [suiteId]);

  useEffect(() => {
    let alive = true;
    getTasteProfile(scopeType, suiteId || undefined)
      .then((p) => { if (alive) { setMissingSuiteOverride(false); setProfile(p); if (scopeType === 'global') onProfileChange?.(p); } })
      .catch(() => { if (alive && scopeType === 'suite') { setProfile(null); setMissingSuiteOverride(true); } });
    getAgreement(suiteId ? { suiteId } : undefined).then((a) => { if (alive) setAgreement(a); }).catch(() => {});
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
    } catch (err) { onError(errMsg(err)); } finally { setRefreshing(false); }
  };

  const onAddTrait = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!newText.trim()) return;
    try {
      await createTasteTrait({ text: newText.trim(), modalities: [newModality], importance: newImportance, scope: currentScope });
      setNewText(''); setAdding(false); loadProfile();
    } catch (err) { onError(errMsg(err)); }
  };

  const onToggleEvidence = async (id: string) => {
    if (expandedTraitId === id) return setExpandedTraitId(null);
    setExpandedTraitId(id);
    if (!evidenceMap[id]) {
      try { const res = await getTasteTraitEvidence(id); setEvidenceMap((prev) => ({ ...prev, [id]: res.data })); }
      catch (err) { onError(errMsg(err)); }
    }
  };

  const mutate = (p: Promise<unknown>) => void p.then(loadProfile).catch((e) => onError(errMsg(e)));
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
          <Button size="sm" variant="primary" onClick={() => setAdding((v) => !v)}>{adding ? 'Close' : '+ Add'}</Button>
          <ActionMenu label="Profile actions">
            <MenuItem onSelect={() => void onRefresh()}>{refreshing ? 'Refreshing…' : 'Refresh from Arena votes'}</MenuItem>
          </ActionMenu>
        </div>
      </div>

      {profile && profile.pendingVoteCount > 0 && (
        <StatusStrip tone="warning" message={`${plural(profile.pendingVoteCount, 'new Arena vote')} since v${profile.version}`} actionLabel={refreshing ? 'Refreshing…' : 'Refresh'} actionDisabled={refreshing} onAction={() => void onRefresh()} />
      )}

      {adding && (
        <Card>
          <form onSubmit={(e) => void onAddTrait(e)} className="flex flex-col gap-3">
            <label className="text-xs font-semibold text-ink">
              Preference
              <input required value={newText} onChange={(e) => setNewText(e.target.value)} maxLength={500} placeholder="e.g. Lead with the takeaway; skip filler" className="mt-1 block w-full rounded-[10px] border border-line bg-soft px-3 py-2 text-xs text-ink outline-none focus:border-line-strong focus:bg-surface" />
            </label>
            <div className="grid grid-cols-2 gap-2.5">
              <Select label="Modality" value={newModality} onChange={(e) => setNewModality(e.target.value as TraitModality)}>
                <option value="prose">Prose</option><option value="ui">UI</option><option value="code">Code</option><option value="analysis">Analysis</option><option value="all">All modalities</option>
              </Select>
              <Select label="Strength" value={newImportance} onChange={(e) => setNewImportance(e.target.value as 'low' | 'medium' | 'high')}>
                <option value="high">Strong</option><option value="medium">Moderate</option><option value="low">Mild</option>
              </Select>
            </div>
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setAdding(false)}>Cancel</Button>
              <Button type="submit" size="sm" variant="primary">Add</Button>
            </div>
          </form>
        </Card>
      )}

      {missingSuiteOverride ? (
        <EmptyState title="Using Global Taste Profile" detail="Add a preference or refresh to create a suite-specific override." />
      ) : sortedTraits.length === 0 ? (
        <EmptyState title="No preferences yet" detail="Add one above, or vote in the Arena and refresh." />
      ) : (
        <ListCard>
          {sortedTraits.map((t) => (
            <TraitRow
              key={t.id} trait={t} expanded={expandedTraitId === t.id} editing={editingTraitId === t.id} evidence={evidenceMap[t.id]}
              onPin={() => mutate(updateTasteTrait(t.id, { pinned: !t.pinned }))}
              onStartEdit={() => (setEditingTraitId(t.id), setExpandedTraitId(null))}
              onSaveEdit={(text) => mutate(updateTasteTrait(t.id, { text }).then(() => setEditingTraitId(null)))}
              onCancelEdit={() => setEditingTraitId(null)}
              onDelete={() => mutate(deleteTasteTrait(t.id))}
              onToggleEvidence={() => void onToggleEvidence(t.id)}
            />
          ))}
        </ListCard>
      )}

      <JudgeAlignmentDisclosure profile={profile} models={models} runs={runs} agreement={agreement} onRefreshAgreement={loadAgreement} onError={onError} />
    </div>
  );
}
