/**
 * Whether anything VITA backs up may change right now.
 *
 * A restore replaces every stored value and photo at once, and until it is
 * settled its journal can still put the previous ones back. A change saved in
 * that window would be replaced without anyone knowing, so two things close
 * the gate:
 *
 * - **A restore running.** First new coordinated tasks are refused and the ones
 *   already admitted finish (`exclusive` in `safeList.ts`); then every other
 *   write is refused too, and any already started finishes, before the restore
 *   touches anything.
 * - **A restore left unresolved**: its journal still decides what the records
 *   should be. The gate stays closed until the journal is settled, across
 *   launches if need be; the app shows only the recovery screen meanwhile.
 *
 * Every write to backed-up storage goes through `guardWrite`: `writeJson` and
 * `removeKey` in `storage.ts`, and the photo files.
 */

/** A change that was turned down before anything was written. The message is for the person. */
export class RefusedError extends Error {}

const RESTORING = 'VITA is restoring a backup. Nothing was changed; try again in a moment.';
const UNRESOLVED = "VITA hasn't finished a restore yet, so nothing can change until it has. Nothing was changed.";

/** New coordinated tasks are refused; ones already admitted may still write. */
let closing = false;
/** No write may start. */
let closed = false;
let unresolved = false;
const inFlight = new Set<Promise<unknown>>();
const listeners = new Set<() => void>();

/** Why a new coordinated task would be refused now, or `null`. */
export function taskRefusal(): string | null {
  if (unresolved) return UNRESOLVED;
  return closing || closed ? RESTORING : null;
}

/** Why a write would be refused now, or `null`. */
export function writeRefusal(): string | null {
  if (unresolved) return UNRESOLVED;
  return closed ? RESTORING : null;
}

/** Runs a write to backed-up storage, unless the gate is closed. */
export function guardWrite<R>(write: () => Promise<R>): Promise<R> {
  const refusal = writeRefusal();
  if (refusal) return Promise.reject(new RefusedError(refusal));
  const running = (async () => write())();
  const settled = running.then(
    () => undefined,
    () => undefined,
  );
  inFlight.add(settled);
  void settled.then(() => inFlight.delete(settled));
  return running;
}

/**
 * Closes the gate for a restore. `drainTasks` waits for the coordinated tasks
 * already admitted; after it, no write can start, and the ones running finish.
 */
export async function closeForRestore(drainTasks: () => Promise<unknown>): Promise<void> {
  closing = true;
  try {
    await drainTasks();
  } finally {
    closed = true;
  }
  await Promise.all([...inFlight]);
}

export function reopenAfterRestore() {
  closing = false;
  closed = false;
}

/** Set while a restore's journal still decides what the records should be. */
export function setRestoreUnresolved(value: boolean) {
  if (unresolved === value) return;
  unresolved = value;
  listeners.forEach((listener) => listener());
}

export function isRestoreUnresolved(): boolean {
  return unresolved;
}

export function subscribeRestoreUnresolved(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
