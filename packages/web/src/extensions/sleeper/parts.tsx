export { TitleTick, Verdict } from '../../CheckList.tsx';

export type News = Array<{ title: string; url: string; date: string; player: string }>;

const ET = 'America/New_York';
const WHEN_FMT = new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const WEEKDAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'short' });
const TIME_FMT = new Intl.DateTimeFormat('en-US', { timeZone: ET, hour: 'numeric', minute: '2-digit' });
export const when = (iso: string | number) => WHEN_FMT.format(new Date(iso));
export const weekday = (ms: number) => WEEKDAY_FMT.format(ms);

export const slot = (ms: number) => `${weekday(ms)} ${TIME_FMT.format(ms)}`;

const host = (url: string) => new URL(url, 'http://x').hostname.replace(/^www\./, '');

// Grouped by player only when more than one is named.
export function NewsList({ items }: { items: News }) {
  if (!items.length) return null;
  const names = [...new Set(items.map((n) => n.player))];
  return (
    <details className="rounded-lg border border-line bg-surface px-3 py-1.5 text-[12px]">
      <summary className="flex min-h-11 cursor-pointer list-none items-center font-medium text-ink-2 lg:min-h-6 [&::-webkit-details-marker]:hidden">{`News (${items.length})`}</summary>
      {names.map((name) => (
        <div key={name} className="mt-1 flex flex-col">
          {names.length > 1 && <p className="m-0 font-semibold text-ink-2">{name}</p>}
          {items.filter((n) => n.player === name).map((n) => (
            <a key={n.url} href={n.url} target="_blank" rel="noreferrer" className="flex min-h-11 min-w-0 flex-col justify-center break-words lg:min-h-0 lg:py-1">
              {n.title}
              <span className="flex items-baseline justify-between gap-2 text-muted">
                <span className="truncate">{host(n.url)}</span>
                <span className="flex-none tabular-nums">{n.date.slice(0, 10)}</span>
              </span>
            </a>
          ))}
        </div>
      ))}
    </details>
  );
}
