/**
 * One stored list, changed one step at a time.
 *
 * Every provider that owns health records goes through this, because each had
 * the same three ways to lose them: saving before the load finished, saving
 * after the load failed, and two saves overlapping. Here a change is applied
 * only to a list that was actually read, changes run strictly in order, and
 * nothing is reported as changed until it is stored.
 */

export type SafeList<T> = {
  /** Reads from storage. Rejects if it cannot. */
  load(): Promise<T[]>;
  /** The list as last stored, reading it if it is not known yet. Rejects if it cannot. */
  current(): Promise<T[]>;
  /** The list as last stored, or `null` if it has not been read. */
  peek(): T[] | null;
  /**
   * Applies a change and stores it. Resolves the stored list, or `null` when
   * `change` declined by returning `null`. Rejects, with storage as it was,
   * if the list could not be read or saved.
   */
  update(change: (current: T[]) => T[] | null): Promise<T[] | null>;
};

export function createSafeList<T>(
  read: () => Promise<readonly T[]>,
  write: (next: T[]) => Promise<void>,
): SafeList<T> {
  let known: T[] | null = null;
  let last: Promise<unknown> = Promise.resolve();

  function inOrder<R>(task: () => Promise<R>): Promise<R> {
    const run = last.then(task);
    last = run.catch(() => undefined);
    return run;
  }

  async function readNow(): Promise<T[]> {
    known = null;
    known = [...(await read())];
    return known;
  }

  return {
    load: () => inOrder(readNow),
    current: () => inOrder(async () => known ?? (await readNow())),
    peek: () => known,
    update: (change) =>
      inOrder(async () => {
        const next = change(known ?? (await readNow()));
        if (next === null) return null;
        try {
          await write(next);
        } catch (error) {
          // Whether a failed write landed is unknowable, so ask storage next time.
          known = null;
          throw error;
        }
        known = next;
        return next;
      }),
  };
}
