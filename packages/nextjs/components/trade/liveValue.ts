import { useSyncExternalStore } from "react";

/**
 * A value that changes many times a second (an amount under a moving ruler) read by a component far away (the
 * sentence's pill), without re-rendering what sits between them: the writer calls `set`, and only the components that
 * read it with `useLiveValue` re-render.
 */
export type LiveValue<T> = {
  get: () => T;
  set: (value: T) => void;
  subscribe: (onChange: () => void) => () => void;
};

export const createLiveValue = <T>(initial: T): LiveValue<T> => {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: next => {
      if (Object.is(next, value)) return;
      value = next;
      listeners.forEach(fn => fn());
    },
    subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
};

export const useLiveValue = <T>(store: LiveValue<T>) => useSyncExternalStore(store.subscribe, store.get, store.get);
