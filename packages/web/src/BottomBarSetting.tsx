import { useId, useState } from 'react';
import { MAX_PICKS, PAGES, saveBar, storedBar } from './bottomBar.ts';
import { IconButton, ListCard, Section, Switch } from './ui/index.ts';

const ROW = 'flex min-h-12 items-center gap-2 px-3.5 py-1.5 sm:px-4';
const FIXED = 'flex min-h-12 items-center justify-between gap-3 px-3.5 py-2 text-[14px] text-muted sm:px-4';

export function BottomBarSetting() {
  const baseId = useId();
  const [picked, setPicked] = useState(storedBar);
  const set = (next: string[]) => {
    setPicked(next);
    saveBar(next);
  };
  const shift = (i: number, by: number) => {
    const next = [...picked];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    set(next);
  };
  const label = (route: string) => PAGES.find((p) => p.route === route)!.label;
  const full = picked.length >= MAX_PICKS;
  return (
    <Section title="Navigation" action={<span className="text-xs tabular-nums text-muted">{picked.length}/{MAX_PICKS} pinned</span>}>
      <ListCard>
        <li className={FIXED}><span>Home</span><span className="text-xs">Always first</span></li>
        {picked.map((route, i) => {
          const id = `${baseId}-${route}`;
          const name = label(route);
          return (
            <li key={route} className={ROW}>
              <label htmlFor={id} className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center text-[14px] font-medium text-ink sm:min-h-9">
                {name}
              </label>
              <div className="flex flex-none items-center gap-0.5">
                <IconButton size="sm" label={`Move ${name} up`} disabled={i === 0} onClick={() => shift(i, -1)}>↑</IconButton>
                <IconButton size="sm" label={`Move ${name} down`} disabled={i === picked.length - 1} onClick={() => shift(i, 1)}>↓</IconButton>
              </div>
              <Switch id={id} checked onChange={() => set(picked.filter((r) => r !== route))} />
            </li>
          );
        })}
        {PAGES.filter((p) => !picked.includes(p.route)).map((p) => {
          const id = `${baseId}-${p.route}`;
          return (
            <li key={p.route} className={ROW}>
              <label htmlFor={id} className={`flex min-h-11 min-w-0 flex-1 items-center text-[14px] font-medium sm:min-h-9 ${full ? 'cursor-default text-muted' : 'cursor-pointer text-ink'}`}>
                {p.label}
              </label>
              <Switch id={id} checked={false} disabled={full} onChange={() => set([...picked, p.route])} />
            </li>
          );
        })}
        <li className={FIXED}><span>More</span><span className="text-xs">Always last</span></li>
      </ListCard>
    </Section>
  );
}
