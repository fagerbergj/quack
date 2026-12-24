import type { SourceKind } from './api.ts';

type IconProps = { size?: number; className?: string };

function Svg({ size = 16, className = '', children }: IconProps & { children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none ${className}`.trim()}>
      {children}
    </svg>
  );
}

export const RefreshIcon = (p: IconProps) => (
  <Svg {...p}><path d="M21 12a9 9 0 1 1-2.6-6.4" /><path d="M21 3v6h-6" /></Svg>
);

export const CheckIcon = (p: IconProps) => (
  <Svg {...p}><path d="M20 6 9 17l-5-5" /></Svg>
);

export const MarkAllReadIcon = (p: IconProps) => (
  <Svg {...p}><path d="m2.5 12.5 4 4L14.5 8" /><path d="m10.5 16.5 2 2L21 10" /></Svg>
);

export const SearchIcon = (p: IconProps) => (
  <Svg {...p}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></Svg>
);

export const BookmarkIcon = (p: IconProps) => (
  <Svg {...p}><path d="M6 3h12v18l-6-4-6 4V3z" /></Svg>
);

export const ThumbUpIcon = (p: IconProps) => (
  <Svg {...p}><path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3zm0 0 4-7c1.5 0 2.5 1 2.5 2.5L13 10h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-9" /></Svg>
);

export const ThumbDownIcon = (p: IconProps) => (
  <Svg {...p}><path d="M17 14V3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-3zm0 0-4 7c-1.5 0-2.5-1-2.5-2.5L11 14H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9" /></Svg>
);

export const MoreDotsIcon = ({ size = 16, className = '' }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={`flex-none ${className}`.trim()}>
    <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
  </svg>
);

export const ExternalIcon = (p: IconProps) => (
  <Svg {...p}><path d="M14 4h6v6M20 4 10 14" /><path d="M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5" /></Svg>
);

export const MergeIcon = (p: IconProps) => (
  <Svg {...p}><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="12" r="2.5" /><path d="M6 8.5v7M8 7l7.5 3.5M8 17l7.5-3.5" /></Svg>
);

export const CloseIcon = (p: IconProps) => (
  <Svg {...p}><path d="M18 6 6 18M6 6l12 12" /></Svg>
);

export const ChevronIcon = ({ open, size = 16 }: { open: boolean; size?: number }) => (
  <Svg size={size} className={`text-muted transition-transform ${open ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></Svg>
);

export const ChevronLeftIcon = (p: IconProps) => (
  <Svg {...p}><path d="m14 6-6 6 6 6" /></Svg>
);

export const ChevronRightIcon = (p: IconProps) => (
  <Svg {...p}><path d="m10 6 6 6-6 6" /></Svg>
);

export const PauseIcon = (p: IconProps) => (
  <Svg {...p}><path d="M9 5v14M15 5v14" /></Svg>
);

export const PlayIcon = ({ size = 16, className = '' }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={`flex-none ${className}`.trim()}>
    <path d="M7 4.5v15l13-7.5-13-7.5z" />
  </svg>
);

export const PencilIcon = (p: IconProps) => (
  <Svg {...p}><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" /></Svg>
);

export const TrashIcon = (p: IconProps) => (
  <Svg {...p}><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></Svg>
);

export const PlusIcon = (p: IconProps) => (
  <Svg {...p}><path d="M12 5v14M5 12h14" /></Svg>
);

export function SourceKindIcon({ kind, size = 17 }: { kind: SourceKind; size?: number }) {
  if (kind === 'huggingface') {
    return <Svg size={size}><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" /></Svg>;
  }
  if (kind === 'git_releases') {
    return <Svg size={size}><path d="M3 12V4h8l9 9-8 8-9-9z" /><circle cx="8" cy="9" r="1.6" /></Svg>;
  }
  if (kind === 'docker_tags') {
    return <Svg size={size}><path d="M12 3 4 7v10l8 4 8-4V7l-8-4z" /><path d="M4 7l8 4 8-4M12 11v10" /></Svg>;
  }
  return <Svg size={size}><path d="M5 11a8 8 0 0 1 8 8M5 4a15 15 0 0 1 15 15" /><circle cx="5.5" cy="18.5" r="1.4" fill="currentColor" /></Svg>;
}

const CAT_DOTS = ['bg-accent', 'bg-success', 'bg-warning', 'bg-info', 'bg-merged', 'bg-muted'] as const;

/** Maps any category slug deterministically to a Mallard palette dot token. */
export function categoryDotClass(categoryId: string | null): string {
  if (!categoryId) return 'bg-muted';
  let hash = 0;
  for (let i = 0; i < categoryId.length; i++) hash = (hash * 31 + categoryId.charCodeAt(i)) >>> 0;
  return CAT_DOTS[hash % CAT_DOTS.length]!;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

const AGE_UNITS: ReadonlyArray<readonly [number, string]> = [
  [86_400_000, 'd'],
  [3_600_000, 'h'],
  [60_000, 'm'],
];

export function formatRelativeAge(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const elapsed = Date.now() - Date.parse(iso);
  if (!Number.isFinite(elapsed)) return '—';
  for (const [ms, unit] of AGE_UNITS) {
    if (elapsed >= ms) return `${Math.floor(elapsed / ms)}${unit} ago`;
  }
  return 'just now';
}
