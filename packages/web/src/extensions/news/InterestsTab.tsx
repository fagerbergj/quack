import { useState } from 'react';
import { ActionMenu, Button, EmptyState, Field, IconButton, ListCard, MenuItem, Section } from '../../ui/index.ts';
import type { Category, InterestProfile, Mute, NewsItem, Source } from './api.ts';
import { categoryDotClass, ChevronIcon, CloseIcon } from './icons.tsx';

const toSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';

function CategoryRow({ category, expanded, onToggleExpand, onToggleEnabled, onRemove }: {
  category: Category; expanded: boolean; onToggleExpand: () => void; onToggleEnabled: () => void; onRemove: () => void;
}) {
  const hasGuidance = Boolean(category.guidance?.trim());
  return (
    <li>
      <div className="flex min-h-12 items-center gap-3 py-2 pr-2 pl-4">
        <span className={`h-2 w-2 flex-none rounded-full ${categoryDotClass(category.id)}`} aria-hidden="true" />
        {hasGuidance ? (
          <button type="button" aria-expanded={expanded} onClick={onToggleExpand} className="focus-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left">
            <span className="truncate text-[14.5px] font-semibold text-ink">{category.name}</span>
            <ChevronIcon open={expanded} />
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-ink">{category.name}</span>
        )}
        <label className="relative inline-flex h-6 w-10 flex-none cursor-pointer items-center">
          <input type="checkbox" checked={category.enabled} onChange={onToggleEnabled} aria-label={`Enable ${category.name}`} className="peer sr-only" />
          <span className="h-6 w-10 rounded-full bg-line-strong transition peer-checked:bg-accent" />
          <span className="pointer-events-none absolute left-0.5 h-5 w-5 rounded-full bg-surface shadow-thumb transition peer-checked:translate-x-4" />
        </label>
        <ActionMenu label={`Actions for ${category.name}`}>
          <MenuItem tone="danger" onSelect={onRemove}>Remove category</MenuItem>
        </ActionMenu>
      </div>
      {expanded && hasGuidance && (
        <p className="m-0 border-t border-line bg-soft/35 px-4 py-2.5 text-xs leading-relaxed text-ink-2">{category.guidance}</p>
      )}
    </li>
  );
}

function AddFieldRow({ value, onChange, onAdd, placeholder, label }: {
  value: string; onChange: (v: string) => void; onAdd: () => void; placeholder: string; label: string;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Field value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') onAdd(); }} placeholder={placeholder} aria-label={label} className="min-w-[200px] flex-1" />
      <Button size="sm" variant="secondary" onClick={onAdd}>Add</Button>
    </div>
  );
}

