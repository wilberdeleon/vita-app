/**
 * Changing stored records without losing any.
 *
 * Every provider that owns health records changes them through here, because
 * each had the same ways to lose them: saving before the load finished,
 * saving after the load failed, two saves overlapping, and a copy of the
 * provider that was already replaced finishing its save late.
 *
 * So a change belongs to the **stored records**, not to whoever asked for it.
 * Everything that touches the same ones waits in one queue shared by the whole
 * app, and each change starts by reading what is stored right now. Nothing is
 * applied to a remembered copy, and nothing is reported as changed until it is
 * stored.
 *
 * Records that must change together share one lock (see `JOURNEY_RECORDS` and
 * `PEPTIDE_HISTORY`), so no task ever needs two and none can deadlock. A task
 * that already holds its lock must use the `…Now` methods.
 */

import { RecordConflictError, UnsettledError, forgetFailures, sameRecord, type HeldListener } from './storage';
import { RefusedError, closeForRestore, guardWrite, pauseRefusal, reopenAfterRestore, taskRefusal } from './writeGate';

export { RefusedError } from './writeGate';

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `task` when every earlier task on the same `records` has finished,
 * failed ones included. Refused while everything is paused for a restore.
 */
export function exclusive<R>(records: string, task: () => Promise<R>): Promise<R> {
  const refusal = taskRefusal();
  if (refusal) return Promise.reject(new RefusedError(refusal));
  const run = (queues.get(records) ?? Promise.resolve()).then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(records, settled);
  void settled.then(() => {
    if (queues.get(records) === settled) queues.delete(records);
  });
  return run;
}

/**
 * Runs `task` once every change already under way has finished, refusing new
 * ones until it is done. For replacing everything at once: a restore, and the
 * backup that must hold one moment's records. See `writeGate.ts`.
 *
 * `evenUnresolved` is for deleting everything, which may start while a restore
 * is unresolved: it deletes that restore's journal too.
 */
export function withEverythingPaused<R>(task: () => Promise<R>, evenUnresolved = false): Promise<R> {
  const refusal = evenUnresolved ? pauseRefusal() : taskRefusal();
  if (refusal) return Promise.reject(new RefusedError(refusal));
  const run = (async () => {
    try {
      await closeForRestore(() => Promise.all(queues.values()));
      return await task();
    } finally {
      reopenAfterRestore();
    }
  })();
  pause = run.catch(() => undefined);
  return run;
}
let pause: Promise<unknown> = Promise.resolve();

/**
 * `withEverythingPaused`, but waits for whatever else has everything paused.
 * For what must be settled before VITA opens. What it finds may have been
 * settled by the one before, so `task` must look for itself, not be told.
 */
export async function onceEverythingPaused<R>(task: () => Promise<R>): Promise<R> {
  while (pauseRefusal()) await pause;
  return withEverythingPaused(task, true);
}

const forgetters: (() => void)[] = [forgetFailures];
/**
 * Registers memory that outlives a provider but describes the records on this
 * device, such as a change that stopped halfway. It must go when every record
 * is replaced at once.
 */
export function rememberForSession(forget: () => void) {
  forgetters.push(forget);
}

let era = 0;
/**
 * Changes whenever every record was replaced or deleted at once. Something
 * that began before, such as a search still waiting for its answer, compares
 * it so as not to store what belongs to records that are gone.
 */
export const sessionEra = () => era;
export function forgetSession() {
  era += 1;
  forgetters.forEach((forget) => forget());
}

const OUTDATED = 'Everything in VITA was deleted or replaced since this was opened. Nothing was changed.';

/**
 * The right to change records, for whatever is opened now. It ends when every
 * record is replaced or deleted at once: a button, an Undo or a slow answer
 * that outlived its screen must not put back what is gone, or change what
 * came after. Every provider makes its changes through one.
 */
export type Session = {
  /** Throws `RefusedError` once it has ended. */
  check(): void;
  /** `exclusive`, while it lasts. */
  exclusive<R>(records: string, task: () => Promise<R>): Promise<R>;
  /** A write that needs no queue, while it lasts. */
  write<R>(write: () => Promise<R>): Promise<R>;
};

export function openSession(): Session {
  const mine = era;
  const check = () => {
    if (mine !== era) throw new RefusedError(OUTDATED);
  };
  const checked = <R>(task: () => Promise<R>) => async () => {
    check();
    return task();
  };
  return {
    check,
    // Looked at when asked, and again when its turn comes.
    exclusive: async (records, task) => {
      check();
      return exclusive(records, checked(task));
    },
    // Inside the gate, so a deletion waits for all of it, however many steps it takes.
    write: (write) => guardWrite(checked(write)),
  };
}

