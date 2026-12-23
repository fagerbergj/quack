import { EXTENSIONS } from './extensions/index.ts';
import { CORE, useBar, type Item } from './bottomBar.ts';
import { GROUPS, Icon, VersionLink } from './Shell.tsx';
import { ListCard, PageHeader, Section } from './ui/index.ts';

const NAVS = EXTENSIONS.flatMap((e) => e.nav ?? []);

function Line({ status }: { status: NonNullable<(typeof NAVS)[number]['status']> }) {
  const s = status();
  return s ? <span className={`text-xs ${s.warn ? 'text-warning' : 'text-muted'}`}>{s.text}</span> : null;
}

function NavGroup({ title, items }: { title: string; items: Item[] }) {
  if (!items.length) return null;
  return (
    <Section title={title}>
      <ListCard>
        {items.map((n) => {
          const nav = NAVS.find((x) => x.route === n.route);
          return (
            <li key={n.route}>
              <a href={n.href} className="focus-ring flex min-h-12 items-center gap-3 px-3.5 py-2.5 text-ink no-underline hover:bg-soft">
                <span className={`grid size-8 flex-none place-items-center rounded-lg ${nav?.tint ?? 'bg-soft text-ink-2'}`}>
                  <Icon route={n.route} />
                </span>
                <span className="min-w-0 flex-1 text-[14.5px] font-medium">{n.label}</span>
                {nav?.status && <Line status={nav.status} />}
                <span aria-hidden="true" className="text-muted">›</span>
              </a>
            </li>
          );
        })}
      </ListCard>
    </Section>
  );
}

// One row per nav entry not already pinned to the bottom bar, grouped into Apps and System.
export function More() {
  const bar = useBar();
  const visible = (list: Item[]) => list.filter((n) => !bar.includes(n.route));
  const apps = visible([...CORE, ...(GROUPS.find((g) => g.title === 'Apps')?.items ?? [])]);
  const system = visible(GROUPS.find((g) => g.title === 'Settings')?.items ?? []);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-3 py-4 lg:py-8">
      <PageHeader title="More" desktopOnlyTitle />
      <NavGroup title="Apps" items={apps} />
      <NavGroup title="System" items={system} />
      <VersionLink className="block px-1 font-mono text-[11px] text-muted no-underline lg:hidden" />
    </div>
  );
}