function FeedbackRow({ dot, title, subtitle, removeLabel, onRemove }: {
  dot: string; title: string; subtitle?: string | null; removeLabel: string; onRemove: () => void;
}) {
  return (
    <li className="flex items-center gap-3 py-2.5 pr-2 pl-4">
      <span className={`h-2 w-2 flex-none rounded-full ${dot}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-ink">{title}</div>
        {subtitle && <div className="mt-0.5 truncate text-xs text-muted">{subtitle}</div>}
      </div>
      <IconButton size="sm" label={removeLabel} onClick={onRemove}><CloseIcon size={15} /></IconButton>
    </li>
  );
}

export function InterestsTab({ profile, mutes, sources, feedbackItems, onSaveProfile, onDeleteMute, onClearFeedback }: {
  profile: InterestProfile; mutes: Mute[]; sources: Source[]; feedbackItems: NewsItem[];
  onSaveProfile: (next: Pick<InterestProfile, 'interests' | 'exclusions' | 'categories'>, toastMsg: string) => void;
  onDeleteMute: (mute: Mute) => void;
  onClearFeedback: (item: NewsItem) => void;
}) {
  const [catName, setCatName] = useState('');
  const [catGuidance, setCatGuidance] = useState('');
  const [expandedCat, setExpandedCat] = useState<string | null>(null);
  const [directive, setDirective] = useState('');
  const [exclusion, setExclusion] = useState('');
  const sourceNames = new Map(sources.map((s) => [s.id, s.name]));

  function addCategory() {
    const clean = catName.trim();
    if (!clean) return;
    const base = toSlug(clean);
    let slug = base;
    for (let n = 2; profile.categories.some((c) => c.id === slug); n++) slug = `${base}-${n}`;
    setCatName('');
    setCatGuidance('');
    onSaveProfile({ ...profile, categories: [...profile.categories, { id: slug, name: clean, guidance: catGuidance.trim() || null, enabled: true }] }, `Added category “${clean}”.`);
  }

  const toggleCategory = (id: string) => {
    const categories = profile.categories.map((c) => (c.id === id ? { ...c, enabled: !c.enabled } : c));
    const target = categories.find((c) => c.id === id);
    onSaveProfile({ ...profile, categories }, `Category “${target?.name ?? id}” ${target?.enabled ? 'on' : 'off'}.`);
  };

  const removeCategory = (id: string) => {
    const target = profile.categories.find((c) => c.id === id);
    onSaveProfile({ ...profile, categories: profile.categories.filter((c) => c.id !== id) }, `Removed category “${target?.name ?? id}”.`);
  };

  const addTo = (field: 'interests' | 'exclusions', raw: string, clear: () => void, msg: string) => {
    const v = raw.trim();
    if (!v) return;
    clear();
    onSaveProfile({ ...profile, [field]: [...profile[field], v] }, msg);
  };

  const removeFrom = (field: 'interests' | 'exclusions', idx: number, msg: string) =>
    onSaveProfile({ ...profile, [field]: profile[field].filter((_, i) => i !== idx) }, msg);

  return (
    <div className="flex flex-col gap-5 pt-4">
      <Section title="Categories" className="flex flex-col gap-2.5">
        {profile.categories.length > 0 && (
          <ListCard>
            {profile.categories.map((c) => (
              <CategoryRow
                key={c.id}
                category={c}
                expanded={expandedCat === c.id}
                onToggleExpand={() => setExpandedCat((cur) => (cur === c.id ? null : c.id))}
                onToggleEnabled={() => toggleCategory(c.id)}
                onRemove={() => removeCategory(c.id)}
              />
            ))}
          </ListCard>
        )}
        <div className="flex flex-wrap gap-2">
          <Field value={catName} onChange={(e) => setCatName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }} placeholder="New category" aria-label="New category name" className="min-w-[160px] flex-1" />
          <Field value={catGuidance} onChange={(e) => setCatGuidance(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }} placeholder="Optional notes…" aria-label="Optional category notes" className="min-w-[200px] flex-1" />
          <Button size="sm" variant="secondary" onClick={addCategory}>Add category</Button>
        </div>
      </Section>

      <Section title="What to look for" className="flex flex-col gap-2.5">
        {profile.interests.length > 0 && (
          <ListCard>
            {profile.interests.map((dir, i) => (
              <li key={`${dir}-${i}`} className="flex items-center gap-2.5 py-2.5 pr-2 pl-4">
                <p className="m-0 min-w-0 flex-1 text-sm text-ink-2">{dir}</p>
                <IconButton size="sm" label="Remove direction" className="flex-none hover:text-danger" onClick={() => removeFrom('interests', i, 'Direction removed.')}>
                  <CloseIcon size={15} />
                </IconButton>
              </li>
            ))}
          </ListCard>
        )}
        <AddFieldRow value={directive} onChange={setDirective} onAdd={() => addTo('interests', directive, () => setDirective(''), 'Direction added.')} placeholder="Add a topic or rule…" label="New direction" />
      </Section>

      <Section title="Skip these" className="flex flex-col gap-2.5">
        {profile.exclusions.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {profile.exclusions.map((ex, i) => (
              <span key={`${ex}-${i}`} className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface py-1 pr-1.5 pl-3 text-xs text-ink">
                {ex}
                <button type="button" aria-label={`Remove exclusion ${ex}`} onClick={() => removeFrom('exclusions', i, 'Removed from skip list.')} className="focus-ring grid h-5 w-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-soft hover:text-ink">
                  <CloseIcon size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <AddFieldRow value={exclusion} onChange={setExclusion} onAdd={() => addTo('exclusions', exclusion, () => setExclusion(''), 'Added to skip list.')} placeholder="Add something to skip…" label="New exclusion" />
      </Section>

      <Section title="Feedback & mutes" className="flex flex-col gap-2.5">
        {mutes.length === 0 && feedbackItems.length === 0 ? (
          <EmptyState title="No feedback or mutes yet" />
        ) : (
          <ListCard>
            {mutes.map((m) => {
              const label = m.scope === 'source'
                ? `Muted source: ${sourceNames.get(m.sourceId ?? '') ?? m.sourceId ?? 'Unknown'}`
                : `Muted ${m.scope}: ${m.value ?? ''}`;
              return <FeedbackRow key={m.id} dot="bg-warning" title={label} subtitle={m.reason} removeLabel={`Remove mute ${label}`} onRemove={() => onDeleteMute(m)} />;
            })}
            {feedbackItems.map((it) => (
              <FeedbackRow
                key={it.id}
                dot={it.feedback === 'thumbs_up' ? 'bg-success' : 'bg-danger'}
                title={it.title}
                subtitle={it.feedback === 'thumbs_up' ? 'Marked relevant' : 'Marked not relevant'}
                removeLabel={`Clear feedback on ${it.title}`}
                onRemove={() => onClearFeedback(it)}
              />
            ))}
          </ListCard>
        )}
      </Section>
    </div>
  );
}
