import type { BadgeTone } from '../../ui/index.ts';

export const SENTRY_ICON_PATH = 'M12 3l8 4v5c0 5-3.4 8.2-8 9-4.6-.8-8-4-8-9V7l8-4Zm0 5v4.5m0 3.5h.01';

export function safeExternalUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function levelTone(level: string): BadgeTone {
  const l = level.trim().toLowerCase();
  if (l === 'fatal' || l === 'error') return 'danger';
  if (l === 'warning' || l === 'warn') return 'warning';
  if (l === 'info' || l === 'debug') return 'info';
  return 'neutral';
}

export function statusTone(status: string): BadgeTone {
  const s = status.trim().toLowerCase();
  if (s === 'resolved') return 'success';
  if (s === 'ignored') return 'neutral';
  return 'danger';
}

export function ShieldAlertIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={SENTRY_ICON_PATH} />
    </svg>
  );
}

export function ExternalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6M10 14 20 4M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />
    </svg>
  );
}
