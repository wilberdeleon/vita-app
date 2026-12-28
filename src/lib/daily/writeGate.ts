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
 * - **Everything being deleted**, until it is all seen to be gone, across
 *   launches too (`backup/deletion.ts`). Anything recorded meanwhile would be
 *   deleted with the rest.
 *
 * A stored value that could not be read closes it to writes only: see
 * `setStorageAtRisk`.
 *
 * Every write to backed-up storage goes through `guardWrite`: `writeJson` and
 * `removeKey` in `storage.ts`, and the photo files.
 */

/**
 * `running`: everything is being deleted now. `unfinished`: that stopped, and
 * must be tried again. `unclear`: something says the person asked for it, but
 * is damaged, so nothing is deleted unless they ask again. `unknown`: VITA
 * could not look whether they asked, so it does nothing until it can.
 */
export type DeletionState = null | 'running' | 'unfinished' | 'unclear' | 'unknown';

/** A change that was turned down before anything was written. The message is for the person. */
export class RefusedError extends Error {}

const RESTORING = 'VITA is restoring a backup. Nothing was changed; try again in a moment.';
const DELETING = "VITA hasn't finished deleting everything yet, so nothing can be added until it has. Nothing was changed.";
const UNRESOLVED = "VITA hasn't finished a restore yet, so nothing can change until it has. Nothing was changed.";

const AT_RISK =
  "VITA couldn't read some of your records. To protect them, it saves nothing until you close VITA completely and open it again. Nothing was changed.";

/** New coordinated tasks are refused; ones already admitted may still write. */
let closing = false;
/** No write may start. */
let closed = false;
let unresolved = false;
let deletion: DeletionState = null;
let atRisk = false;
const inFlight = new Set<Promise<unknown>>();
const listeners = new Set<() => void>();

/** Why a new coordinated task would be refused now, or `null`. */
export function taskRefusal(): string | null {
  if (deletion) return DELETING;
  if (unresolved) return UNRESOLVED;
  return closing || closed ? RESTORING : null;
}

/** Why a write would be refused now, or `null`. */
export function writeRefusal(): string | null {
  if (deletion) return DELETING;
  if (unresolved) return UNRESOLVED;
  if (closed) return RESTORING;
  return atRisk ? AT_RISK : null;
}

/** Why nothing else that needs everything paused can start now, or `null`. */
export function pauseRefusal(): string | null {
  return closing || closed ? RESTORING : null;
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

const reopening: (() => void)[] = [];

/** Runs `then` in the same step as the gate opens. The app must not come back while the work that closed it still runs. */
export function onReopen(then: () => void) {
  reopening.push(then);
}

export function reopenAfterRestore() {
  closing = false;
  closed = false;
  reopening.splice(0).forEach((then) => then());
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

/**
 * Set while any write would make iOS forget a value it failed to read (see
 * `storage.ts`). Reading goes on, and deleting everything may still start.
 */
export function setStorageAtRisk(value: boolean) {
  atRisk = value;
}

export function setDeletionState(value: DeletionState) {
  if (deletion === value) return;
  deletion = value;
  listeners.forEach((listener) => listener());
}

export function deletionState(): DeletionState {
  return deletion;
}

/** Told when either of the two above changes. */
export function subscribeUnresolved(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
