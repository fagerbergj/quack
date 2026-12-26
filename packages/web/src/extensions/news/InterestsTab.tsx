import { useState } from 'react';
import { ActionMenu, Button, EmptyState, Field, IconButton, ListCard, MenuItem, Section } from '../../ui/index.ts';
import type { Category, InterestProfile, Mute, NewsItem, Source } from './api.ts';
import { categoryDotClass, ChevronIcon, CloseIcon } from './icons.tsx';

function toSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
}

function CategoryRow({ category, expanded, onToggleExpand, onToggleEnabled, onRemove }: {
  category: Category;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleEnabled: () => void;
  onRemove: () => void;
}) {
  const hasGuidance = Boolean(category.guidance?.trim());
  return (
    <li>
      <div className="flex min-h-12 items-center gap-3 py-2 pr-2 pl-4">
        <span className={`h-2 w-2 flex-none rounded-full ${categoryDotClass(category.id)}`} aria-hidden="true" />
        {hasGuidance ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="focus-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
          >
            <span className="truncate text-[14.5px] font-semibold text-ink">{category.name}</span>
            <ChevronIcon open={expanded} />
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-ink">{category.name}</span>
        )}
        <label className="relative inline-flex h-6 w-10 flex-none cursor-pointer items-center">
          <input
            type="checkbox"
            checked={category.enabled}
            onChange={onToggleEnabled}
            aria-label={`Enable ${category.name}`}
            className="peer sr-only"
          />
          <span className="h-6 w-10 rounded-full bg-line-strong transition peer-checked:bg-accent" />
          <span className="pointer-events-none absolute left-0.5 h-5 w-5 rounded-full bg-surface shadow-thumb transition peer-checked:translate-x-4" />
        </label>
        <ActionMenu label={`Actions for ${category.name}`}>
          <MenuItem tone="danger" onSelect={onRemove}>Remove category</MenuItem>
        </ActionMenu>
      </div>
      {expanded && hasGuidance && (
        <p className="m-0 border-t border-line bg-soft/35 px-4 py-2.5 text-xs leading-relaxed text-ink-2">
          {category.guidance}
        </p>
      )}
    </li>
  );
}

export function InterestsTab({
  profile,
  mutes,
  sources,
  feedbackItems,
  onSaveProfile,
  onDeleteMute,
  onClearFeedback,
}: {
  profile: InterestProfile;
  mutes: Mute[];
  sources: Source[];
  feedbackItems: NewsItem[];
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
    let n = 2;
    while (profile.categories.some((c) => c.id === slug)) slug = `${base}-${n++}`;
    const nextCat: Category = { id: slug, name: clean, guidance: catGuidance.trim() || null, enabled: true };
    setCatName('');
    setCatGuidance('');
    onSaveProfile({ ...profile, categories: [...profile.categories, nextCat] }, `Added category “${clean}”.`);
  }

  function toggleCategory(id: string) {
    const categories = profile.categories.map((c) => (c.id === id ? { ...c, enabled: !c.enabled } : c));
    const target = categories.find((c) => c.id === id);
    onSaveProfile({ ...profile, categories }, `Category “${target?.name ?? id}” ${target?.enabled ? 'on' : 'off'}.`);
  }

  function removeCategory(id: string) {
    const target = profile.categories.find((c) => c.id === id);
    onSaveProfile({ ...profile, categories: profile.categories.filter((c) => c.id !== id) }, `Removed category “${target?.name ?? id}”.`);
  }

  function addDirective() {
    const v = directive.trim();
    if (!v) return;
    setDirective('');
    onSaveProfile({ ...profile, interests: [...profile.interests, v] }, 'Direction added.');
  }

  function removeDirective(idx: number) {
    onSaveProfile({ ...profile, interests: profile.interests.filter((_, i) => i !== idx) }, 'Direction removed.');
  }

  function addExclusion() {
    const v = exclusion.trim();
    if (!v) return;
    setExclusion('');
    onSaveProfile({ ...profile, exclusions: [...profile.exclusions, v] }, 'Added to skip list.');
  }

  function removeExclusion(idx: number) {
    onSaveProfile({ ...profile, exclusions: profile.exclusions.filter((_, i) => i !== idx) }, 'Removed from skip list.');
  }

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
          <Field
            value={catName}
            onChange={(e) => setCatName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }}
            placeholder="New category"
            aria-label="New category name"
            className="min-w-[160px] flex-1"
          />
          <Field
            value={catGuidance}
            onChange={(e) => setCatGuidance(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }}
            placeholder="Optional notes…"
            aria-label="Optional category notes"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addCategory}>Add category</Button>
        </div>
      </Section>

      <Section title="What to look for" className="flex flex-col gap-2.5">
        {profile.interests.length > 0 && (
          <ListCard>
            {profile.interests.map((dir, i) => (
              <li key={`${dir}-${i}`} className="flex items-center gap-2.5 py-2.5 pr-2 pl-4">
                <p className="m-0 min-w-0 flex-1 text-sm text-ink-2">{dir}</p>
                <IconButton size="sm" label="Remove direction" className="flex-none hover:text-danger" onClick={() => removeDirective(i)}>
                  <CloseIcon size={15} />
                </IconButton>
              </li>
            ))}
          </ListCard>
        )}
        <div className="flex flex-wrap gap-2">
          <Field
            value={directive}
            onChange={(e) => setDirective(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addDirective(); }}
            placeholder="Add a topic or rule…"
            aria-label="New direction"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addDirective}>Add</Button>
        </div>
      </Section>

      <Section title="Skip these" className="flex flex-col gap-2.5">
        {profile.exclusions.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {profile.exclusions.map((ex, i) => (
              <span key={`${ex}-${i}`} className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface py-1 pr-1.5 pl-3 text-xs text-ink">
                {ex}
                <button
                  type="button"
                  aria-label={`Remove exclusion ${ex}`}
                  onClick={() => removeExclusion(i)}
                  className="focus-ring grid h-5 w-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-soft hover:text-ink"
                >
                  <CloseIcon size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Field
            value={exclusion}
            onChange={(e) => setExclusion(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addExclusion(); }}
            placeholder="Add something to skip…"
            aria-label="New exclusion"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addExclusion}>Add</Button>
        </div>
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
              return (
                <li key={m.id} className="flex items-center gap-3 py-2.5 pr-2 pl-4">
                  <span className="h-2 w-2 flex-none rounded-full bg-warning" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink">{label}</div>
                    {m.reason && <div className="mt-0.5 truncate text-xs text-muted">{m.reason}</div>}
                  </div>
                  <IconButton size="sm" label={`Remove mute ${label}`} onClick={() => onDeleteMute(m)}>
                    <CloseIcon size={15} />
                  </IconButton>
                </li>
              );
            })}
            {feedbackItems.map((it) => (
              <li key={it.id} className="flex items-center gap-3 py-2.5 pr-2 pl-4">
                <span className={`h-2 w-2 flex-none rounded-full ${it.feedback === 'thumbs_up' ? 'bg-success' : 'bg-danger'}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-ink">{it.title}</div>
                  <div className="mt-0.5 text-xs text-muted">
                    {it.feedback === 'thumbs_up' ? 'Marked relevant' : 'Marked not relevant'}
                  </div>
                </div>
                <IconButton size="sm" label={`Clear feedback on ${it.title}`} onClick={() => onClearFeedback(it)}>
                  <CloseIcon size={15} />
                </IconButton>
              </li>
            ))}
          </ListCard>
        )}
      </Section>
    </div>
  );
}
