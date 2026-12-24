import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { Shell } from './Shell.tsx';
import { useHarness } from './test-harness.ts';

useHarness(() => ({}));

const more = () => screen.getByText('More', { selector: 'summary' }).closest('details')!;

test('More opens when navigating to a rest route and can still be collapsed', async () => {
  const { rerender } = render(<Shell route="home"><div /></Shell>);
  expect(more().open).toBe(false);

  rerender(<Shell route="settings"><div /></Shell>);
  expect(more().open).toBe(true);

  await userEvent.click(more().querySelector('summary')!);
  expect(more().open).toBe(false);

  // Re-rendering on the same rest route keeps the user's collapsed choice.
  rerender(<Shell route="settings"><div /></Shell>);
  expect(more().open).toBe(false);

  // Leaving and returning to a rest route opens it again.
  rerender(<Shell route="home"><div /></Shell>);
  expect(more().open).toBe(false);
  rerender(<Shell route="settings"><div /></Shell>);
  expect(more().open).toBe(true);
});

test('deep-linking to extensions maps to Settings without duplicating Extensions in More', () => {
  render(<Shell route="extensions"><div /></Shell>);
  expect(more().open).toBe(true);
  expect(screen.queryByRole('link', { name: 'Extensions' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
});

test('bare hides the mobile bottom nav and reclaims bottom height while keeping desktop sidebar intact', () => {
  const { rerender } = render(<Shell route="sessions"><div /></Shell>);
  const mobileNav = () => screen.getAllByRole('navigation', { name: 'Main' }).find((el) => el.className.includes('lg:hidden'))!;
  const container = () => screen.getByRole('main').parentElement!;
  const desktopAside = () => document.querySelector('aside')!;

  expect(mobileNav().className).toContain('grid');
  expect(mobileNav().className).not.toContain(' hidden ');
  expect(container().className).toContain('bottom-[calc(48px+var(--safe-b))]');
  expect(desktopAside().className).toContain('lg:flex');

  rerender(<Shell route="sessions" bare><div /></Shell>);
  expect(mobileNav().className).toContain('hidden');
  expect(mobileNav().className).not.toContain('grid');
  expect(container().className).toContain('bottom-0');
  expect(container().className).not.toContain('bottom-[calc(48px+var(--safe-b))]');
  expect(desktopAside().className).toContain('lg:flex');
});
