import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Design } from '../Design.tsx';
import { ActionMenu, Badge, Button, EmptyState, FilterButton, FilterChip, MenuDivider, MenuItem, Meter, Segmented, TabBar, ToggleChip, UndoBanner } from './index.ts';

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
