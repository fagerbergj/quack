import { useCallback, useState } from 'react';
import { errMsg, plural, relativeTime, useNow, usePoll } from '../../format.ts';
import {
  ActionMenu, Alert, Badge, Button, EmptyState, IconTile, ListCard, MenuDivider, MenuItem,
  PageHeader, SearchBar, Segmented, Select, StatusStrip,
} from '../../ui/index.ts';
import { useUrlFilters } from '../../urlFilters.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getSentryOverview,
  listSentryIssues,
  triageSentryIssue,
  updateSentryIssue,
  type SentryIssue,
  type SentryIssueStatus,
  type SentryIssueStatusFilter,
  type SentryOverview,
} from './api.ts';
import { ExternalIcon, levelTone, safeExternalUrl, ShieldAlertIcon } from './formatters.tsx';
import { IssueDetailDialog } from './IssueDetailDialog.tsx';

type ConfiguredOverview = Extract<SentryOverview, { configured: true }>;
type Notice = { tone: 'success' | 'info' | 'danger'; text: string };

const PAGE_SHELL = 'mx-auto flex w-full max-w-[920px] flex-col gap-4 px-4 pt-3 pb-16 sm:px-6 lg:pt-8';
const FILTER_KEYS = ['project', 'status'] as const;
const POLL_MS = 60_000;
const STATUS_OPTIONS: ReadonlyArray<readonly [SentryIssueStatusFilter, string]> = [
  ['unresolved', 'Unresolved'],
  ['resolved', 'Resolved'],
  ['ignored', 'Ignored'],
  ['all', 'All'],
];
const VALID_STATUSES = new Set<string>(STATUS_OPTIONS.map(([v]) => v));

function parseStatus(raw: string | undefined): SentryIssueStatusFilter {
  return raw && VALID_STATUSES.has(raw) ? (raw as SentryIssueStatusFilter) : 'unresolved';
}

function SentryLead({ data }: { data: ConfiguredOverview }) {
  const countLabel = `${data.counts.unresolved}${data.counts.unresolvedHasMore ? '+' : ''} unresolved`;
  return (
    <span className="inline-flex items-center gap-2 tabular-nums text-ink-2">
      <span>{data.org}</span>
      <Badge tone={data.counts.unresolved > 0 ? 'danger' : 'success'}>{countLabel}</Badge>
      <span className="text-muted">{plural(data.counts.projects, 'project')}</span>
    </span>
  );
}

function IssueRow({ issue, now, busyKey, onInspect, onTriage, onStatus }: {
  issue: SentryIssue;
  now: number;
  busyKey: string | null;
  onInspect: (issue: SentryIssue) => void;
  onTriage: (issue: SentryIssue) => void;
  onStatus: (issue: SentryIssue, status: SentryIssueStatus) => void;
}) {
  const busy = busyKey !== null;
  const externalUrl = safeExternalUrl(issue.permalink);
  const isUnresolved = issue.status === 'unresolved';

  return (
    <li className="flex items-center gap-1 pr-2 transition-colors hover:bg-soft/70 sm:pr-3">
      <button
        type="button"
        onClick={() => onInspect(issue)}
        className="focus-ring flex min-h-16 min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent py-2.5 pr-2 pl-3 text-left text-ink sm:pl-4"
      >
        <IconTile tone={levelTone(issue.level)}><ShieldAlertIcon /></IconTile>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="flex-none font-mono text-xs text-muted">{issue.shortId}</span>
            <span className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-ink">{issue.title}</span>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
            {issue.culprit && <span className="min-w-0 truncate font-mono text-[11.5px]">{issue.culprit}</span>}
            <Badge tone="neutral">{issue.project.name}</Badge>
          </span>
        </span>
        <span className="flex flex-none flex-col items-end gap-0.5 text-xs tabular-nums text-muted">
          <span className="font-medium text-ink-2">{plural(issue.count, 'event')}</span>
          <span>{relativeTime(issue.lastSeen, now)}</span>
        </span>
      </button>
      <ActionMenu label={`Actions for ${issue.shortId}`}>
        <MenuItem disabled={busy} onSelect={() => onTriage(issue)}>
          {busyKey === `triage:${issue.id}` ? 'Starting triage…' : 'Triage with Quack'}
        </MenuItem>
        <MenuDivider />
        {isUnresolved ? (
          <>
            <MenuItem disabled={busy} onSelect={() => onStatus(issue, 'resolved')}>Resolve</MenuItem>
            <MenuItem disabled={busy} onSelect={() => onStatus(issue, 'ignored')}>Ignore</MenuItem>
          </>
        ) : (
          <MenuItem disabled={busy} onSelect={() => onStatus(issue, 'unresolved')}>Reopen</MenuItem>
        )}
        {externalUrl && (
          <>
            <MenuDivider />
            <MenuItem onSelect={() => window.open(externalUrl, '_blank', 'noopener,noreferrer')}>
              Open in Sentry
            </MenuItem>
          </>
        )}
      </ActionMenu>
    </li>
  );
}