/** Two records had to change together; one did, and it could not be changed back. */
export class UnfinishedError extends Error {
  constructor() {
    super("VITA couldn't finish this change. Some information may have been saved. Check your records before trying again.");
  }
}

/** A save failed. `unchanged` only when storage was read again and still holds what it did. */
export class SaveFailedError extends Error {
  constructor(readonly unchanged: boolean) {
    super('save failed');
  }
}

/**
 * For a form that was open on `seen`: throws if the stored record is no longer
 * that, so an old form cannot undo a newer change. `next` is what it would
 * store: if that is there already, an earlier try worked after all. Without
 * it, for a deletion: only what the person saw may go.
 */
export function requireUnchanged(stored: object, seen: object | undefined, next?: object) {
  if (!seen || sameRecord(stored, seen) || (next && sameRecord(stored, next))) return;
  throw new RefusedError('This has changed since you opened it. Nothing was changed. Go back and open it again to see the latest.');
}

/** What to tell the person. `unchanged` is said only when that is known. */
export function failureMessage(error: unknown, unchanged: string): string {
  if (error instanceof RefusedError || error instanceof UnfinishedError) return error.message;
  if (error instanceof RecordConflictError) {
    return "VITA has two different saved versions of this, so it can't be changed yet. Both have been kept.";
  }
  if (error instanceof UnsettledError || (error instanceof SaveFailedError && !error.unchanged)) {
    return "VITA can't tell whether that was saved. Check before you try again.";
  }
  return unchanged;
}

/** Shown beside records when others of the same kind are held. */
export const SOME_HELD = "Some saved records can't be shown. VITA has kept them on this device.";

/**
 * Undoes the first half of a change after its second half failed, then throws:
 * the original error if that worked, `UnfinishedError` if it did not.
 */
export async function undoAndThrow(error: unknown, undo: () => Promise<unknown>): Promise<never> {
  try {
    await undo();
  } catch {
    throw new UnfinishedError();
  }
  throw error;
}

type Change<T> = (current: T[]) => T[] | null | Promise<T[] | null>;

/** Belongs to the session it was given: once that ends it can be read, but changes nothing. */
export type SafeList<T> = {
  /** Reads from storage. Rejects if it cannot. */
  load(): Promise<T[]>;
  /** The list as last read or stored, or `null` if that is not known. For display; never a basis for a change. */
  peek(): T[] | null;
  /** Stored records that were held when the list was last read. */
  held(): readonly unknown[];
  /**
   * Applies a change to what is stored now, and stores it. Resolves the stored
   * list, or `null` when `change` declined by returning `null`. Rejects if the
   * list could not be read or saved, or `change` threw.
   */
  update(change: Change<T>): Promise<T[] | null>;
  /** `load` and `update` for a task that already holds the lock. */
  loadNow(): Promise<T[]>;
  updateNow(change: Change<T>): Promise<T[] | null>;
};

/**
 * `session` is the provider's, opened when it mounted, and never opened here:
 * a list may be made much later, such as for a day nobody had opened, and must
 * not get a new right to change records that its provider has lost.
 */
export function createSafeList<T>(
  session: Session,
  records: string,
  read: (onHeld: HeldListener) => Promise<readonly T[]>,
  write: (next: T[]) => Promise<void>,
): SafeList<T> {
  let known: T[] | null = null;
  let held: readonly unknown[] = [];

  async function loadNow(): Promise<T[]> {
    known = null;
    let found: readonly unknown[] = [];
    const list = [...(await read((unusable) => (found = unusable)))];
    held = found;
    known = list;
    return list;
  }

  async function updateNow(change: Change<T>): Promise<T[] | null> {
    session.check();
    const current = await loadNow();
    const before = JSON.stringify(current);
    const next = await change(current);
    if (next === null) return null;
    try {
      await write(next);
    } catch (error) {
      // Turned down before anything was written, and it says why.
      if (error instanceof RecordConflictError || error instanceof RefusedError) throw error;
      // A rejected write may still have landed, so ask.
      const after = await loadNow().catch(() => null);
      throw new SaveFailedError(!(error instanceof UnsettledError) && JSON.stringify(after) === before);
    }
    known = next;
    return next;
  }

  return {
    load: () => exclusive(records, loadNow),
    peek: () => known,
    held: () => held,
    update: (change) => session.exclusive(records, () => updateNow(change)),
    loadNow,
    updateNow,
  };
}
