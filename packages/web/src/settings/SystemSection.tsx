import { Badge, Button, Card, Section } from '../ui/index.ts';
import { shortCommit, useVersion } from '../useVersion.ts';
import type { ConfigSnapshot } from './api.ts';

type Props = {
  snapshot: ConfigSnapshot;
  highlightField?: string;
  refreshing?: boolean;
  onRefresh: () => void;
  onOpenWizard: () => void;
};

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

export function SystemSection({ snapshot, highlightField, refreshing = false, onRefresh, onOpenWizard }: Props) {
  const version = useVersion();
  const loadedExts = snapshot.extensions.filter((e) => e.loaded).length;
  const needsSetup = snapshot.extensions.filter((e) => e.missingRequired.length > 0).length;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Setup & diagnostics" label="Setup">
        <Card
          data-field-key="system.setup"
          className={`flex flex-col gap-3 ${highlightField === 'system.setup' ? 'ring-2 ring-accent/60' : ''}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-[14px] font-medium text-ink">First-run setup wizard</p>
              <p className="m-0 mt-0.5 text-xs text-ink-2">
                Walk through model provider connection, default model, permissions, and extension setup.
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={onOpenWizard}>
              Run setup wizard
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-[14px] font-medium text-ink">Configuration state</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge tone="neutral">{snapshot.providers.length} providers</Badge>
                <Badge tone="neutral">{loadedExts}/{snapshot.extensions.length} extensions loaded</Badge>
                {needsSetup > 0 && <Badge tone="warning">{needsSetup} need setup</Badge>}
                <Badge tone="neutral">{snapshot.secrets.length} secrets</Badge>
              </div>
            </div>
            <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>
        </Card>
      </Section>

      <Section title="About" label="About">
        <Card
          data-field-key="system.about"
          className={`flex flex-col gap-1 ${highlightField === 'system.about' ? 'ring-2 ring-accent/60' : ''}`}
        >
          {version && (
            <p className="m-0 text-[14px] text-ink tabular-nums">
              {version.commit && COMMIT_RE.test(version.commit) ? (
                <>
                  quack v1 ·{' '}
                  <a
                    href={`https://github.com/fagerbergj/quack/commit/${encodeURIComponent(version.commit)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-accent-ink underline-offset-2 hover:underline"
                  >
                    {shortCommit(version.commit)}
                  </a>
                </>
              ) : (
                'quack v1 · development build'
              )}
            </p>
          )}
          {version?.builtAt && (
            <p className="m-0 text-xs text-muted tabular-nums">
              Built {new Date(version.builtAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            </p>
          )}
          <p className="m-0 mt-1 text-xs text-muted">
            Settings are stored in the server configuration database and also manageable via the <code className="font-mono">quack config</code> CLI.
          </p>
        </Card>
      </Section>
    </div>
  );
}