function SentryBody({ data, loadError, onRefreshOverview }: {
  data: ConfiguredOverview;
  loadError: string;
  onRefreshOverview: () => void;
}) {
  const filters = useUrlFilters('sentry', FILTER_KEYS);
  const project = filters.values.project ?? '';
  const status = parseStatus(filters.values.status);
  const query = filters.text;
  const now = useNow(30_000);
  const [seq, setSeq] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [selected, setSelected] = useState<SentryIssue | null>(null);

  const isDefaultView = !project && status === 'unresolved' && !query.trim();
  const { data: issueRes, error: issuesError } = useLoad(
    () => (isDefaultView && seq === 0
      ? Promise.resolve({ issues: data.issues })
      : listSentryIssues({ ...(project && { project }), status, ...(query.trim() && { q: query.trim() }), limit: 50 })),
    [isDefaultView, project, status, query, seq, data.issues],
    { issues: data.issues },
  );

  const refreshAll = useCallback(() => {
    onRefreshOverview();
    setSeq((n) => n + 1);
  }, [onRefreshOverview]);

  usePoll(true, refreshAll, POLL_MS);

  const handleStatus = async (issue: SentryIssue, nextStatus: SentryIssueStatus) => {
    setBusyKey(`status:${issue.id}`);
    setNotice(null);
    try {
      const updated = await updateSentryIssue(issue.id, nextStatus);
      setNotice({ tone: 'success', text: `Marked ${updated.shortId} as ${updated.status}.` });
      refreshAll();
    } catch (err) {
      setNotice({ tone: 'danger', text: errMsg(err) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleTriage = async (issue: SentryIssue) => {
    setBusyKey(`triage:${issue.id}`);
    setNotice(null);
    try {
      const res = await triageSentryIssue(issue.id);
      location.hash = `#/s/${encodeURIComponent(res.sessionKey)}`;
    } catch (err) {
      setNotice({ tone: 'danger', text: errMsg(err) });
    } finally {
      setBusyKey(null);
    }
  };

  const issues = issueRes.issues;
  const externalHome = safeExternalUrl(data.publicUrl);
  const activeError = loadError || issuesError;

  return (
    <main className={PAGE_SHELL}>
      <PageHeader
        title="Sentry"
        desktopOnlyTitle
        lead={<SentryLead data={data} />}
        actions={(
          <>
            {externalHome && (
              <a
                href={externalHome}
                target="_blank"
                rel="noreferrer"
                className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded-[10px] border border-line bg-surface px-3 text-[13px] font-medium text-ink-2 no-underline transition hover:bg-soft hover:text-ink"
              >
                <span>Open</span>
                <ExternalIcon />
              </a>
            )}
            <Button size="sm" variant="secondary" disabled={busyKey !== null} onClick={refreshAll}>
              Refresh
            </Button>
          </>
        )}
      />

      {activeError && <Alert tone="danger">{activeError}</Alert>}
      {notice && (
        <StatusStrip tone={notice.tone} message={notice.text} actionLabel="Dismiss" onAction={() => setNotice(null)} />
      )}

      <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
        <Segmented
          label="Issue status"
          value={status}
          options={STATUS_OPTIONS}
          onChange={(next) => filters.setValues({ ...filters.values, status: next === 'unresolved' ? '' : next })}
        />
        {data.projects.length > 0 && (
          <Select
            aria-label="Filter by project"
            value={project}
            onChange={(e) => filters.setValues({ ...filters.values, project: e.target.value })}
            className="sm:w-48"
          >
            <option value="">All projects</option>
            {data.projects.map((p) => (
              <option key={p.id} value={p.slug}>{p.name}</option>
            ))}
          </Select>
        )}
        <div className="min-w-0 flex-1">
          <SearchBar
            label="Search issues"
            placeholder="Search errors, culprits, or tags…"
            value={query}
            onChange={filters.setText}
            onClear={() => filters.setText('')}
          />
        </div>
      </div>

      {issues.length === 0 ? (
        <EmptyState
          title="No matching issues"
          detail={status === 'unresolved' && !project && !query.trim()
            ? 'No unresolved issues reported in this organization.'
            : 'Try switching status, project, or clearing your search query.'}
        />
      ) : (
        <ListCard aria-label="Sentry issues">
          {issues.map((issue) => (
            <IssueRow
              key={issue.id}
              issue={issue}
              now={now}
              busyKey={busyKey}
              onInspect={setSelected}
              onTriage={(item) => void handleTriage(item)}
              onStatus={(item, next) => void handleStatus(item, next)}
            />
          ))}
        </ListCard>
      )}

      {selected && (
        <IssueDetailDialog
          issue={selected}
          onClose={() => setSelected(null)}
          onUpdated={(updated) => {
            setNotice({ tone: 'success', text: `Marked ${updated.shortId} as ${updated.status}.` });
            refreshAll();
          }}
        />
      )}
    </main>
  );
}

export function SentryPage() {
  const { data, error, reload } = useLoad(getSentryOverview, [], undefined);

  if (!data && !error) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Sentry" desktopOnlyTitle />
        <p className="m-0 px-1 text-sm text-muted">Loading Sentry issues…</p>
      </main>
    );
  }

  if (error && !data) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Sentry" desktopOnlyTitle />
        <Alert tone="danger" action={<Button size="sm" variant="secondary" onClick={reload}>Retry</Button>}>
          {error}
        </Alert>
      </main>
    );
  }

  if (!data) return null;

  if (!data.configured) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Sentry" desktopOnlyTitle />
        <EmptyState
          title="Sentry not connected"
          detail={data.message}
          action={(
            <a
              href="#/settings/extensions"
              className="focus-ring inline-flex min-h-9 items-center rounded-[10px] border border-line bg-soft px-3 text-[13px] font-semibold text-ink no-underline hover:bg-surface"
            >
              Configure in Settings → Extensions → Sentry
            </a>
          )}
        />
      </main>
    );
  }

  return <SentryBody data={data} loadError={error} onRefreshOverview={reload} />;
}
