import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { errMsg } from '../../format.ts';
import { ActionMenu, Button, Card, EmptyState, ListCard, MenuDivider, MenuItem, Segmented, Select, Textarea } from '../../ui/index.ts';
import {
  createTasteTrait, deleteTasteTrait, getAgreement, getTasteProfile, getTasteRefreshJob,
  getTasteTraitEvidence, refreshTasteProfile, updateTasteGuidance, updateTasteTrait,
  type AbPreference, type ComparisonAgreement, type DeploymentModelRow, type EvalRun,
  type EvalSuite, type TasteProfile, type TasteProfileScope, type TasteTrait, type TraitModality,
} from './api.ts';
import { JudgeAlignmentSection } from './JudgeAlignmentSection.tsx';

const formatModality = (m: TraitModality) => (m === 'ui' ? 'UI' : m === 'all' ? 'All' : m.charAt(0).toUpperCase() + m.slice(1));
const STRENGTH_LABEL = { high: 'Strong', medium: 'Moderate', low: 'Mild' } as const;
const STRENGTH_RANK = { high: 2, medium: 1, low: 0 } as const;
const isAutoGuidance = (s: string) => !s.trim() || /^User preferences \(\d+ votes/i.test(s.trim());

const STARTER_GUIDANCE = 'Short, accurate, to-the-point output. Lead with the answer. No flowery language, filler, hype, jargon, or hedging.';
const STARTER_RULES: ReadonlyArray<{ text: string; modalities: TraitModality[]; importance: 'high' | 'medium' }> = [
  { text: 'Lead with the answer or takeaway; keep responses short, accurate, and to the point', modalities: ['all'], importance: 'high' },
  { text: 'Do not leak process or investigation steps into the answer — present the result directly and use progressive disclosure for supporting details', modalities: ['all'], importance: 'high' },
  { text: 'Cut flowery language, filler, hedging, and wordy stock phrases ("in order to", "is able to")', modalities: ['prose'], importance: 'high' },
  { text: 'State what software actually does instead of anthropomorphizing it ("wants", "decides", "refuses")', modalities: ['prose'], importance: 'medium' },
  { text: 'Focus each paragraph on one topic; pull 3+ parallel items into a parallel list or table', modalities: ['prose'], importance: 'medium' },
  { text: 'Use one consistent name per concept; never blame the user in errors — state the problem and the fix', modalities: ['prose'], importance: 'medium' },
  { text: 'Proposals and decision records must state the concrete ask and weigh real downsides fairly', modalities: ['analysis'], importance: 'medium' },
  { text: 'Flag real defects (swallowed errors, unbounded retries or caches, N+1 loops, flaky tests) and skip style nitpicks', modalities: ['code'], importance: 'high' },
  { text: 'Reject placeholder stubs, leaky abstractions, hand-rolled stdlib replacements, and unexplained suppressions', modalities: ['code'], importance: 'high' },
  { text: 'Comments must explain why or a non-obvious constraint — never restate code, narrate history, or run into essays', modalities: ['code'], importance: 'medium' },
  { text: 'Calm, scannable rows: 1 headline, 1 single-fact subtitle, and 1 right-aligned signal — never cram multiple facts on one line', modalities: ['ui'], importance: 'high' },
  { text: 'Avoid visual clutter: no badge rainbows, repeated boxed primary buttons, garish CTA rows, or unhelpful subtext', modalities: ['ui'], importance: 'high' },
];

function RuleScopeFields({ modality, importance, onModality, onImportance }: {
  modality: TraitModality; importance: 'low' | 'medium' | 'high';
  onModality: (m: TraitModality) => void; onImportance: (i: 'low' | 'medium' | 'high') => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-2.5">
      <Select label="Applies to" value={modality} onChange={(e) => onModality(e.target.value as TraitModality)}>
        <option value="all">All</option><option value="prose">Prose</option><option value="code">Code</option><option value="ui">UI</option><option value="analysis">Analysis</option>
      </Select>
      <Select label="Strength" value={importance} onChange={(e) => onImportance(e.target.value as 'low' | 'medium' | 'high')}>
        <option value="high">Strong</option><option value="medium">Moderate</option><option value="low">Mild</option>
      </Select>
    </div>
  );
}

function AddRuleCard({ onSubmit, onCancel }: {
  onSubmit: (rule: { text: string; modalities: TraitModality[]; importance: 'low' | 'medium' | 'high' }) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  const [modality, setModality] = useState<TraitModality>('all');
  const [importance, setImportance] = useState<'low' | 'medium' | 'high'>('high');
  const handle = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    await onSubmit({ text: text.trim(), modalities: [modality], importance });
    setText('');
  };
  return (
    <Card>
      <form onSubmit={(e) => void handle(e)} className="flex flex-col gap-3">
        <label className="text-xs font-semibold text-ink">
          Rule
          <input required value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder="e.g. Lead with the answer; skip filler and hedging" className="mt-1 block w-full rounded-[10px] border border-line bg-soft px-3 py-2 text-xs text-ink outline-none focus:border-line-strong focus:bg-surface" />
        </label>
        <RuleScopeFields modality={modality} importance={importance} onModality={setModality} onImportance={setImportance} />
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onCancel}>Cancel</Button>
          <Button type="submit" size="sm" variant="primary">Add rule</Button>
        </div>
      </form>
    </Card>
  );
}

