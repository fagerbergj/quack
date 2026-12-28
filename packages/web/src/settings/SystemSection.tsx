import { Button, Card, Section } from '../ui/index.ts';
import { shortCommit, useVersion } from '../useVersion.ts';
import type { ConfigSnapshot } from './api.ts';

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

export function SystemSection({ snapshot, highlightField, refreshing = false, onRefresh, onOpenWizard }: {
  snapshot: ConfigSnapshot; highlightField?: string; refreshing?: boolean; onRefresh: () => void; onOpenWizard: () => void;
}) {
  const version = useVersion();
  const loadedExts = snapshot.extensions.filter((e) => e.loaded).length;
  const needsSetup = snapshot.extensions.filter((e) => e.missingRequired.length > 0).length;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Setup & diagnostics" label="Setup">
        <Card data-field-key="system.setup" className={`flex flex-col gap-3 ${highlightField === 'system.setup' ? 'ring-2 ring-accent/60' : ''}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-[14px] font-medium text-ink">First-run setup wizard</p>
              <p className="m-0 mt-0.5 text-xs text-muted">Configure providers, default model, and extensions.</p>
            </div>
            <Button size="sm" variant="secondary" onClick={onOpenWizard}>Run setup wizard</Button>
          </div>
          <div className="flex flex-wrap items-start justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-[14px] font-medium text-ink">Configuration state</p>
              <dl className="m-0 mt-2 grid grid-cols-3 gap-3 text-xs">
                <div>
                  <dt className="text-muted">Providers</dt>
                  <dd className="m-0 mt-0.5 font-semibold text-ink tabular-nums">{snapshot.providers.length}</dd>
                </div>
                <div>
                  <dt className="text-muted">Extensions</dt>
                  <dd className="m-0 mt-0.5 font-semibold text-ink tabular-nums">
                    {loadedExts}/{snapshot.extensions.length}
                    {needsSetup > 0 && <span className="ml-1.5 font-normal text-warning">({needsSetup} need setup)</span>}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted">Secrets</dt>
                  <dd className="m-0 mt-0.5 font-semibold text-ink tabular-nums">{snapshot.secrets.length}</dd>
                </div>
              </dl>
            </div>
            <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>
        </Card>
      </Section>

      <Section title="About" label="About">
        <Card data-field-key="system.about" className={`flex flex-col gap-1 ${highlightField === 'system.about' ? 'ring-2 ring-accent/60' : ''}`}>
          {version && (
            <div className="flex flex-wrap items-baseline gap-2 text-[14px] text-ink tabular-nums">
              <span className="font-medium">quack v1</span>
              {version.commit && COMMIT_RE.test(version.commit) ? (
                <a href={`https://github.com/fagerbergj/quack/commit/${encodeURIComponent(version.commit)}`} target="_blank" rel="noopener noreferrer" className="rounded-md bg-soft px-1.5 py-0.5 font-mono text-xs text-accent-ink no-underline hover:underline">
                  {shortCommit(version.commit)}
                </a>
              ) : (
                <span className="text-xs text-muted">development build</span>
              )}
            </div>
          )}
          {version?.builtAt && (
            <p className="m-0 text-xs text-muted tabular-nums">
              Built {new Date(version.builtAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            </p>
          )}
          <p className="m-0 mt-1 text-xs text-muted">Also configurable via <code className="font-mono">quack config</code>.</p>
        </Card>
      </Section>
    </div>
  );
}
