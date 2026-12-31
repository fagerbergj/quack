import { useCallback, useEffect, useState } from 'react';
import type { FilterValues } from './SearchFilter.tsx';

const STORAGE_PREFIX = 'quack:filters:';

function cleanValues(raw: Record<string, unknown>, keySet: ReadonlySet<string>): FilterValues {
  const clean: FilterValues = {};
  for (const [k, v] of Object.entries(raw)) {
    if (keySet.has(k) && typeof v === 'string' && v) clean[k] = v;
  }
  return clean;
}

function splitHash(hash: string): { path: string; qs: string } {
  const qIdx = hash.indexOf('?');
  return qIdx === -1 ? { path: hash, qs: '' } : { path: hash.slice(0, qIdx), qs: hash.slice(qIdx + 1) };
}

function isRouteHash(hash: string, route: string): boolean {
  const { path } = splitHash(hash);
  return path === `#/${route}` || path === `#/${route}/`;
}

export function parseRouteParams(hash: string, route: string, keys: readonly string[]): {
  onRoute: boolean;
  hasAnyOwned: boolean;
  values: FilterValues;
  text: string;
} {
  if (!isRouteHash(hash, route)) return { onRoute: false, hasAnyOwned: false, values: {}, text: '' };
  const { qs } = splitHash(hash);
  if (!qs) return { onRoute: true, hasAnyOwned: false, values: {}, text: '' };
  const params = new URLSearchParams(qs);
  const values: FilterValues = {};
  let hasAnyOwned = false;
  for (const k of keys) {
    const v = params.get(k);
    if (v) {
      values[k] = v;
      hasAnyOwned = true;
    }
  }
  const text = params.get('q') ?? '';
  if (text) hasAnyOwned = true;
  return { onRoute: true, hasAnyOwned, values, text };
}

export function mergeRouteHash(hash: string, route: string, keys: readonly string[], values: FilterValues, text: string): string {
  const { path, qs } = isRouteHash(hash, route) ? splitHash(hash) : { path: `#/${route}`, qs: '' };
  const params = new URLSearchParams(qs);
  for (const k of keys) {
    if (values[k]) params.set(k, values[k]!);
    else params.delete(k);
  }
  const trimmed = text.trim();
  if (trimmed) params.set('q', trimmed);
  else params.delete('q');
  const nextQs = params.toString();
  const basePath = path.endsWith('/') && path.length > 2 ? path.slice(0, -1) : path;
  return nextQs ? `${basePath}?${nextQs}` : basePath;
}

function readStored(route: string, keySet: ReadonlySet<string>): { values: FilterValues; text: string } {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${route}`);
    if (!raw) return { values: {}, text: '' };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { values: {}, text: '' };
    const obj = parsed as Record<string, unknown>;
    return { values: cleanValues(obj, keySet), text: typeof obj.q === 'string' ? obj.q : '' };
  } catch {
    return { values: {}, text: '' };
  }
}

function writeStored(route: string, keySet: ReadonlySet<string>, values: FilterValues, text: string) {
  try {
    const clean = cleanValues(values, keySet);
    const trimmed = text.trim();
    const payload = trimmed ? { ...clean, q: trimmed } : clean;
    if (Object.keys(payload).length) localStorage.setItem(`${STORAGE_PREFIX}${route}`, JSON.stringify(payload));
    else localStorage.removeItem(`${STORAGE_PREFIX}${route}`);
  } catch {
    // Storage may be unavailable in private browsing or constrained environments.
  }
}

function syncRouteUrl(route: string, keys: readonly string[], keySet: ReadonlySet<string>, values: FilterValues, text: string) {
  writeStored(route, keySet, values, text);
  if (!isRouteHash(location.hash, route)) return;
  const next = mergeRouteHash(location.hash, route, keys, values, text);
  if (location.hash !== next) history.replaceState(null, '', next);
}

/** Route href carrying any durable stored filters so back links restore the exact filtered view. */
export function routeHref(route: string, keys: readonly string[]): string {
  const keySet = new Set(keys);
  const { values, text } = readStored(route, keySet);
  return mergeRouteHash(`#/${route}`, route, keys, values, text);
}

/**
 * URL-synced, durable filter + search state for list pages.
 * Reads explicit URL query params first, falls back to localStorage when returning from a detail view,
 * and keeps the active route hash updated via `history.replaceState` without clobbering unrelated params (e.g. `tab`).
 */
export function useUrlFilters(route: string, keys: readonly string[]) {
  const [state, setState] = useState<{ values: FilterValues; text: string }>(() => {
    const keySet = new Set(keys);
    const fromUrl = parseRouteParams(location.hash, route, keys);
    if (fromUrl.hasAnyOwned) {
      writeStored(route, keySet, fromUrl.values, fromUrl.text);
      return { values: fromUrl.values, text: fromUrl.text };
    }
    const stored = readStored(route, keySet);
    if (fromUrl.onRoute && (Object.keys(stored.values).length || stored.text)) {
      const next = mergeRouteHash(location.hash, route, keys, stored.values, stored.text);
      if (location.hash !== next) history.replaceState(null, '', next);
    }
    return stored;
  });

  useEffect(() => {
    const keySet = new Set(keys);
    const onHash = () => {
      const fromUrl = parseRouteParams(location.hash, route, keys);
      if (!fromUrl.onRoute || !fromUrl.hasAnyOwned) return;
      writeStored(route, keySet, fromUrl.values, fromUrl.text);
      setState({ values: fromUrl.values, text: fromUrl.text });
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, [route, keys]);

  const setValues = useCallback((next: FilterValues) => {
    const keySet = new Set(keys);
    setState((prev) => {
      syncRouteUrl(route, keys, keySet, next, prev.text);
      return { ...prev, values: next };
    });
  }, [route, keys]);

  const setText = useCallback((nextText: string) => {
    const keySet = new Set(keys);
    setState((prev) => {
      syncRouteUrl(route, keys, keySet, prev.values, nextText);
      return { ...prev, text: nextText };
    });
  }, [route, keys]);

  return { values: state.values, text: state.text, setValues, setText };
}
