import { useState } from 'react';
import { BottomBarSetting } from './BottomBarSetting.tsx';
import { ModelSetting } from './ModelSetting.tsx';
import { NotificationsSetting } from './NotificationsSetting.tsx';
import { PermissionsSetting } from './PermissionsSetting.tsx';
import { storedTheme, THEME_KEY } from './Shell.tsx';
import { Card, PageHeader } from './ui/index.ts';
import { shortCommit, useVersion } from './useVersion.ts';

const CHOICES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

// System removes both the stored choice and data-theme, so color-scheme falls back to the OS.
function applyTheme(choice: string) {
  const root = document.documentElement;
  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Private mode or blocked storage: the choice just won't persist.
  }
  if (choice === 'system') delete root.dataset.theme;
  else root.dataset.theme = choice;
}

function About() {
  const v = useVersion();
  if (!v) return null;
  return (
    <Card as="section" aria-labelledby="about" className="p-4">
      <h2 id="about" className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">About</h2>
      <p className="m-0 mt-2 text-[14.5px] text-ink tabular-nums">
        {v.commit ? (
          <>quack v1 · <a href={`https://github.com/fagerbergj/quack/commit/${v.commit}`} className="font-mono text-accent">{shortCommit(v.commit)}</a></>
        ) : 'quack v1 · development build'}
      </p>
      {v.builtAt && <p className="m-0 mt-1 text-[12.5px] text-muted tabular-nums">Built {new Date(v.builtAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</p>}
    </Card>
  );
}

export function Settings() {
  const [choice, setChoice] = useState(() => storedTheme() ?? 'system');
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 px-3 py-4 lg:py-8">
      <PageHeader title="Settings" desktopOnlyTitle />
      <fieldset className="m-0 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3 shadow-card">
        <legend className="float-left text-xs font-semibold tracking-wider text-muted uppercase">Appearance</legend>
        <div className="inline-flex items-center gap-0.5 rounded-[11px] border border-line bg-soft p-[3px]">
          {CHOICES.map((c) => {
            const active = choice === c.value;
            return (
              <label
                key={c.value}
                className={`focus-within:ring-2 focus-within:ring-link relative flex min-h-9 cursor-pointer items-center justify-center rounded-[8px] px-3 py-1 text-[13px] transition sm:min-h-[28px] ${active ? 'bg-surface font-semibold text-ink shadow-thumb' : 'font-medium text-ink-2 hover:text-ink'}`}
              >
                <input
                  type="radio"
                  name="theme"
                  value={c.value}
                  checked={active}
                  onChange={() => {
                    applyTheme(c.value);
                    setChoice(c.value);
                  }}
                  className="sr-only"
                />
                {c.label}
              </label>
            );
          })}
        </div>
      </fieldset>
      <ModelSetting />
      <PermissionsSetting />
      <NotificationsSetting />
      <BottomBarSetting />
      <About />
    </div>
  );
}
