import { useId, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { Alert, Badge, Button, EmptyState, IconButton, Select } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getHomelabContainerLogs, type HomelabContainer } from './api.ts';
import { RefreshIcon, stateTone } from './formatters.tsx';

const TAIL_OPTIONS = [50, 100, 250, 500] as const;

export function ContainerLogsDialog({ container, onClose }: {
  container: HomelabContainer;
  onClose: () => void;
}) {
  const headingId = useId();
  const [tail, setTail] = useState<number>(100);
  const { data: logs, error, reload } = useLoad(
    () => getHomelabContainerLogs(container.name, { server: container.serverName, tail }),
    [container.name, container.serverName, tail],
    undefined,
  );

  const hasStdout = Boolean(logs?.stdout.trim());
  const hasStderr = Boolean(logs?.stderr.trim());

  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-3xl border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(760px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-3xl sm:border"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 id={headingId} className="m-0 truncate text-base font-semibold text-ink">{`Logs: ${container.name}`}</h2>
          <Badge tone={stateTone(container.state, container.health)}>{container.state}</Badge>
          <Badge tone="neutral">{container.serverName}</Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <Select
            compact
            aria-label="Log tail lines"
            value={String(tail)}
            onChange={(e) => setTail(Number(e.target.value))}
          >
            {TAIL_OPTIONS.map((n) => (
              <option key={n} value={n}>{`Last ${n} lines`}</option>
            ))}
          </Select>
          <IconButton label="Refresh logs" size="sm" onClick={reload}>
            <RefreshIcon />
          </IconButton>
          <IconButton label="Close logs" size="sm" onClick={onClose}>×</IconButton>
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        {error && <Alert tone="danger">{error}</Alert>}
        {!logs && !error && <p className="m-0 text-sm text-muted">Loading container logs…</p>}
        {logs && !hasStdout && !hasStderr && <EmptyState title="No log output" detail="The container has not written recent stdout or stderr lines." />}
        {hasStdout && (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">stdout</span>
            <pre className="m-0 max-h-[48dvh] overflow-auto rounded-2xl border border-line bg-soft p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-ink">{logs?.stdout}</pre>
          </div>
        )}
        {hasStderr && (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold tracking-wider text-danger uppercase">stderr</span>
            <pre className="m-0 max-h-[32dvh] overflow-auto rounded-2xl border border-danger-line bg-danger-bg p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-danger">{logs?.stderr}</pre>
          </div>
        )}
      </div>

      <div className="flex justify-end border-t border-line px-5 py-3">
        <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
      </div>
    </Dialog>
  );
}
