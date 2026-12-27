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
 * - Whose a record or file is must be proved by all of it, as stored. An id
 *   or a file name that matches proves nothing.
 * - A note that cannot be read authorizes nothing, but it still says that
 *   something may be half done. It is set aside, kept as it was, and stays
 *   in `damaged()` at every launch, so its records can be protected. The
 *   person is told once.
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
import { UnreadableDataError, allKeys, readJson, readText, removeKey, setAside, writeJson } from './storage';
import { isRecord } from './guards';

const VERSION = 1;
const SET_ASIDE = `${NAMESPACE}:unfinished-damaged:`;

/** Says that the record a damaged note is about was found once. The note itself is never touched. */
const LOCATED = `${NAMESPACE}:unfinished-located:`;

/** A note VITA could not read: the id it was stored under, and what is left of it. */
export type DamagedNote = {
  id: string;
  text: string;
  /** Its record has been found, now or at an earlier launch, so it is about no other. */
  located: boolean;
};
/** Whether a damaged note is about the record with this id. VITA stores each note under its record's id, and ids are unique text. */
export const isAbout = ({ id, text }: Pick<DamagedNote, 'id' | 'text'>, recordId: string) => id === recordId || text.includes(JSON.stringify(recordId));

export type Notes<N> = {
  /**
   * First in every task that holds the records' lock. Once after each launch
   * it hands `settle` every note there is; `settle` puts the change right and
   * says whether that is done, or leaves it and keeps what it must remember.
   * If `settle` throws, that note could not be checked: it is tried again in
   * the next task, and `unchecked()` is true until it was.
   * Rejects while a finished change's note cannot be deleted.
   */
  ready(settle: (note: N, id: string) => Promise<boolean>): Promise<void>;
  unchecked(): boolean;
  /** Notes that could not be read, from this launch and earlier ones. Known once `ready` has looked. */
  damaged(): readonly DamagedNote[];
  /** Remembers, at later launches too, which record a damaged note is about, so deleting that record does not put others in doubt. */
  locate(note: DamagedNote): Promise<void>;
  /**
   * Before the first write. Rejects if it could not be stored, and then nothing
   * may be written. Resolves how to take it back if the change was undone,
   * which brings back an earlier note under the same id.
   */
  begin(id: string, note: N): Promise<() => Promise<void>>;
  /** Whether a readable note is stored under this id, so a new change may not take its place. */
  has(id: string): Promise<boolean>;
  /** Hands a note that is stored to `settle` in the next task, for a change that could not be undone yet. */
  retry(id: string, note: N): void;
  /** Once the change is complete, or completely undone. Never rejects: see `ready`. */
  finish(id: string): Promise<void>;
};

/** `parse` gets what was stored, and the id it was stored under. `null` unless it is exactly what VITA writes. */
export function createNotes<N>(
  kind: string,
  parse: (value: Record<string, unknown>, id: string) => N | null,
  damagedMessage = "VITA couldn't read its note about an earlier change that may not have finished. It left your records as they are. Check your latest entries.",
): Notes<N> {
  const prefix = `${NAMESPACE}:unfinished:${kind}:`;
  const aside = `${SET_ASIDE}${kind}:`;
  let looked = false;
  /** Finished changes whose note may still be stored. */
  const overdue = new Set<string>();
  /** Notes found at launch that could not be checked yet. */
  const untried = new Map<string, N>();
  let unreadable: DamagedNote[] = [];
  rememberForSession(() => {
    looked = false;
    overdue.clear();
    untried.clear();
    unreadable = [];
  });

  /** Whether what is stored for `id` is a damaged note that could not be set aside yet. It may not be deleted or replaced. */
  async function isDamaged(id: string): Promise<boolean> {
    if (!unreadable.some((note) => note.id === id)) return false;
    const text = await readText(prefix + id);
    return unreadable.some((note) => note.id === id && note.text === text);
  }
  async function gone(id: string): Promise<boolean> {
    if (await isDamaged(id).catch(() => true)) return true;
    await removeKey(prefix + id).catch(() => undefined);
    // A deletion can report failure and have worked, or the reverse.
    return readJson(prefix + id).then(
      (value) => value === undefined,
      () => false,
    );
  }
  async function finish(id: string) {
    untried.delete(id);
    if (await gone(id)) overdue.delete(id);
    else overdue.add(id);
  }

  async function find(): Promise<[string, N][]> {
    const found: [string, N][] = [];
    const keys = [...(await allKeys())].sort();
    const damaged: DamagedNote[] = [];
    for (const key of keys.filter((name) => name.startsWith(aside))) {
      const text = await readText(key);
      if (text === null) continue;
      // An earlier one under the same id got a number: see below.
      const id = key.slice(aside.length).replace(/~\d+$/, '');
      damaged.push({ id, text, located: keys.includes(`${LOCATED}${kind}:${id}`) });
    }
    for (const key of keys.filter((name) => name.startsWith(prefix))) {
      const id = key.slice(prefix.length);
      const value = await readJson(key).catch((error: unknown) => {
        if (error instanceof UnreadableDataError) return null;
        throw error;
      });
      if (value === undefined) continue;
      const note = isRecord(value) && value.v === VERSION ? parse(value, id) : null;
      if (note) found.push([id, note]);
      else {
        const text = await readText(key);
        if (text === null) continue;
        if (!damaged.some((other) => other.id === id && other.text === text)) {
          damaged.push({ id, text, located: keys.includes(`${LOCATED}${kind}:${id}`) });
        }
        // Kept under a name nothing acts on, never over another. If that fails it is found again next time.
        let under = aside + id;
        for (let n = 2; ![null, text].includes(await readText(under)); n += 1) under = `${aside}${id}~${n}`;
        await setAside(key, under).catch(() => undefined);
        tellPerson(damagedMessage);
      }
    }
    unreadable = damaged;
    return found;
  }

  return {
    async ready(settle) {
      if (!looked) {
        const found = await find();
        looked = true;
        for (const [id, note] of found) untried.set(id, note);
      }
      for (const [id, note] of [...untried]) {
        try {
          const done = await settle(note, id);
          // One that does not fit what is stored keeps its note, and is looked at again at the next launch.
          untried.delete(id);
          if (done) await finish(id);
        } catch {
          // Tried again by the next task.
        }
      }
      for (const id of [...overdue]) await finish(id);
      if (overdue.size > 0) throw new Error("A finished change's note could not be deleted.");
    },
    unchecked: () => untried.size > 0,
    damaged: () => unreadable,
    async locate(note) {
      note.located = true;
      // If this fails, the next launch looks for the record again.
      await writeJson(`${LOCATED}${kind}:${note.id}`, { v: VERSION }).catch(() => undefined);
    },
    async begin(id, note) {
      if (await isDamaged(id)) throw new Error('A damaged note is still here.');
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
      // It now describes a later change, made from what is stored.
      untried.delete(id);
      return takeBack;
    },
    has: async (id) => (await readJson(prefix + id)) !== undefined,
    retry: (id, note) => void untried.set(id, note),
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
