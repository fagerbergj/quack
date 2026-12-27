import { describe, expect, test } from 'vitest';
import { formatDuration, relativeTime } from './format.ts';

describe('formatDuration boundaries', () => {
  test.each([
    [null, '—'],
    [0, '0ms'],
    [420, '420ms'],
    [999.6, '1.0s'],
    [2450, '2.5s'],
    [9960, '10s'],
    [59_600, '1m'],
    [119_500, '2m'],
    [179_600, '3m'],
    [125_000, '2m 5s'],
  ] as const)('formats %s as %s', (input, expected) => {
    expect(formatDuration(input)).toBe(expected);
  });
});

describe('relativeTime boundaries', () => {
  const now = Date.parse('2026-06-01T12:00:00.000Z');
  test.each([
    [null, 'never'],
    [now - 59_000, 'just now'],
    [now - 60_000, '1m ago'],
    [now - 3599_000, '59m ago'],
    [now - 3600_000, '1h ago'],
    [now - 86_399_000, '23h ago'],
    [now - 86_400_000, '1d ago'],
    [now + 125_000, 'in 2m'],
  ] as const)('formats offset %s as %s', (input, expected) => {
    expect(relativeTime(input, now)).toBe(expected);
  });
});
