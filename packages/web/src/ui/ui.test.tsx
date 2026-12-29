import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Design } from '../Design.tsx';
import { ActionMenu, Badge, Button, DisclosureCard, EmptyState, FilterButton, FilterChip, IconTile, ListCard, MenuDivider, MenuItem, Meter, SearchBar, Segmented, StatusStrip, Switch, TabBar, ToggleChip, UndoBanner } from './index.ts';

afterEach(() => {
  delete document.documentElement.dataset.theme;
});

describe('ui primitives', () => {
  test('ActionMenu opens, invokes MenuItem, and closes', () => {
    const onDelete = vi.fn();
    render(
      <ActionMenu label="Row actions">
        <MenuItem href="#/settings">Settings</MenuItem>
        <MenuDivider />
        <MenuItem tone="danger" onSelect={onDelete}>Delete</MenuItem>
      </ActionMenu>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveAttribute('href', '#/settings');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  test('ActionMenu skips disabled items when focusing on open', () => {
    render(
      <ActionMenu label="Item actions">
        <MenuItem disabled onSelect={() => {}}>Busy</MenuItem>
        <MenuItem disabled href="#/blocked">Blocked link</MenuItem>
        <MenuItem onSelect={() => {}}>Active</MenuItem>
      </ActionMenu>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Item actions' }));
    expect(screen.getByRole('menuitem', { name: 'Active' })).toHaveFocus();
    expect(screen.getByRole('menuitem', { name: 'Blocked link' })).not.toHaveAttribute('href');
  });

  test('Segmented, ToggleChip, Meter, Badge, EmptyState, and UndoBanner preserve a11y semantics', () => {
    const onChange = vi.fn();
    const onToggle = vi.fn();
    const onUndo = vi.fn();
    render(
      <>
        <Segmented label="Mode" value="a" options={[['a', 'Alpha'], ['b', 'Beta']]} onChange={onChange} />
        <ToggleChip active={false} onToggle={onToggle}>Filter</ToggleChip>
        <Meter label="Budget" value={150} max={100} tone="warning" detail="100%" />
        <Badge tone="merged" shape="tag">merged</Badge>
        <EmptyState title="Nothing here" detail="Add one." action={<Button variant="primary">Create</Button>} />
        <UndoBanner message="Deleted item" onUndo={onUndo} />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(onChange).toHaveBeenCalledWith('b');
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('progressbar', { name: 'Budget' })).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  test('Segmented forwards disabled to option buttons and Switch expands mobile touch hit target', () => {
    const onSeg = vi.fn();
    const onSwitch = vi.fn();
    render(
      <>
        <Segmented label="Locked mode" value="auto" options={[['auto', 'Auto'], ['ask', 'Ask']]} disabled onChange={onSeg} />
        <Switch label="Enable alerts" checked={false} onChange={onSwitch} />
      </>,
    );
    const autoBtn = screen.getByRole('button', { name: 'Auto' });
    const askBtn = screen.getByRole('button', { name: 'Ask' });
    expect(autoBtn).toBeDisabled();
    expect(askBtn).toBeDisabled();
    fireEvent.click(askBtn);
    expect(onSeg).not.toHaveBeenCalled();

    const toggle = screen.getByRole('switch', { name: 'Enable alerts' });
    expect(toggle.className).toContain('after:-inset-2.5');
    expect(toggle.className).toContain('sm:after:inset-0');
    fireEvent.click(toggle);
    expect(onSwitch).toHaveBeenCalledWith(true);

    const { container } = render(
      <ListCard>
        <li>
          <Switch label="Row toggle" checked onChange={onSwitch} />
          <span>Row label</span>
        </li>
      </ListCard>,
    );
    const listClass = container.querySelector('ul')!.className;
    for (const edge of ['first-child', 'last-child'] as const) {
      const radius = edge === 'first-child' ? 'rounded-t-[22px]' : 'rounded-b-[22px]';
      for (const tag of ['a', 'button'] as const) {
        expect(listClass).toContain(`[&>li:${edge}>${tag}:only-child]:${radius}`);
        expect(listClass).not.toContain(`[&>li:${edge}>${tag}]:${radius}`);
      }
    }
  });

  test('TabBar supports keyboard navigation and FilterButton / FilterChip manage filter state', () => {
    const onTab = vi.fn();
    const onToggleFilter = vi.fn();
    const onRemove = vi.fn();
    render(
      <>
        <TabBar
          label="Views"
          value="first"
          options={[['first', 'First'], ['second', 'Second'], ['third', 'Third']]}
          onChange={onTab}
          trailing={<FilterButton open={false} activeCount={2} onToggle={onToggleFilter} label="Filter view" />}
        />
        <FilterChip label="Status: Open" onRemove={onRemove} />
      </>,
    );
    const first = screen.getByRole('tab', { name: 'First' });
    const second = screen.getByRole('tab', { name: 'Second' });
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(second).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(onTab).toHaveBeenCalledWith('second');
    fireEvent.keyDown(first, { key: 'End' });
    expect(onTab).toHaveBeenLastCalledWith('third');
    fireEvent.click(screen.getByRole('button', { name: 'Filter view (2 active)' }));
    expect(onToggleFilter).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status: Open' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  test('IconTile, StatusStrip, DisclosureCard, and SearchBar preserve semantics and icon-only submit', () => {
    const onRefresh = vi.fn();
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    const onClear = vi.fn();
    render(
      <>
        <IconTile tone="info" title="REST">REST</IconTile>
        <StatusStrip tone="warning" message="2 items stale" actionLabel="Refresh" onAction={onRefresh} />
        <DisclosureCard title="Agreement" subtitle="How often AI matches you" meta="81%">
          <p>Hidden details</p>
        </DisclosureCard>
        <form onSubmit={onSubmit}>
          <SearchBar label="Search items" value="hello" onChange={() => {}} onClear={onClear} submitMode />
        </form>
      </>,
    );
    expect(screen.getByTitle('REST')).toHaveTextContent('REST');
    expect(screen.getByRole('status')).toHaveTextContent('2 items stale');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    const toggle = screen.getByRole('button', { name: /Agreement/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Hidden details')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Hidden details')).toBeInTheDocument();

    // Icon-only submit button has accessible label "Search" and zero visible text.
    const submitBtn = screen.getByRole('button', { name: 'Search' });
    expect(submitBtn.textContent?.trim()).toBe('');
    fireEvent.click(submitBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  test('Design specimen renders all primitives and switches theme preview', () => {
    render(<Design />);
    expect(screen.getByRole('heading', { name: 'Design specimen' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Specimen actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Run check' }));
    expect(screen.getByText('Last action: Menu: Run')).toBeInTheDocument();
  });
});
