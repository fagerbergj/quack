import { useCallback, useEffect, useRef, useState, type DependencyList } from 'react';

export type Loaded<T> = { data: T; error: string; reload: () => void };

const sameDeps = (a: DependencyList, b: DependencyList) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

/** The one way a component reads the API: it reloads when `deps` change or on `reload`, the newest load wins, an answer to an older one is dropped, and a success clears an earlier error. */
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList, initial: T): Loaded<T> {
  const [state, setState] = useState({ data: initial, error: '' });
  const [prev, setPrev] = useState({ deps, seq: 0 });
  if (!sameDeps(prev.deps, deps)) setPrev({ deps, seq: prev.seq + 1 });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const latest = useRef(-1);
  const { seq } = prev;
  useEffect(() => {
    latest.current = seq;
    loadRef.current().then(
      (data) => latest.current === seq && setState({ data, error: '' }),
      (e: unknown) => latest.current === seq && setState((s) => ({ ...s, error: e instanceof Error ? e.message : String(e) })),
    );
    return () => {
      latest.current = -1;
    };
  }, [seq]);
  return { ...state, reload: useCallback(() => setPrev((p) => ({ deps: p.deps, seq: p.seq + 1 })), []) };
}
