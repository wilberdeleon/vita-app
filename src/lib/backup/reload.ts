/**
 * After a restore, every provider must read the records again from nothing:
 * the ones mounted hold the old ones. The root layout keys the whole tree on
 * this number, so changing it mounts everything afresh.
 */

import { useSyncExternalStore } from 'react';

let generation = 0;
const listeners = new Set<() => void>();

export function reloadEverything() {
  generation += 1;
  listeners.forEach((listener) => listener());
}

export function useDataGeneration(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => generation,
  );
}
