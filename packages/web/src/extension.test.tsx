import { Suspense } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { chunkNavigation, isChunkLoadError, lazyPick, recoverStaleChunk } from './extension.ts';

const chunkError = () => new Error('Failed to fetch dynamically imported module: https://quack.example/v1/assets/More-VVSD28Jy.js');

test('isChunkLoadError recognises the browsers\' chunk fetch failures and nothing else', () => {
  expect(isChunkLoadError(chunkError())).toBe(true);
  expect(isChunkLoadError(new Error('error loading dynamically imported module: https://quack.example/assets/More-abc.js'))).toBe(true);
  expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
  expect(isChunkLoadError(new Error('boom'))).toBe(false);
  expect(isChunkLoadError('Failed to fetch dynamically imported module')).toBe(false);
  expect(isChunkLoadError(undefined)).toBe(false);
});

test('recoverStaleChunk reloads once, then leaves a just-reloaded failure to surface', () => {
  const reload = vi.spyOn(chunkNavigation, 'reload').mockImplementation(() => {});
  expect(recoverStaleChunk(chunkError())).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
  expect(recoverStaleChunk(chunkError())).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
});

test('recoverStaleChunk ignores errors that are not a missing chunk', () => {
  const reload = vi.spyOn(chunkNavigation, 'reload').mockImplementation(() => {});
  expect(recoverStaleChunk(new Error('boom'))).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

test('a lazy chunk a deploy renamed reloads instead of crashing the page', async () => {
  const reload = vi.spyOn(chunkNavigation, 'reload').mockImplementation(() => {});
  const Lazy = lazyPick(() => Promise.reject(chunkError()), 'Thing');
  render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(screen.getByText('loading')).toBeInTheDocument();
});