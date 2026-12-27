import { useCallback, useState } from 'react';
import { errMsg, plural, usePoll } from '../../format.ts';
import { Alert, Badge, Button, EmptyState, IconButton, PageHeader, TabBar } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { ActivityTab } from './ActivityTab.tsx';
import {
  backupHomelabDb, checkAllHomelabUpdates, checkHomelabStackUpdates, deployHomelabStack,
  getHomelabOverview, restartHomelabStack, runHomelabContainerAction,
  type ContainerAction, type HomelabContainer, type HomelabOverview, type HomelabStack,
} from './api.ts';
import { ContainerLogsDialog } from './ContainerLogsDialog.tsx';
import { ContainersTab } from './ContainersTab.tsx';
import { RefreshIcon } from './formatters.tsx';
import { ServerSummary } from './ServerSummary.tsx';
import { StackDetailDialog } from './StackDetailDialog.tsx';
import { StacksTab } from './StacksTab.tsx';

type TabKey = 'stacks' | 'containers' | 'activity';
type Notice = { tone: 'success' | 'info' | 'danger'; text: string };
type ConfiguredOverview = Extract<HomelabOverview, { configured: true }>;

const POLL_MS = 30_000;
const PAGE_SHELL = 'mx-auto flex w-full max-w-[920px] flex-col gap-4 px-4 pt-3 pb-16 sm:px-6 lg:pt-8';
const ACTION_PAST: Record<ContainerAction, string> = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

function TabLabel({ label, count }: { label: string; count?: number }) {
  return (
    <>
      <span>{label}</span>
      {count !== undefined && <Badge tone="neutral">{count}</Badge>}
    </>
  );
}

function HomelabBody({ data, loadError, onRefresh }: {
  data: ConfiguredOverview;
  loadError: string;
  onRefresh: () => void;
}) {
  const [tab, setTab] = useState<TabKey>('stacks');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [inspectStack, setInspectStack] = useState<{ id: string; name: string } | null>(null);
  const [logsContainer, setLogsContainer] = useState<HomelabContainer | null>(null);
  const [activitySeq, setActivitySeq] = useState(0);

  const refreshAll = useCallback(() => {
    onRefresh();
    setActivitySeq((n) => n + 1);
  }, [onRefresh]);

  usePoll(true, refreshAll, POLL_MS);

  const runAction = useCallback(async (key: string, fn: () => Promise<string>, tone: Notice['tone'] = 'success') => {
    setBusyKey(key);
    setNotice(null);
    try {
      const text = await fn();
      setNotice({ tone, text });
      refreshAll();
    } catch (err) {
      setNotice({ tone: 'danger', text: errMsg(err) });
    } finally {
      setBusyKey(null);
    }
  }, [refreshAll]);

  const handleCheckAll = () => void runAction('check-all', async () => {
    const res = await checkAllHomelabUpdates();
    return res.updatesAvailable > 0
      ? `Checked ${plural(res.checked, 'stack')} — ${plural(res.updatesAvailable, 'update')} available.`
      : `Checked ${plural(res.checked, 'stack')} — everything is up to date.`;
  }, 'info');

  const handleBackup = () => void runAction('backup', async () => {
    await backupHomelabDb();
    return 'Komodo database backup started.';
  });

  const handleCheckStack = (stack: HomelabStack) => void runAction(`check:${stack.id}`, async () => {
    const res = await checkHomelabStackUpdates(stack.id);
    return res.updatesAvailable > 0
      ? `${stack.name}: ${plural(res.updatesAvailable, 'update')} available.`
      : `${stack.name} is up to date.`;
  }, 'info');

  const handleDeployStack = (stack: HomelabStack) => runAction(`deploy:${stack.id}`, async () => {
    await deployHomelabStack(stack.id);
    return `Deployed stack ${stack.name}.`;
  });

  const handleRestartStack = (stack: HomelabStack) => runAction(`restart:${stack.id}`, async () => {
    await restartHomelabStack(stack.id);
    return `Restarted stack ${stack.name}.`;
  });

  const handleContainerAction = (container: HomelabContainer, action: ContainerAction) =>
    runAction(`container:${container.id}:${action}`, async () => {
      await runHomelabContainerAction(container.name, action, container.serverName);
      return `${ACTION_PAST[action]} container ${container.name}.`;
    });

  const busy = busyKey !== null;
  const tabOptions = [
    ['stacks', <TabLabel key="stacks" label="Stacks" count={data.stacks.length} />],
    ['containers', <TabLabel key="containers" label="Containers" count={data.containers.length} />],
    ['activity', <TabLabel key="activity" label="Activity" />],
  ] as const;

  return (
    <main className={PAGE_SHELL}>
      <PageHeader
        title="Homelab"
        desktopOnlyTitle
        lead={data.komodoUrl}
        actions={(
          <>
            <Button size="sm" variant="primary" disabled={busy} onClick={handleCheckAll}>
              {busyKey === 'check-all' ? 'Checking…' : 'Check updates'}
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={handleBackup}>
              {busyKey === 'backup' ? 'Backing up…' : 'Backup DB'}
            </Button>
            <IconButton label="Refresh" title="Refresh" size="sm" disabled={busy} onClick={refreshAll}>
              <RefreshIcon />
            </IconButton>
          </>
        )}
      />

      {loadError && <Alert tone="danger">{loadError}</Alert>}
      {notice && <Alert tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</Alert>}

      <ServerSummary servers={data.servers} counts={data.counts} />

      <TabBar label="Homelab sections" value={tab} options={tabOptions} onChange={setTab} />

      {tab === 'stacks' && (
        <StacksTab
          stacks={data.stacks}
          showServer={data.servers.length > 1}
          busyKey={busyKey}
          onInspect={(s) => setInspectStack({ id: s.id, name: s.name })}
          onCheck={handleCheckStack}
          onDeploy={handleDeployStack}
          onRestart={handleRestartStack}
        />
      )}

      {tab === 'containers' && (
        <ContainersTab
          containers={data.containers}
          busyKey={busyKey}
          onOpenLogs={setLogsContainer}
          onContainerAction={handleContainerAction}
        />
      )}

      {tab === 'activity' && <ActivityTab refreshSeq={activitySeq} />}

      {inspectStack && (
        <StackDetailDialog
          stackId={inspectStack.id}
          stackName={inspectStack.name}
          onClose={() => setInspectStack(null)}
          onSaved={(updated) => {
            setNotice({ tone: 'success', text: `Saved ${updated.name}.` });
            refreshAll();
          }}
          onActionDone={(text) => {
            setNotice({ tone: 'success', text });
            refreshAll();
          }}
        />
      )}

      {logsContainer && (
        <ContainerLogsDialog container={logsContainer} onClose={() => setLogsContainer(null)} />
      )}
    </main>
  );
}

export function HomelabPage() {
  const { data, error, reload } = useLoad(getHomelabOverview, [], undefined);

  if (!data && !error) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Homelab" desktopOnlyTitle />
        <p className="m-0 px-1 text-sm text-muted">Loading Komodo status…</p>
      </main>
    );
  }

  if (error && !data) {
    return (
      <main className={PAGE_SHELL}>
        <PageHeader title="Homelab" desktopOnlyTitle />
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
        <PageHeader title="Homelab" desktopOnlyTitle />
        <EmptyState title="Komodo not connected" detail={data.message} />
      </main>
    );
  }

  return <HomelabBody data={data} loadError={error} onRefresh={reload} />;
}