function RuleRow({ trait, expanded, editing, evidence, onStartEdit, onSaveEdit, onCancelEdit, onDelete, onToggleEvidence }: {
  trait: TasteTrait; expanded: boolean; editing: boolean; evidence?: AbPreference[];
  onStartEdit: () => void; onSaveEdit: (patch: { text: string; modalities: TraitModality[]; importance: 'low' | 'medium' | 'high' }) => void;
  onCancelEdit: () => void; onDelete: () => void; onToggleEvidence: () => void;
}) {
  const [draft, setDraft] = useState(trait.text);
  const [draftMod, setDraftMod] = useState<TraitModality>(trait.modalities[0] ?? 'all');
  const [draftImp, setDraftImp] = useState<'low' | 'medium' | 'high'>(trait.importance);
  const mods = trait.modalities.map(formatModality).join(', ');
  const strength = STRENGTH_LABEL[trait.importance];
  const hasEvidence = trait.evidenceVoteIds.length > 0;

  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-2">
        {hasEvidence ? (
          <button type="button" aria-expanded={expanded} aria-label={`Show evidence for ${trait.text}`} onClick={onToggleEvidence} className="focus-ring flex min-w-0 flex-1 cursor-pointer items-start justify-between gap-3 border-0 bg-transparent p-0 text-left">
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] leading-snug font-medium text-ink">{trait.text}</span>
              <span className="mt-0.5 block text-xs text-muted">{mods}</span>
            </span>
            <span className="flex-none text-xs text-muted">{strength}</span>
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[14px] leading-snug font-medium text-ink">{trait.text}</div>
              <div className="mt-0.5 text-xs text-muted">{mods}</div>
            </div>
            <span className="flex-none text-xs text-muted">{strength}</span>
          </div>
        )}
        <ActionMenu label={`Actions for ${trait.text}`}>
          <MenuItem onSelect={() => { setDraft(trait.text); setDraftMod(trait.modalities[0] ?? 'all'); setDraftImp(trait.importance); onStartEdit(); }}>Edit</MenuItem>
          <MenuDivider />
          <MenuItem tone="danger" onSelect={onDelete}>Remove</MenuItem>
        </ActionMenu>
      </div>
      {editing && (
        <div className="mt-2.5 flex flex-col gap-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} />
          <RuleScopeFields modality={draftMod} importance={draftImp} onModality={setDraftMod} onImportance={setDraftImp} />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={onCancelEdit}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={() => onSaveEdit({ text: draft, modalities: [draftMod], importance: draftImp })}>Save</Button>
          </div>
        </div>
      )}
      {expanded && hasEvidence && (
        <div className="mt-2.5 border-l-2 border-line pl-3 text-xs">
          {!evidence?.length ? <p className="m-0 text-muted">Loading votes…</p> : evidence.map((ev) => (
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

function ConstitutionOverview({ guidance, editing, onStartEdit, onSave, onCancel }: {
  guidance: string; editing: boolean; onStartEdit: () => void; onSave: (text: string) => void; onCancel: () => void;
}) {
  const [draft, setDraft] = useState(isAutoGuidance(guidance) ? '' : guidance);
  const display = isAutoGuidance(guidance) ? '' : guidance.trim();
  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold tracking-[0.02em] text-muted uppercase">Constitution</div>
          {!editing && (
            <p className="m-0 mt-1.5 text-[14px] leading-relaxed text-ink">
              {display || <span className="text-muted">No overview yet — set your general standard for tone, accuracy, and conciseness.</span>}
            </p>
          )}
        </div>
        {!editing && (
          <Button size="sm" variant="ghost" onClick={() => { setDraft(display); onStartEdit(); }}>Edit</Button>
        )}
      </div>
      {editing && (
        <div className="mt-2.5 flex flex-col gap-2">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            placeholder={STARTER_GUIDANCE}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={onCancel}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={() => onSave(draft.trim())}>Save</Button>
          </div>
        </div>
      )}
    </Card>
  );
}

function ConstitutionRulesList({ traits, missingSuiteOverride, busy, expandedTraitId, editingTraitId, evidenceMap, onLoadStarter, onStartEdit, onSaveEdit, onCancelEdit, onDelete, onToggleEvidence }: {
  traits: TasteTrait[]; missingSuiteOverride: boolean; busy: boolean;
  expandedTraitId: string | null; editingTraitId: string | null; evidenceMap: Record<string, AbPreference[]>;
  onLoadStarter: () => void; onStartEdit: (id: string) => void;
  onSaveEdit: (id: string, patch: { text: string; modalities: TraitModality[]; importance: 'low' | 'medium' | 'high' }) => void;
  onCancelEdit: () => void; onDelete: (id: string) => void; onToggleEvidence: (id: string) => void;
}) {
  const [modalityFilter, setModalityFilter] = useState<'all' | 'prose' | 'code' | 'ui'>('all');
  if (missingSuiteOverride) {
    return <EmptyState title="Using Global Constitution" detail="Add a rule to override the Global Constitution for this suite." />;
  }
  const visible = modalityFilter === 'all'
    ? traits
    : traits.filter((t) => t.modalities.includes('all') || t.modalities.includes(modalityFilter));
  return (
    <>
      {traits.length > 3 && (
        <Segmented
          label="Filter rules by modality"
          value={modalityFilter}
          options={[['all', 'All'], ['prose', 'Prose'], ['code', 'Code'], ['ui', 'UI']]}
          onChange={setModalityFilter}
        />
      )}
      {visible.length === 0 ? (
        <EmptyState
          title="No rules yet"
          detail="Add a rule above or start from the default Constitution."
          action={traits.length === 0 ? <Button size="sm" variant="primary" disabled={busy} onClick={onLoadStarter}>{busy ? 'Loading…' : 'Load starter Constitution'}</Button> : undefined}
        />
      ) : (
        <ListCard>
          {visible.map((t) => (
            <RuleRow
              key={t.id} trait={t} expanded={expandedTraitId === t.id} editing={editingTraitId === t.id} evidence={evidenceMap[t.id]}
              onStartEdit={() => onStartEdit(t.id)}
              onSaveEdit={(patch) => onSaveEdit(t.id, patch)}
              onCancelEdit={onCancelEdit}
              onDelete={() => onDelete(t.id)}
              onToggleEvidence={() => onToggleEvidence(t.id)}
            />
          ))}
        </ListCard>
      )}
    </>
  );
}

export function TasteProfileTab({ suites, models, onProfileChange, onError }: {
  suites: EvalSuite[]; models: DeploymentModelRow[]; runs?: EvalRun[]; onProfileChange?: (p: TasteProfile) => void; onError: (msg: string) => void;
}) {
  const [scopeValue, setScopeValue] = useState('global');
  const [profile, setProfile] = useState<TasteProfile | null>(null);
  const [missingSuiteOverride, setMissingSuiteOverride] = useState(false);
  const [agreement, setAgreement] = useState<ComparisonAgreement | null>(null);
  const [expandedTraitId, setExpandedTraitId] = useState<string | null>(null);
  const [editingTraitId, setEditingTraitId] = useState<string | null>(null);
  const [editingOverview, setEditingOverview] = useState(false);
  const [evidenceMap, setEvidenceMap] = useState<Record<string, AbPreference[]>>({});
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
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

  const onSynthesize = async () => {
    setBusy(true);
    try {
      const job = await refreshTasteProfile(currentScope);
      let status = job.status;
      for (let i = 0; i < 15 && (status === 'queued' || status === 'running'); i++) {
        await new Promise((r) => setTimeout(r, 150));
        status = (await getTasteRefreshJob(job.jobId)).status;
      }
      loadProfile();
    } catch (err) { onError(errMsg(err)); } finally { setBusy(false); }
  };

  const onLoadStarter = async () => {
    setBusy(true);
    try {
      await updateTasteGuidance({ scope: currentScope, guidance: STARTER_GUIDANCE });
      for (const r of STARTER_RULES) await createTasteTrait({ ...r, scope: currentScope });
      loadProfile();
    } catch (err) { onError(errMsg(err)); } finally { setBusy(false); }
  };

  const onAddTrait = async (rule: { text: string; modalities: TraitModality[]; importance: 'low' | 'medium' | 'high' }) => {
    try {
      await createTasteTrait({ ...rule, scope: currentScope });
      setAdding(false); loadProfile();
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
  const allTraits = [...(profile?.traits ?? [])].sort((a, b) => STRENGTH_RANK[b.importance] - STRENGTH_RANK[a.importance]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Profile scope" value={scopeValue} onChange={(e) => setScopeValue(e.target.value)} className="min-w-0 max-w-[220px] bg-surface">
          <option value="global">Global (all suites)</option>
          {suites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
        {profile && <span className="text-xs text-muted tabular-nums">v{profile.version}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="primary" onClick={() => setAdding((v) => !v)}>{adding ? 'Close' : '+ Add rule'}</Button>
          <ActionMenu label="Constitution actions">
            <MenuItem onSelect={() => setEditingOverview(true)}>Edit overview</MenuItem>
            <MenuItem onSelect={() => void onSynthesize()}>{busy ? 'Synthesizing…' : 'Synthesize from Arena votes'}</MenuItem>
            {allTraits.length === 0 && <MenuItem onSelect={() => void onLoadStarter()}>Load starter Constitution</MenuItem>}
          </ActionMenu>
        </div>
      </div>

      {!missingSuiteOverride && (
        <ConstitutionOverview
          guidance={profile?.guidance ?? ''}
          editing={editingOverview}
          onStartEdit={() => setEditingOverview(true)}
          onSave={(guidance) => mutate(updateTasteGuidance({ scope: currentScope, guidance }).then(() => setEditingOverview(false)))}
          onCancel={() => setEditingOverview(false)}
        />
      )}

      {adding && <AddRuleCard onSubmit={onAddTrait} onCancel={() => setAdding(false)} />}

      <ConstitutionRulesList
        traits={allTraits} missingSuiteOverride={missingSuiteOverride} busy={busy}
        expandedTraitId={expandedTraitId} editingTraitId={editingTraitId} evidenceMap={evidenceMap}
        onLoadStarter={() => void onLoadStarter()}
        onStartEdit={(id) => (setEditingTraitId(id), setExpandedTraitId(null))}
        onSaveEdit={(id, patch) => mutate(updateTasteTrait(id, patch).then(() => setEditingTraitId(null)))}
        onCancelEdit={() => setEditingTraitId(null)}
        onDelete={(id) => mutate(deleteTasteTrait(id))}
        onToggleEvidence={(id) => void onToggleEvidence(id)}
      />

      <JudgeAlignmentSection profile={profile} suiteId={suiteId} models={models} agreement={agreement} onRefreshAgreement={loadAgreement} onError={onError} />
    </div>
  );
}
