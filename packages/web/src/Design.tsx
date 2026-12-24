import { useState } from 'react';
import { MoreIcon } from './MoreIcon.tsx';
import {
  ActionMenu,
  BackLink,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  FilterButton,
  FilterChip,
  IconButton,
  ListCard,
  MenuDivider,
  MenuItem,
  Meter,
  PageHeader,
  Section,
  Segmented,
  Select,
  TabBar,
  Textarea,
  ToggleChip,
  UndoBanner,
  type BadgeTone,
  type ButtonSize,
  type ButtonVariant,
  type MeterTone,
} from './ui/index.ts';

type ThemeMode = 'system' | 'light' | 'dark';

const BUTTON_VARIANTS: readonly ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger'];
const BUTTON_SIZES: readonly ButtonSize[] = ['md', 'sm'];
const BADGES: readonly BadgeTone[] = ['neutral', 'accent', 'info', 'success', 'warning', 'danger', 'merged'];
const METERS: ReadonlyArray<{ tone: MeterTone; label: string; value: number; detail: string }> = [
  { tone: 'accent', label: 'Daily budget', value: 42, detail: '42%' },
  { tone: 'info', label: 'Queue depth', value: 65, detail: '13 / 20' },
  { tone: 'success', label: 'Pass rate', value: 94, detail: '94%' },
  { tone: 'warning', label: 'Context window', value: 82, detail: '82%' },
  { tone: 'danger', label: 'Error threshold', value: 96, detail: '96%' },
];

function applyPreviewTheme(mode: ThemeMode) {
  if (mode === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
}

/** Dev-only specimen sheet at `#/design` showing every `src/ui/` primitive across Mallard tokens. */
export function Design() {
  const [theme, setTheme] = useState<ThemeMode>(() => (document.documentElement.dataset.theme as ThemeMode | undefined) ?? 'system');
  const [density, setDensity] = useState<'cozy' | 'compact'>('cozy');
  const [tab, setTab] = useState<'primary' | 'secondary' | 'third'>('primary');
  const [filterOpen, setFilterOpen] = useState(false);
  const [flagged, setFlagged] = useState(true);
  const [lastAction, setLastAction] = useState('None');
  const [note, setNote] = useState('');

  const pickTheme = (next: ThemeMode) => {
    setTheme(next);
    applyPreviewTheme(next);
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-4 pb-16 lg:py-8">
      <PageHeader
        title="Design specimen"
        lead="Mallard tokens & shared primitives in packages/web/src/ui/"
        back={{ label: 'Home', href: '#/' }}
        actions={
          <Segmented
            label="Theme preview"
            value={theme}
            options={[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]}
            onChange={pickTheme}
          />
        }
      />

      <Section title="Buttons & actions">
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {BUTTON_VARIANTS.map((v) => (
              <Button key={v} variant={v} onClick={() => setLastAction(v)}>{v[0]!.toUpperCase() + v.slice(1)}</Button>
            ))}
            <Button variant="primary" disabled>Disabled</Button>
            {BUTTON_SIZES.map((s) => (
              <Button key={s} size={s} onClick={() => setLastAction(`size:${s}`)}>Size {s}</Button>
            ))}
            <IconButton label="Standalone icon action" onClick={() => setLastAction('Icon')}>
              <MoreIcon />
            </IconButton>
            <ActionMenu label="Specimen actions">
              <MenuItem onSelect={() => setLastAction('Menu: Run')}>Run check</MenuItem>
              <MenuItem href="#/settings">Open settings</MenuItem>
              <MenuDivider />
              <MenuItem tone="danger" onSelect={() => setLastAction('Menu: Delete')}>Delete item</MenuItem>
            </ActionMenu>
          </div>
          <div className="flex items-center justify-between gap-2">
            <BackLink label="Back to list" onClick={() => setLastAction('Back')} />
            <p className="m-0 text-xs text-muted">Last action: {lastAction}</p>
          </div>
        </Card>
      </Section>

      <Section title="Badges">
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {BADGES.map((tone) => <Badge key={tone} tone={tone}>{tone}</Badge>)}
          </div>
          <div className="flex flex-wrap gap-2">
            {BADGES.map((tone) => <Badge key={tone} tone={tone} shape="tag">{tone}</Badge>)}
          </div>
        </Card>
      </Section>

      <Section title="Tabs, filters & chips">
        <Card className="flex flex-col gap-3">
          <TabBar
            label="Specimen tabs"
            value={tab}
            options={[['primary', 'Primary'], ['secondary', 'Secondary'], ['third', 'Third']]}
            onChange={setTab}
            trailing={<FilterButton open={filterOpen} activeCount={flagged ? 1 : 0} onToggle={() => setFilterOpen((v) => !v)} />}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Segmented label="Density" value={density} options={[['cozy', 'Cozy'], ['compact', 'Compact']]} onChange={setDensity} />
            <ToggleChip active={flagged} onToggle={() => setFlagged((v) => !v)}>Only failing</ToggleChip>
            {flagged && <FilterChip label="Only failing" onRemove={() => setFlagged(false)} />}
          </div>
        </Card>
      </Section>

      <Section title="Fields">
        <Card className="grid gap-3 sm:grid-cols-2">
          <Field label="Run name" placeholder="judge-candidate" hint="Defaults to track name" />
          <Select label="Track" defaultValue="judge">
            <option value="judge">Judge</option>
            <option value="agent">Agent</option>
          </Select>
          <Textarea
            label="Notes"
            wrapperClassName="sm:col-span-2"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Auto-grows with .field-grow"
          />
        </Card>
      </Section>

      <Section title="Meters">
        <Card className="flex flex-col gap-3">
          {METERS.map((m) => <Meter key={m.tone} {...m} />)}
        </Card>
      </Section>

      <Section title="List card">
        <ListCard>
          <li className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-soft/70">
            <div className="min-w-0">
              <div className="truncate text-[14.5px] font-semibold text-ink">judge-core</div>
              <div className="text-[12.5px] text-muted">clef + model-a · 120ms · $0.01</div>
            </div>
            <Badge tone="success">100%</Badge>
          </li>
          <li className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-soft/70">
            <div className="min-w-0">
              <div className="truncate text-[14.5px] font-semibold text-ink">reviewer-core</div>
              <div className="text-[12.5px] text-muted">model-a · 30s · $0.12</div>
            </div>
            <Badge tone="warning">80%</Badge>
          </li>
        </ListCard>
      </Section>

      <Section title="Feedback">
        <div className="flex flex-col gap-3">
          <EmptyState title="No runs yet." detail="Launch a suite or capture a session to start tracking regressions." action={<Button variant="primary">New run</Button>} />
          <UndoBanner inline autoFocus={false} message="Deleted Weekly plan" onUndo={() => setLastAction('Undo')} />
        </div>
      </Section>
    </div>
  );
}
