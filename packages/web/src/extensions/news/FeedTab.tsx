import { useMemo, useState } from 'react';
import { Button, Card, EmptyState, FilterButton, IconButton, ListCard, SearchBar, Segmented } from '../../ui/index.ts';
import type { Category, ItemFeedback, NewsItem, Report, Run } from './api.ts';
import {
  BookmarkIcon,
  categoryDotClass,
  CheckIcon,
  ChevronIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalIcon,
  formatShortDate,
  formatShortTime,
  MarkAllReadIcon,
  MergeIcon,
  MoreDotsIcon,
  RefreshIcon,
  SearchIcon,
  ThumbDownIcon,
  ThumbUpIcon,
} from './icons.tsx';

type StatusFilter = 'all' | 'unread' | 'saved';

const PHASE_STEPS: ReadonlyArray<readonly [string, string]> = [
  ['polling', 'Checking sources'],
  ['curating', 'Curating'],
  ['publishing', 'Publishing'],
];

function RunBanner({ run }: { run: Run }) {
  const stepIdx = run.phase === 'publishing' ? 2 : run.phase === 'curating' ? 1 : 0;
  const pct = run.status === 'completed' || run.status === 'partially_completed' ? 100 : (stepIdx + 1) * 30;
  const title = run.phase === 'curating'
    ? 'Curating — choosing what matters…'
    : run.phase === 'publishing'
      ? 'Publishing your report…'
      : 'Checking your sources…';
  return (
    <Card role="status" className="mb-4 flex flex-col gap-2.5">
      <p className="m-0 text-sm font-semibold text-ink">{title}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {PHASE_STEPS.map(([key, label], idx) => (
          <span key={key} className={idx < stepIdx ? 'font-medium text-success' : idx === stepIdx ? 'font-medium text-ink' : 'text-muted'}>
            {label}
          </span>
        ))}
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-soft">
        <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
      </div>
    </Card>
  );
}

const pressedCls = (on: boolean) => (on ? 'bg-soft text-accent-ink' : '');

