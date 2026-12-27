import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { plural } from '../../format.ts';
import {
  ActionMenu, Button, Card, EmptyState, FilterButton, IconButton, ListCard, MenuDivider, MenuItem, SearchBar, Segmented,
} from '../../ui/index.ts';
import type { Category, ItemFeedback, NewsItem, Report, Run } from './api.ts';
import {
  BookmarkIcon, categoryDotClass, ChevronLeftIcon, ChevronRightIcon, ExternalIcon, formatShortDate, formatShortTime,
  MarkAllReadIcon, SearchIcon,
} from './icons.tsx';

type StatusFilter = 'all' | 'unread' | 'saved';

const PHASE_STEPS: ReadonlyArray<readonly [string, string]> = [
  ['polling', 'Checking sources'],
  ['curating', 'Curating'],
  ['publishing', 'Publishing'],
];

const pressedCls = (on: boolean) => (on ? 'bg-soft text-accent-ink' : '');

function toggleSet(setter: Dispatch<SetStateAction<ReadonlySet<string>>>, id: string) {
  setter((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
}

function RunBanner({ run }: { run: Run }) {
  const stepIdx = run.phase === 'publishing' ? 2 : run.phase === 'curating' ? 1 : 0;
  const pct = run.status === 'completed' || run.status === 'partially_completed' ? 100 : (stepIdx + 1) * 30;
  const title = run.phase === 'curating'
    ? 'Curating — choosing what matters…'
    : run.phase === 'publishing' ? 'Publishing your report…' : 'Checking your sources…';
  return (
    <Card role="status" className="flex flex-col gap-2.5">
      <p className="m-0 text-sm font-semibold text-ink">{title}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {PHASE_STEPS.map(([key, label], idx) => (
          <span key={key} className={idx < stepIdx ? 'font-medium text-success' : idx === stepIdx ? 'font-medium text-ink' : 'text-muted'}>{label}</span>
        ))}
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-soft">
        <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
      </div>
    </Card>
  );
}

function FeedItemMenu({ item, isRead, expanded, onToggleExpand, onToggleRead, onToggleSave, onFeedback, onDismiss, onMuteSource }: {
  item: NewsItem; isRead: boolean; expanded: boolean;
  onToggleExpand: () => void; onToggleRead: () => void; onToggleSave: () => void;
  onFeedback: (next: ItemFeedback) => void; onDismiss: () => void; onMuteSource: () => void;
}) {
  const upActive = item.feedback === 'thumbs_up';
  const downActive = item.feedback === 'thumbs_down';
  return (
    <ActionMenu label={`Actions for ${item.title}`} className="-mr-1.5 -mt-1">
      <MenuItem onSelect={onToggleRead}>{isRead ? 'Mark as unread' : 'Mark as read'}</MenuItem>
      <MenuItem onSelect={onToggleSave}>{item.saved ? 'Remove bookmark' : 'Save item'}</MenuItem>
      <MenuItem onSelect={onToggleExpand}>{expanded ? 'Hide details' : 'Details & sources'}</MenuItem>
      <MenuDivider />
      <MenuItem onSelect={() => onFeedback(upActive ? 'none' : 'thumbs_up')}>{upActive ? 'Clear thumbs up' : 'More like this'}</MenuItem>
      <MenuItem onSelect={() => onFeedback(downActive ? 'none' : 'thumbs_down')}>{downActive ? 'Clear thumbs down' : 'Less like this'}</MenuItem>
      <MenuDivider />
      <MenuItem onSelect={onMuteSource}>Mute source</MenuItem>
      <MenuItem tone="danger" onSelect={onDismiss}>Dismiss</MenuItem>
    </ActionMenu>
  );
}

function sourceLabelOf(item: NewsItem): string {
  const base = item.mergedFrom[0]?.sourceName || item.sourceName || item.sourceKind;
  return item.mergedFrom.length > 1 ? `${base} +${item.mergedFrom.length - 1}` : base;
}

function FeedItemRow({ item, categoryName, expanded, onToggleExpand, onToggleRead, onToggleSave, onFeedback, onDismiss, onMuteSource }: {
  item: NewsItem; categoryName: string; expanded: boolean;
  onToggleExpand: () => void; onToggleRead: () => void; onToggleSave: () => void;
  onFeedback: (next: ItemFeedback) => void; onDismiss: () => void; onMuteSource: () => void;
}) {
  const isRead = item.state === 'read';
  const sourceText = sourceLabelOf(item);
  const markRead = () => { if (!isRead) onToggleRead(); };
  const sources = item.mergedFrom.length
    ? item.mergedFrom
    : [{ sourceId: item.sourceId, sourceItemId: null, url: item.url, sourceName: item.sourceName, sourceKind: item.sourceKind }];

  return (
    <li className="px-4 py-3.5 transition-colors hover:bg-soft/45">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {!isRead && <span className="h-2 w-2 flex-none rounded-full bg-accent" title="Unread" aria-label="Unread" />}
            <h3 className={`m-0 min-w-0 flex-1 truncate font-sans text-[15px] leading-snug font-semibold tracking-[-0.01em] ${isRead ? 'text-ink-2' : 'text-ink'}`}>
              <a href={item.url} target="_blank" rel="noreferrer" onClick={markRead} className="text-inherit no-underline hover:text-link hover:underline">
                {item.title}
              </a>
            </h3>
            <time className="flex-none text-xs tabular-nums text-muted">{formatShortTime(item.publishedAt ?? item.discoveredAt)}</time>
          </div>

          {item.whyItMatters && (
            <p className={`mt-1 mb-0 max-w-[68ch] text-[13.5px] leading-relaxed text-ink-2 ${expanded ? '' : 'line-clamp-2'}`}>
              {item.whyItMatters}
            </p>
          )}

          <div className="mt-1.5 flex items-center gap-2 text-xs text-muted">
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              title={`${sourceText} (${categoryName})`}
              onClick={markRead}
              className="focus-ring inline-flex min-w-0 items-center gap-1 truncate rounded-md text-muted no-underline hover:text-link hover:underline"
            >
              <span className="truncate">{sourceText}</span>
              <ExternalIcon size={11} />
            </a>
            {item.saved && <span title="Saved" aria-label="Saved" className="text-accent-ink"><BookmarkIcon size={13} /></span>}
          </div>
        </div>

        <FeedItemMenu
          item={item}
          isRead={isRead}
          expanded={expanded}
          onToggleExpand={onToggleExpand}
          onToggleRead={onToggleRead}
          onToggleSave={onToggleSave}
          onFeedback={onFeedback}
          onDismiss={onDismiss}
          onMuteSource={onMuteSource}
        />
      </div>

      {expanded && (
        <div className="mt-3 border-t border-dashed border-line pt-3 text-[13px] text-ink-2">
          {item.summary && <p className="mt-0 mb-2.5 leading-relaxed">{item.summary}</p>}
          <div className="flex flex-col gap-1">
            {sources.map((ref, idx) => (
              <a key={`${ref.sourceId}-${idx}`} href={ref.url} target="_blank" rel="noreferrer" className="truncate text-xs font-medium text-link hover:underline">
                {ref.sourceName || ref.sourceKind}
              </a>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}

function ReportSwitcher({ reports, reportIdx, currentReport, onSelectReport }: {
  reports: Report[]; reportIdx: number; currentReport?: Report; onSelectReport: (id: string) => void;
}) {
  if (!reports.length || !currentReport) return null;
  const tip = `v${currentReport.version}: ${plural(currentReport.keptCount, 'item')} kept`;
  return (
    <div title={tip} className="inline-flex items-center gap-0.5 rounded-[10px] border border-line bg-surface p-0.5" aria-label="Choose report">
      <IconButton size="sm" label="Previous report" disabled={reportIdx < 0 || reportIdx >= reports.length - 1} onClick={() => onSelectReport(reports[reportIdx + 1]!.id)}>
        <ChevronLeftIcon size={16} />
      </IconButton>
      <span className="min-w-[100px] px-1.5 text-center text-[13px] font-semibold tabular-nums text-ink">{formatShortDate(currentReport.generatedAt)}</span>
      <IconButton size="sm" label="Next report" disabled={reportIdx <= 0} onClick={() => onSelectReport(reports[reportIdx - 1]!.id)}>
        <ChevronRightIcon size={16} />
      </IconButton>
    </div>
  );
}

export function FeedTab({
  reports, selectedReportId, onSelectReport, items, categories, activeRun,
  onRunNow, onUpdateItem, onMarkAllRead, onMuteSource,
}: {
  reports: Report[]; selectedReportId: string | null; onSelectReport: (id: string) => void;
  items: NewsItem[]; categories: Category[]; activeRun: Run | null;
  onRunNow: () => void;
  onUpdateItem: (item: NewsItem, patch: { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback }) => void;
  onMarkAllRead: (unreadItems: NewsItem[]) => void;
  onMuteSource: (item: NewsItem) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const [hiddenCats, setHiddenCats] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  const reportIdx = reports.findIndex((r) => r.id === selectedReportId);
  const currentReport = reportIdx >= 0 ? reports[reportIdx] : reports[0];
  const catNames = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const activeItems = useMemo(() => items.filter((i) => i.state !== 'dismissed'), [items]);
  const unreadItems = useMemo(() => activeItems.filter((i) => i.state === 'unread'), [activeItems]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return activeItems.filter((i) => {
      if (statusFilter === 'unread' && i.state !== 'unread') return false;
      if (statusFilter === 'saved' && !i.saved) return false;
      if (i.categoryId && hiddenCats.has(i.categoryId)) return false;
      return !q || `${i.title} ${i.whyItMatters ?? ''} ${i.sourceName ?? ''} ${i.categoryId ?? ''}`.toLowerCase().includes(q);
    });
  }, [activeItems, statusFilter, hiddenCats, query]);

  return (
    <div className="flex flex-col gap-3 pt-2">
      {activeRun && <RunBanner run={activeRun} />}

      {!currentReport && !activeRun ? (
        <EmptyState
          title="No reports yet"
          detail="Add a source and refresh to build your first curated News Report."
          action={<Button size="sm" variant="primary" onClick={onRunNow}>Run now</Button>}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ReportSwitcher reports={reports} reportIdx={reportIdx} currentReport={currentReport} onSelectReport={onSelectReport} />

            <div className="flex flex-wrap items-center gap-1">
              <Segmented label="Show items by status" value={statusFilter} onChange={setStatusFilter} options={[['all', 'All'], ['unread', 'Unread'], ['saved', 'Saved']]} />
              <IconButton size="sm" label="Search items" aria-pressed={searchOpen || Boolean(query)} className={pressedCls(searchOpen || Boolean(query))} onClick={() => setSearchOpen((v) => { if (v) setQuery(''); return !v; })}>
                <SearchIcon size={16} />
              </IconButton>
              {unreadItems.length > 0 && (
                <IconButton size="sm" label="Mark all as read" onClick={() => onMarkAllRead(unreadItems)}>
                  <MarkAllReadIcon size={16} />
                </IconButton>
              )}
              {categories.length > 0 && (
                <FilterButton label="Filter by category" open={filterDrawerOpen} activeCount={hiddenCats.size} onToggle={() => setFilterDrawerOpen((v) => !v)} />
              )}
            </div>

            {searchOpen && (
              <div className="w-full">
                <SearchBar label="Search items" value={query} onChange={setQuery} onClear={() => setQuery('')} placeholder="Search titles, sources, categories…" />
              </div>
            )}
          </div>

          {filterDrawerOpen && categories.length > 0 && (
            <Card className="flex flex-col gap-2">
              <h3 className="m-0 font-sans text-xs font-semibold tracking-wider text-muted uppercase">Categories</h3>
              <div className="flex flex-col gap-1">
                {categories.map((cat) => (
                  <label key={cat.id} className="flex cursor-pointer items-center gap-2.5 py-1 text-sm text-ink">
                    <input type="checkbox" checked={!hiddenCats.has(cat.id)} onChange={() => toggleSet(setHiddenCats, cat.id)} className="h-4 w-4 accent-accent" />
                    <span className={`h-2 w-2 rounded-full ${categoryDotClass(cat.id)}`} aria-hidden="true" />
                    <span>{cat.name}</span>
                  </label>
                ))}
              </div>
              {hiddenCats.size > 0 && <div className="pt-1"><Button size="sm" variant="secondary" onClick={() => setHiddenCats(new Set())}>Clear filters</Button></div>}
            </Card>
          )}

          {visibleItems.length === 0 ? (
            <EmptyState
              title="All clear"
              detail={activeItems.length > 0 ? 'Try “All”, clear search, or turn a category back on.' : 'Curated items will appear here after your next run.'}
            />
          ) : (
            <ListCard>
              {visibleItems.map((item) => (
                <FeedItemRow
                  key={item.id}
                  item={item}
                  categoryName={item.categoryId ? (catNames.get(item.categoryId) ?? item.categoryId) : 'General'}
                  expanded={expandedIds.has(item.id)}
                  onToggleExpand={() => toggleSet(setExpandedIds, item.id)}
                  onToggleRead={() => onUpdateItem(item, { state: item.state === 'read' ? 'unread' : 'read' })}
                  onToggleSave={() => onUpdateItem(item, { saved: !item.saved })}
                  onFeedback={(next) => onUpdateItem(item, { feedback: next })}
                  onDismiss={() => onUpdateItem(item, { state: 'dismissed' })}
                  onMuteSource={() => onMuteSource(item)}
                />
              ))}
            </ListCard>
          )}
        </>
      )}
    </div>
  );
}
