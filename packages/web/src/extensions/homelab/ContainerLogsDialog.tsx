import { useId, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { Alert, EmptyState, IconButton, IconTile, Select } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getHomelabContainerLogs, type HomelabContainer } from './api.ts';
import { BoxIcon, RefreshIcon, stateTone } from './formatters.tsx';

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
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(720px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border"
    >
      <div className="flex items-center gap-3 border-b border-line px-5 py-3.5">
        <span title={container.state} className="flex-none"><IconTile tone={stateTone(container.state, container.health)}><BoxIcon /></IconTile></span>
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="m-0 truncate text-[16px] font-semibold text-ink">{`Logs: ${container.name}`}</h2>
          <div className="truncate text-xs text-muted">{container.serverName}</div>
        </div>
        <div className="flex flex-none items-center gap-1.5">
          <Select
            compact
            aria-label="Log tail lines"
            value={String(tail)}
            onChange={(e) => setTail(Number(e.target.value))}
          >
            {TAIL_OPTIONS.map((n) => (
              <option key={n} value={n}>{`${n} lines`}</option>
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
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">stdout</span>
            <pre className="m-0 max-h-[50dvh] overflow-auto rounded-2xl bg-soft p-3 font-mono text-xs leading-relaxed whitespace-pre text-ink">{logs?.stdout}</pre>
          </div>
        )}
        {hasStderr && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold tracking-wider text-danger uppercase">stderr</span>
            <pre className="m-0 max-h-[32dvh] overflow-auto rounded-2xl bg-danger-bg p-3 font-mono text-xs leading-relaxed whitespace-pre text-danger">{logs?.stderr}</pre>
          </div>
        )}
      </div>
    </Dialog>
  );
}