function FeedItemRow({
  item,
  categoryName,
  expanded,
  onToggleExpand,
  onToggleRead,
  onToggleSave,
  onFeedback,
  onDismiss,
  onMuteSource,
}: {
  item: NewsItem;
  categoryName: string;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleRead: () => void;
  onToggleSave: () => void;
  onFeedback: (next: ItemFeedback) => void;
  onDismiss: () => void;
  onMuteSource: () => void;
}) {
  const isRead = item.state === 'read';
  const mergedCount = item.mergedFrom.length;
  const sourceText = mergedCount > 1
    ? item.mergedFrom.map((m) => m.sourceName || m.sourceKind).join(' + ')
    : (item.sourceName || item.sourceKind);
  const upActive = item.feedback === 'thumbs_up';
  const downActive = item.feedback === 'thumbs_down';

  return (
    <li className="px-4 py-3.5">
      <div className="flex items-center justify-between gap-2 text-xs text-muted">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className={`h-2 w-2 flex-none rounded-full ${categoryDotClass(item.categoryId)}`} aria-hidden="true" />
          <span className="truncate font-medium text-ink-2">{categoryName}</span>
          {mergedCount > 1 && (
            <span className="inline-flex flex-none items-center gap-1 rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-ink-2" title="Multiple sources reported the same update">
              <MergeIcon size={12} />
              {mergedCount} sources merged
            </span>
          )}
        </span>
        <span className="inline-flex flex-none items-center gap-1.5 tabular-nums">
          <time>{formatShortTime(item.publishedAt ?? item.discoveredAt)}</time>
          {!isRead && <span className="h-2 w-2 flex-none rounded-full bg-accent" title="Unread" aria-label="Unread" />}
        </span>
      </div>

      <h3 className={`mt-1.5 mb-1 font-sans text-[15.5px] leading-snug font-semibold tracking-[-0.01em] ${isRead ? 'text-ink-2' : 'text-ink'}`}>
        <a href={item.url} target="_blank" rel="noreferrer" onClick={() => { if (!isRead) onToggleRead(); }} className="text-inherit no-underline hover:text-link hover:underline">
          {item.title}
        </a>
      </h3>

      {item.whyItMatters && (
        <p className="m-0 max-w-[68ch] text-[13.5px] leading-relaxed text-ink-2">{item.whyItMatters}</p>
      )}

      <div className="mt-2.5 flex items-center gap-1">
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          title={sourceText}
          onClick={() => { if (!isRead) onToggleRead(); }}
          className="focus-ring mr-auto inline-flex min-w-0 items-center gap-1 truncate rounded-lg px-1 py-1 text-xs font-medium text-link no-underline hover:underline"
        >
          <span className="truncate">{sourceText}</span>
          <ExternalIcon size={12} />
        </a>
        <IconButton size="sm" label={isRead ? 'Mark as unread' : 'Mark as read'} aria-pressed={isRead} className={pressedCls(isRead)} onClick={onToggleRead}>
          <CheckIcon size={16} />
        </IconButton>
        <IconButton size="sm" label={item.saved ? 'Remove bookmark' : 'Save item'} aria-pressed={item.saved} className={pressedCls(item.saved)} onClick={onToggleSave}>
          <BookmarkIcon size={16} />
        </IconButton>
        <IconButton size="sm" label="Relevant — thumbs up" aria-pressed={upActive} className={pressedCls(upActive)} onClick={() => onFeedback(upActive ? 'none' : 'thumbs_up')}>
          <ThumbUpIcon size={16} />
        </IconButton>
        <IconButton size="sm" label="Not relevant — thumbs down" aria-pressed={downActive} className={pressedCls(downActive)} onClick={() => onFeedback(downActive ? 'none' : 'thumbs_down')}>
          <ThumbDownIcon size={16} />
        </IconButton>
        <IconButton size="sm" label="More details" aria-expanded={expanded} className={pressedCls(expanded)} onClick={onToggleExpand}>
          <MoreDotsIcon size={16} />
        </IconButton>
      </div>

      {expanded && (
        <div className="mt-3 border-t border-dashed border-line pt-3 text-[13.5px] text-ink-2">
          {item.summary && <p className="mt-0 mb-2.5 leading-relaxed">{item.summary}</p>}
          <h4 className="mt-0 mb-1.5 font-sans text-[11px] font-semibold tracking-wider text-muted uppercase">Sources</h4>
          <div className="flex flex-col gap-1">
            {(item.mergedFrom.length ? item.mergedFrom : [{ sourceId: item.sourceId, sourceItemId: null, url: item.url, sourceName: item.sourceName, sourceKind: item.sourceKind }]).map((ref, idx) => (
              <div key={`${ref.sourceId}-${idx}`} className="flex flex-wrap items-baseline gap-2 text-xs">
                <a href={ref.url} target="_blank" rel="noreferrer" className="font-medium text-link hover:underline">
                  {ref.sourceName || ref.sourceKind}
                </a>
                <span className="truncate font-mono text-[11px] text-muted">{ref.url}</span>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={onMuteSource}>Mute source</Button>
            <Button size="sm" variant="danger" onClick={onDismiss}>Dismiss item</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function FilteredSection({
  items,
  open,
  onToggle,
  onRestore,
}: {
  items: NewsItem[];
  open: boolean;
  onToggle: () => void;
  onRestore: (item: NewsItem) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="focus-ring flex w-full cursor-pointer items-center gap-2.5 border-0 bg-transparent px-1 py-1.5 text-left"
      >
        <span className="font-sans text-[15px] font-semibold text-ink">Filtered out</span>
        <span className="text-xs tabular-nums text-muted">
          {items.length} item{items.length === 1 ? '' : 's'} skipped
        </span>
        <span className="ml-auto"><ChevronIcon open={open} /></span>
      </button>
      {open && (
        <ListCard className="mt-2">
          {items.map((f) => (
            <li key={f.id} className="flex items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="m-0 text-sm font-medium text-ink">{f.title}</p>
                <p className="mt-0.5 mb-0 text-xs text-muted">{f.skipRationale || 'Filtered out by curator.'}</p>
              </div>
              <IconButton size="sm" label={`Restore ${f.title}`} onClick={() => onRestore(f)}>
                <RefreshIcon size={15} />
              </IconButton>
            </li>
          ))}
        </ListCard>
      )}
    </div>
  );
}

function ReportSwitcher({
  reports,
  reportIdx,
  currentReport,
  onSelectReport,
}: {
  reports: Report[];
  reportIdx: number;
  currentReport?: Report;
  onSelectReport: (id: string) => void;
}) {
  if (!reports.length || !currentReport) return null;
  return (
    <div className="inline-flex items-center gap-0.5 self-start rounded-[10px] border border-line bg-surface p-0.5" aria-label="Choose report">
      <IconButton
        size="sm"
        label="Previous report"
        disabled={reportIdx < 0 || reportIdx >= reports.length - 1}
        onClick={() => onSelectReport(reports[reportIdx + 1]!.id)}
      >
        <ChevronLeftIcon size={16} />
      </IconButton>
      <span className="min-w-[112px] px-2 text-center text-[13px] font-semibold tabular-nums text-ink">
        {formatShortDate(currentReport.generatedAt)}
      </span>
      <IconButton
        size="sm"
        label="Next report"
        disabled={reportIdx <= 0}
        onClick={() => onSelectReport(reports[reportIdx - 1]!.id)}
      >
        <ChevronRightIcon size={16} />
      </IconButton>
    </div>
  );
}

function CategoryFilterDrawer({
  categories,
  hiddenCats,
  onToggleCat,
  onClear,
}: {
  categories: Category[];
  hiddenCats: ReadonlySet<string>;
  onToggleCat: (id: string) => void;
  onClear: () => void;
}) {
  return (
    <Card className="flex flex-col gap-2">
      <h3 className="m-0 font-sans text-xs font-semibold tracking-wider text-muted uppercase">Categories</h3>
      <div className="flex flex-col gap-1">
        {categories.map((cat) => (
          <label key={cat.id} className="flex cursor-pointer items-center gap-2.5 py-1 text-sm text-ink">
            <input type="checkbox" checked={!hiddenCats.has(cat.id)} onChange={() => onToggleCat(cat.id)} className="h-4 w-4 accent-accent" />
            <span className={`h-2 w-2 rounded-full ${categoryDotClass(cat.id)}`} aria-hidden="true" />
            <span>{cat.name}</span>
          </label>
        ))}
      </div>
      {hiddenCats.size > 0 && (
        <div className="pt-1">
          <Button size="sm" variant="secondary" onClick={onClear}>Clear filters</Button>
        </div>
      )}
    </Card>
  );
}

export function FeedTab({
  reports,
  selectedReportId,
  onSelectReport,
  items,
  filteredItems,
  categories,
  activeRun,
  onRunNow,
  onUpdateItem,
  onMarkAllRead,
  onRestoreFiltered,
  onMuteSource,
}: {
  reports: Report[];
  selectedReportId: string | null;
  onSelectReport: (id: string) => void;
  items: NewsItem[];
  filteredItems: NewsItem[];
  categories: Category[];
  activeRun: Run | null;
  onRunNow: () => void;
  onUpdateItem: (item: NewsItem, patch: { state?: NewsItem['state']; saved?: boolean; feedback?: ItemFeedback }) => void;
  onMarkAllRead: (unreadItems: NewsItem[]) => void;
  onRestoreFiltered: (item: NewsItem) => void;
  onMuteSource: (item: NewsItem) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const [hiddenCats, setHiddenCats] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [filteredOpen, setFilteredOpen] = useState(false);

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
      if (!q) return true;
      return `${i.title} ${i.whyItMatters ?? ''} ${i.sourceName ?? ''} ${i.categoryId ?? ''}`.toLowerCase().includes(q);
    });
  }, [activeItems, statusFilter, hiddenCats, query]);

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>, id: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-4 pt-4">
      {activeRun && <RunBanner run={activeRun} />}

      {currentReport ? (
        <Card>
          <div className="mb-1.5 flex items-baseline justify-between gap-2">
            <h2 className="m-0 min-w-0 font-sans text-[15.5px] font-semibold text-ink">
              {currentReport.title}
            </h2>
            <span
              className="flex-none text-xs tabular-nums text-muted"
              title={`v${currentReport.version}: ${currentReport.keptCount} kept, ${currentReport.filteredCount} filtered out, ${currentReport.sourcesChecked} sources checked`}
            >
              {formatShortTime(currentReport.generatedAt)}
            </span>
          </div>
          <p className="m-0 max-w-[66ch] text-[14px] leading-relaxed text-ink-2">{currentReport.summary}</p>
        </Card>
      ) : (
        <EmptyState
          title="No reports yet"
          detail="Add a source and click Run now to build your first curated News Report."
          action={<Button size="sm" variant="primary" onClick={onRunNow}>Run now</Button>}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <ReportSwitcher reports={reports} reportIdx={reportIdx} currentReport={currentReport} onSelectReport={onSelectReport} />

        <div className="flex flex-wrap items-center gap-1.5">
          <Segmented
            label="Show items by status"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[['all', 'All'], ['unread', 'Unread'], ['saved', 'Saved']]}
          />
          <IconButton
            size="sm"
            label="Search items"
            aria-pressed={searchOpen || Boolean(query)}
            className={pressedCls(searchOpen || Boolean(query))}
            onClick={() => setSearchOpen((v) => { if (v) setQuery(''); return !v; })}
          >
            <SearchIcon size={16} />
          </IconButton>
          <IconButton size="sm" label="Mark all as read" disabled={unreadItems.length === 0} onClick={() => onMarkAllRead(unreadItems)}>
            <MarkAllReadIcon size={16} />
          </IconButton>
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
        <CategoryFilterDrawer
          categories={categories}
          hiddenCats={hiddenCats}
          onToggleCat={(id) => toggleSet(setHiddenCats, id)}
          onClear={() => setHiddenCats(new Set())}
        />
      )}

      {visibleItems.length === 0 ? (
        <EmptyState
          title="Nothing here yet"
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

      <FilteredSection items={filteredItems} open={filteredOpen} onToggle={() => setFilteredOpen((v) => !v)} onRestore={onRestoreFiltered} />
    </div>
  );
}
