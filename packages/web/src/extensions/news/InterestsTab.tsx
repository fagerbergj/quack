import { useState } from 'react';
import { Button, Card, EmptyState, Field, IconButton, ListCard } from '../../ui/index.ts';
import type { Category, InterestProfile, Mute, NewsItem, Source } from './api.ts';
import { CloseIcon } from './icons.tsx';

function toSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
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
    onSaveProfile({ ...profile, interests: [...profile.interests, v] }, 'Direction added — applies to the next run.');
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
    <div className="flex flex-col gap-6 pt-4">
      <div>
        <h2 className="m-0 font-sans text-[17px] font-semibold text-ink">Interests</h2>
        <p className="mt-0.5 mb-0 text-xs text-muted">Plain-English guidance for the curator. Changes apply to the next run.</p>
      </div>

      <section className="flex flex-col gap-2.5">
        <div>
          <h3 className="m-0 font-sans text-[15px] font-semibold text-ink">Categories</h3>
          <p className="mt-0.5 mb-0 text-xs text-muted">Turn a category off to pause it in future runs, or add your own.</p>
        </div>
        {profile.categories.length > 0 && (
          <ListCard>
            {profile.categories.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink">{c.name}</div>
                  {c.guidance && <div className="mt-0.5 text-xs text-muted">Curator guidance: {c.guidance}</div>}
                </div>
                <IconButton size="sm" label={`Remove category ${c.name}`} className="hover:text-danger" onClick={() => removeCategory(c.id)}>
                  <CloseIcon size={15} />
                </IconButton>
                <label className="relative inline-flex h-6 w-10 flex-none cursor-pointer items-center">
                  <input
                    type="checkbox"
                    checked={c.enabled}
                    onChange={() => toggleCategory(c.id)}
                    aria-label={`Enable ${c.name}`}
                    className="peer sr-only"
                  />
                  <span className="h-6 w-10 rounded-full bg-line-strong transition peer-checked:bg-accent" />
                  <span className="pointer-events-none absolute left-0.5 h-5 w-5 rounded-full bg-surface shadow-thumb transition peer-checked:translate-x-4" />
                </label>
              </li>
            ))}
          </ListCard>
        )}
        <div className="flex flex-wrap gap-2">
          <Field
            value={catName}
            onChange={(e) => setCatName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }}
            placeholder="New category, e.g. Reading"
            aria-label="New category name"
            className="min-w-[160px] flex-1"
          />
          <Field
            value={catGuidance}
            onChange={(e) => setCatGuidance(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addCategory(); }}
            placeholder="Optional curator guidance…"
            aria-label="Optional curator guidance"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addCategory}>Add category</Button>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <div>
          <h3 className="m-0 font-sans text-[15px] font-semibold text-ink">What to look for</h3>
          <p className="mt-0.5 mb-0 text-xs text-muted">Tell the curator what matters, in your own words.</p>
        </div>
        <div className="flex flex-col gap-2">
          {profile.interests.map((dir, i) => (
            <Card key={`${dir}-${i}`} padding="sm" className="flex items-start gap-2.5">
              <p className="m-0 flex-1 text-sm text-ink-2">{dir}</p>
              <IconButton size="sm" label="Remove direction" className="hover:text-danger" onClick={() => removeDirective(i)}>
                <CloseIcon size={15} />
              </IconButton>
            </Card>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Field
            value={directive}
            onChange={(e) => setDirective(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') addDirective(); }}
            placeholder="Add a direction, e.g. Prefer releases with a changelog…"
            aria-label="New direction"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addDirective}>Add</Button>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <div>
          <h3 className="m-0 font-sans text-[15px] font-semibold text-ink">Skip these</h3>
          <p className="mt-0.5 mb-0 text-xs text-muted">Topics and kinds of posts to leave out of reports.</p>
        </div>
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
            placeholder="Add something to skip, e.g. Sponsored posts…"
            aria-label="New exclusion"
            className="min-w-[200px] flex-1"
          />
          <Button size="sm" variant="secondary" onClick={addExclusion}>Add</Button>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <div>
          <h3 className="m-0 font-sans text-[15px] font-semibold text-ink">What we’ve learned from your feedback</h3>
          <p className="mt-0.5 mb-0 text-xs text-muted">Active mutes and recent thumbs-up/down signals shaping future runs.</p>
        </div>
        {mutes.length === 0 && feedbackItems.length === 0 ? (
          <EmptyState title="No learned rules yet" detail="Mute a source or rate items in the Feed tab to guide future runs." />
        ) : (
          <ListCard>
            {mutes.map((m) => {
              const label = m.scope === 'source'
                ? `Muted source: ${sourceNames.get(m.sourceId ?? '') ?? m.sourceId ?? 'Unknown'}`
                : `Muted ${m.scope}: ${m.value ?? ''}`;
              return (
                <li key={m.id} className="flex items-start gap-3 px-4 py-3">
                  <span className="mt-1.5 h-2 w-2 flex-none rounded-full bg-warning" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-ink">{label}</div>
                    {m.reason && <div className="mt-0.5 text-xs text-muted">{m.reason}</div>}
                  </div>
                  <IconButton size="sm" label={`Remove mute ${label}`} onClick={() => onDeleteMute(m)}>
                    <CloseIcon size={15} />
                  </IconButton>
                </li>
              );
            })}
            {feedbackItems.map((it) => (
              <li key={it.id} className="flex items-start gap-3 px-4 py-3">
                <span className={`mt-1.5 h-2 w-2 flex-none rounded-full ${it.feedback === 'thumbs_up' ? 'bg-success' : 'bg-danger'}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-ink">{it.title}</div>
                  <div className="mt-0.5 text-xs text-muted">
                    Marked {it.feedback === 'thumbs_up' ? 'relevant' : 'not relevant'}
                  </div>
                </div>
                <IconButton size="sm" label={`Clear feedback on ${it.title}`} onClick={() => onClearFeedback(it)}>
                  <CloseIcon size={15} />
                </IconButton>
              </li>
            ))}
          </ListCard>
        )}
      </section>
    </div>
  );
}
