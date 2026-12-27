import type { SealedArtifact } from '../../api.ts';
import { plural } from '../../format.ts';
import { StatusMark } from '../../StatusIcon.tsx';
import { Card } from '../../ui/index.ts';

export type HomelabDigestItem = {
  stack: string;
  service: string;
  image: string;
  fromVersion?: string;
  toVersion?: string;
  summary?: string;
  reason?: string;
  actionNeeded?: string;
  releaseUrl?: string;
};

export type HomelabDigestData = {
  title: string;
  summary: string;
  checkedStacks: number;
  highlights?: string[];
  updated: HomelabDigestItem[];
  skipped: HomelabDigestItem[];
};

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

export function parseHomelabDigest(text: string | undefined): HomelabDigestData | undefined {
  if (!text) return undefined;
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRec(raw) || typeof raw.title !== 'string' || typeof raw.summary !== 'string') return undefined;
    if (!Array.isArray(raw.updated) || !Array.isArray(raw.skipped)) return undefined;
    return raw as HomelabDigestData;
  } catch {
    return undefined;
  }
}

function versionRange(item: HomelabDigestItem): string | undefined {
  if (item.fromVersion && item.toVersion) return `${item.fromVersion} → ${item.toVersion}`;
  return item.toVersion || undefined;
}

function DigestSection({ title, items, kind }: {
  title: string;
  items: readonly HomelabDigestItem[];
  kind: 'updated' | 'skipped';
}) {
  if (items.length === 0) return null;
  const mark = kind === 'updated' ? 'ok' : 'need';
  const markLabel = kind === 'updated' ? 'Updated' : 'Skipped';
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">{title}</h3>
      <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-2xl border border-line bg-soft/40 p-0">
        {items.map((item) => {
          const ver = versionRange(item);
          const body = kind === 'updated' ? item.summary : item.reason;
          return (
            <li key={`${item.stack}:${item.service}`} className="flex flex-col gap-1 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <StatusMark mark={mark} label={markLabel} />
                  <span className="truncate text-[13.5px] font-semibold text-ink">{`${item.stack}/${item.service}`}</span>
                </div>
                <div className="flex flex-none items-center gap-2 text-xs tabular-nums">
                  {ver && <span className="text-muted">{ver}</span>}
                  {item.releaseUrl && (
                    <a
                      href={item.releaseUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-link no-underline hover:underline"
                    >
                      Notes
                    </a>
                  )}
                </div>
              </div>
              {body && <p className="m-0 pl-6 text-xs leading-relaxed text-ink-2">{body}</p>}
              {kind === 'skipped' && item.actionNeeded && (
                <p className="m-0 pl-6 text-xs font-medium text-ink">{`Next: ${item.actionNeeded}`}</p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Mallard Native artifact card rendering a sealed `homelab.update_digest`. */
export function HomelabDigestCard({ digest }: { a: SealedArtifact; digest: HomelabDigestData }) {
  const highlights = Array.isArray(digest.highlights)
    ? digest.highlights.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    : [];
  const countsText = [
    digest.updated.length > 0 ? `${digest.updated.length} updated` : '',
    digest.skipped.length > 0 ? `${digest.skipped.length} skipped` : '',
  ].filter(Boolean).join(', ');

  return (
    <Card className="flex flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[15px] font-semibold text-ink">{digest.title}</span>
        <span
          className="flex-none text-xs tabular-nums text-muted"
          title={`Checked ${plural(digest.checkedStacks, 'stack')}`}
        >
          {countsText}
        </span>
      </div>

      <p className="m-0 text-[13.5px] leading-relaxed text-ink-2">{digest.summary}</p>

      {highlights.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">Highlights</h3>
          <ul className="m-0 flex flex-col gap-1 pl-4 text-xs leading-relaxed text-ink-2">
            {highlights.map((h) => <li key={h}>{h}</li>)}
          </ul>
        </div>
      )}

      <DigestSection title="Updated" items={digest.updated} kind="updated" />
      <DigestSection title="Skipped" items={digest.skipped} kind="skipped" />

      <div className="flex justify-end">
        <a href="#/homelab" className="text-xs font-medium text-link no-underline hover:underline">Open Homelab →</a>
      </div>
    </Card>
  );
}
