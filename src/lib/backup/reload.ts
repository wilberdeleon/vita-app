/**
 * After a restore or a deletion, every provider must read the records again from nothing:
 * the ones mounted hold the old ones. The root layout keys the whole tree on
 * this number, so changing it mounts everything afresh.
 */

import { useSyncExternalStore } from 'react';
import { deletionState, isRestoreUnresolved, subscribeUnresolved, type DeletionState } from '../daily/writeGate';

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

/** True while a restore is unresolved: the app shows only the recovery screen (see `daily/writeGate.ts`). */
export function useRestoreUnresolved(): boolean {
  return useSyncExternalStore(subscribeUnresolved, isRestoreUnresolved);
}

/** Not `null` while everything is being deleted, or that is unfinished: the app shows only that screen. */
export function useDeletionState(): DeletionState {
  return useSyncExternalStore(subscribeUnresolved, deletionState);
}
