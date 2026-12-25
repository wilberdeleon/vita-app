/**
 * Notes about changes that touch two records, so one that is interrupted can
 * be put right after the app has closed.
 *
 * AsyncStorage cannot write two values at once. So before the first write such
 * a change leaves a note saying what it is about to do, and deletes it after
 * the last. A note found at launch means the change may have stopped halfway.
 *
 * ## A note is a reason to look, never an instruction
 *
 * - What happened is decided by the records stored now, not by the note. A
 *   change that turns out complete, or never begun, only loses its note.
 * - Putting a change right only adds the half that is missing, or removes what
 *   that change itself wrote, and only while it is still exactly that.
 * - **No change to the same kind of records is accepted while the note of a
 *   finished one cannot be deleted.** So a note never describes something that
 *   newer records have overtaken.
 * - A note that cannot be read authorizes nothing. It is set aside, kept, and
 *   the person is told once.
 *
 * Only changes with two writes need one. A single write either happened or
 * did not, and `SafeList` already finds out which.
 *
 * Notes are ordinary `vita:v1:` values, so a backup holds them beside the
 * half-finished records they describe, a restore replaces both together, and
 * they obey the same write gate.
 */

import { NAMESPACE } from './keys';
import { rememberForSession } from './safeList';
import { UnreadableDataError, allKeys, readJson, removeKey, setAside, writeJson } from './storage';
import { isRecord } from './guards';

const VERSION = 1;
const SET_ASIDE = `${NAMESPACE}:unfinished-damaged:`;

export type Notes<N> = {
  /**
   * First in every task that holds the records' lock. Once after each launch
   * it hands `settle` every note there is; `settle` puts the change right and
   * says whether that is done, or leaves it and keeps what it must remember.
   * Rejects while a finished change's note cannot be deleted.
   */
  ready(settle: (note: N, id: string) => Promise<boolean>): Promise<void>;
  /**
   * Before the first write. Rejects if it could not be stored, and then nothing
   * may be written. Resolves how to take it back if the change was undone,
   * which brings back an earlier note under the same id.
   */
  begin(id: string, note: N): Promise<() => Promise<void>>;
  /** Once the change is complete, or completely undone. Never rejects: see `ready`. */
  finish(id: string): Promise<void>;
};

/** `parse` gets what was stored, and the id it was stored under. `null` unless it is exactly what VITA writes. */
export function createNotes<N>(kind: string, parse: (value: Record<string, unknown>, id: string) => N | null): Notes<N> {
  const prefix = `${NAMESPACE}:unfinished:${kind}:`;
  let looked = false;
  /** Finished changes whose note may still be stored. */
  const overdue = new Set<string>();
  rememberForSession(() => {
    looked = false;
    overdue.clear();
  });

  async function gone(id: string): Promise<boolean> {
    await removeKey(prefix + id).catch(() => undefined);
    // A deletion can report failure and have worked, or the reverse.
    return readJson(prefix + id).then(
      (value) => value === undefined,
      () => false,
    );
  }
  async function finish(id: string) {
    if (await gone(id)) overdue.delete(id);
    else overdue.add(id);
  }

  async function find(): Promise<[string, N][]> {
    const found: [string, N][] = [];
    for (const key of (await allKeys()).filter((name) => name.startsWith(prefix)).sort()) {
      const id = key.slice(prefix.length);
      const value = await readJson(key).catch((error: unknown) => {
        if (error instanceof UnreadableDataError) return null;
        throw error;
      });
      if (value === undefined) continue;
      const note = isRecord(value) && value.v === VERSION ? parse(value, id) : null;
      if (note) found.push([id, note]);
      else {
        // Kept under a name nothing acts on. If that fails it is found again next time.
        await setAside(key, `${SET_ASIDE}${kind}:${id}`).catch(() => undefined);
        tellPerson("VITA couldn't read its note about an earlier change that may not have finished. It left your records as they are. Check your latest entries.");
      }
    }
    return found;
  }

  return {
    async ready(settle) {
      if (!looked) {
        const found = await find();
        looked = true;
        for (const [id, note] of found) {
          // One that cannot be settled now keeps its note, and is tried again at the next launch.
          if (await settle(note, id).catch(() => false)) await finish(id);
        }
      }
      for (const id of [...overdue]) await finish(id);
      if (overdue.size > 0) throw new Error("A finished change's note could not be deleted.");
    },
    async begin(id, note) {
      const earlier = await readJson(prefix + id);
      const takeBack = async () => {
        if (earlier === undefined) await finish(id);
        // Either of the two describes these records, so it does not matter which is left if this fails.
        else await writeJson(prefix + id, earlier).catch(() => undefined);
      };
      try {
        await writeJson(prefix + id, { v: VERSION, ...note });
      } catch (error) {
        // It may be stored all the same.
        await takeBack();
        throw error;
      }
      return takeBack;
    },
    finish,
  };
}

/* ── telling the person ──────────────────────────────────────────────── */

let listener: ((message: string) => void) | null = null;
const waiting: string[] = [];

/** Says what was put right, or could not be. Kept until something is there to show it. */
export function tellPerson(message: string) {
  if (listener) listener(message);
  else waiting.push(message);
}

export function onSettled(show: (message: string) => void): () => void {
  listener = show;
  waiting.splice(0).forEach(show);
  return () => {
    if (listener === show) listener = null;
  };
}
