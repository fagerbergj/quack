import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { forgetVersion } from './api.ts';
import { signInStuck } from './auth.ts';
import { forgetContent } from './useContent.tsx';

// findBy* waits out the 1 s default while lazy diagram chains still transform under parallel workers.
configure({ asyncUtilTimeout: 5000 });

// Vitest globals are off, so RTL does not register its own cleanup. Reset shared module caches so non-isolated workers never leak state.
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  location.hash = '';
  forgetVersion();
  forgetContent();
  signInStuck.forget();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// jsdom has no ResizeObserver; React Flow observes its pane and nodes with one.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
