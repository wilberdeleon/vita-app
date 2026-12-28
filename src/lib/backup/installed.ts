/**
 * Telling a new installation from one whose records are gone.
 *
 * If iOS's storage loses its index, or the phone was set up from an iPhone
 * backup, which leaves that storage out, it is simply empty: exactly like a
 * first launch. Opening then would greet someone as new, and the first thing
 * saved would write over an index that might still be repaired.
 *
 * So VITA leaves two marks once it has stored a record: a value in that
 * storage, and a file outside it. **A file without the value means that
 * records were here.** Nothing is written then until the person decides.
 *
 * The file holds nothing about them, except names of values, which can include
 * a date: those that could not be read, and those whose files may be left with
 * no index that names them, because a restore replaced or wrote them. **If the
 * file cannot be read, or is damaged, none of that is known.** Then VITA does
 * not open, and leaves the file as it is. Only deleting everything replaces it.
 *
 * ## A change to a long value
 *
 * iOS can fail to store one and answer with it all the same, and VITA's
 * JavaScript can start again before it hears of that (`daily/storage.ts`). So
 * what the value held is kept in a file of its own until the change is
 * confirmed, and put back at the next launch if it never was. **These files do
 * hold records**, for as long as a save takes.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { onceEverythingPaused, openSession, type Session } from '../daily/safeList';
import { allKeys, forgetLost, lockLost, readText, resumeDoubted, resumeKept, watchStorage } from '../daily/storage';
import { guardWrite } from '../daily/writeGate';
import { isRecord } from '../daily/guards';
import { newOperationId, type BackupFiles } from './files';
import { isBackedUpKey } from './format';

/** Outside `vita:v1:`, so no backup holds it and no restore removes it. */
export const MARK = 'vita:installed';

type Evidence = {
  /** Records were stored here since everything was last deleted. */
  installed: boolean;
  /** The index was lost once, so long values may remain in files that VITA can no longer name or delete. */
  lostIndex: boolean;
  /** Values that were there and could not be read. */
  unread: string[];
  /** From an earlier version: values whose last write failed, and could not be taken back. */
  doubted: string[];
  /** Values a restore replaced or wrote: their files may be here with no index that names them. Kept until everything is deleted. */
  restoring: string[];
};

const textOf = ({ installed, lostIndex, unread, doubted, restoring }: Evidence) =>
  JSON.stringify({ t: 'vita-installed', v: 1, installed, lostIndex, unread, doubted, restoring });
/** Absent in a file from before there were any. Anything else that is not a list of names is damage. */
function names(value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((key) => typeof key === 'string' && isBackedUpKey(key))) return value as string[];
  throw new DamagedError();
}

const NEW: Evidence = { installed: false, lostIndex: false, unread: [], doubted: [], restoring: [] };

/** Only VITA writes these files, so what is not as it writes them is damaged, and says nothing for certain. */
class DamagedError extends Error {}
function contents(text: string, type: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DamagedError();
  }
  if (!isRecord(value) || value.t !== type || value.v !== 1) throw new DamagedError();
  return value;
}
function parse(text: string): Evidence {
  const { installed, lostIndex, unread, doubted, restoring } = contents(text, 'vita-installed');
  if (typeof installed !== 'boolean' || typeof lostIndex !== 'boolean' || unread === undefined) throw new DamagedError();
  return { installed, lostIndex, unread: names(unread), doubted: names(doubted), restoring: names(restoring) };
}
/** The names of values that can still be made out in one of VITA's files, damaged or not. */
const namesIn = (text: string) => [...text.matchAll(/"(vita:v1:[^"\\]+)"/g)].map(([, key]) => key).filter(isBackedUpKey);

/** What the file says. Throws if that cannot be told, or it is damaged. */
export async function evidence(files: BackupFiles): Promise<Evidence> {
  const text = await files.readInstalled();
  return text === null ? NEW : parse(text);
}

/** One change to the file at a time. */
let queue: Promise<unknown> = Promise.resolve();
function change(files: BackupFiles, next: (now: Evidence) => Partial<Evidence>): Promise<void> {
  const run = queue.then(async () => {
    const text = await files.readInstalled();
    const now = text === null ? NEW : parse(text);
    const wanted = textOf({ ...now, ...next(now) });
    if (wanted !== (text ?? textOf(NEW))) await files.publishInstalled(wanted);
  });
  queue = run.catch(() => undefined);
  return run;
}

const marked = async () => (await AsyncStorage.getItem(MARK)) !== null;

/**
 * Sees to it that both marks are there, so a loss from here on is noticed, and
 * that one which already happened is not forgotten by putting the value back.
 * Rejects unless both are stored. Resolves whether the index was ever lost.
 */
export async function keepEvidence(files: BackupFiles, also: (now: Evidence) => Partial<Evidence> = () => ({})): Promise<boolean> {
  if (!(await marked())) {
    await change(files, (now) => (now.installed ? { lostIndex: true } : {}));
    // Before the file: a file without it would say that records were lost.
    await AsyncStorage.setItem(MARK, '1');
  }
  await change(files, (now) => ({ ...also(now), installed: true }));
  const { installed, lostIndex } = await evidence(files);
  if (!installed) throw new Error('The evidence is not there.');
  return lostIndex;
}

/**
 * For a restore, once every backed-up value was replaced: none that was there
 * before is missing or in doubt any more. Rejects unless that is stored.
 */
export async function forgetUnread(files: BackupFiles): Promise<void> {
  forgetLost(isBackedUpKey);
  await keepEvidence(files, () => ({ unread: [], doubted: [] }));
}

/**
 * Before a restore replaces what is here, or is settled: names all of it, and
 * `keys`. iOS does not say when it leaves the file of a value it removed, and
 * can close VITA with a file written and no index that names it.
 */
export async function noteReplaced(files: BackupFiles, keys: Iterable<string>): Promise<void> {
  const all = [...(await allKeys()).filter(isBackedUpKey), ...keys];
  await change(files, ({ unread, doubted, restoring }) => ({ restoring: [...new Set([...restoring, ...unread, ...doubted, ...all])] }));
}

/** What each value held whose change was never confirmed. Throws if that cannot be told for all of them. */
async function keptValues(files: BackupFiles): Promise<Map<string, string | null>> {
  const kept = new Map<string, string | null>();
  for (const id of await files.keptWrites()) {
    const { key, before } = contents(await files.readWrite(id), 'vita-write');
    if (typeof key !== 'string' || !isBackedUpKey(key) || (before !== null && typeof before !== 'string')) throw new DamagedError();
    kept.set(key, before);
  }
  return kept;
}

/**
 * Before anything is deleted, each time that is tried: moves every name that
 * will be needed to the evidence file, which goes last. A damaged one is
 * replaced by what can be made out of it, as the person asked for all of this
 * to go. Resolves whether values may be left that nothing names.
 */
export async function prepareDeletion(files: BackupFiles): Promise<boolean> {
  const text = (await files.readInstalled()) ?? textOf(NEW);
  let lost = false;
  // A restore begun by an earlier version may have named what it replaced only here.
  const journal = await files.readJournal().catch(() => {
    lost = true;
    return null;
  });
  const known = namesIn(journal ?? '');
  for (const id of await files.keptWrites()) {
    const text = await files.readWrite(id);
    try {
      known.push(...names([contents(text, 'vita-write').key]));
    } catch {
      known.push(...namesIn(text));
      lost = true;
    }
  }
  try {
    parse(text);
  } catch {
    await files.publishInstalled(textOf({ ...NEW, installed: true, lostIndex: true, restoring: [...new Set(namesIn(text))] }));
  }
  lost = (await indexLost(files)) || lost;
  await change(files, ({ lostIndex, restoring }) => ({ lostIndex: lostIndex || lost, restoring: [...new Set([...restoring, ...known])] }));
  return lost;
}

/** Whether the index was ever lost, up to now. Rejects if that cannot be told. */
export async function indexLost(files: BackupFiles): Promise<boolean> {
  const { installed, lostIndex } = await evidence(files);
  return lostIndex || (installed && !(await marked()));
}

/** For a finished restore whose records are gone: leaves it to the next look to say so. */
export const noteMissing = (files: BackupFiles) => change(files, () => ({ installed: true, lostIndex: true }));
export const anyStored = async () => (await marked()) || (await allKeys()).some(isBackedUpKey);

const writesOf = async (files: BackupFiles, key: string) => {
  const ids: string[] = [];
  for (const id of await files.keptWrites()) if (contents(await files.readWrite(id), 'vita-write').key === key) ids.push(id);
  return ids;
};

/** From now on, notices the first record that is stored, and any that cannot be read. */
export function watchRecords(files: BackupFiles, noted: boolean) {
  let done = noted;
  const kept = new Map<string, string[]>();
  watchStorage({
    lost: (keys) =>
      change(files, (now) => ({ unread: [...new Set([...now.unread, ...keys])].filter(isBackedUpKey) })).then(
        () => true,
        () => false,
      ),
    keep: async (key, before) => {
      if (!isBackedUpKey(key)) return;
      const id = newOperationId();
      kept.set(key, [...(kept.get(key) ?? []), id]);
      await files.keepWrite(id, JSON.stringify({ t: 'vita-write', v: 1, key, before }));
    },
    release: async (key) => {
      // One found at launch has no id here yet.
      const ids = kept.get(key) ?? (await writesOf(files, key));
      for (const id of ids) await files.dropWrite(id);
      kept.delete(key);
    },
    stored: () => {
      if (done) return;
      done = true;
      // Behind the gate, so a deletion waits for it. If it fails, the next record tries again.
      void guardWrite(() => keepEvidence(files)).catch(() => (done = false));
    },
  });
}

/**
 * `here`: open VITA. `missing`: records were kept here, and there are none.
 * `unknown`: VITA could not look.
 */
export type RecordsState = 'here' | 'missing' | 'unknown';

async function look(files: BackupFiles): Promise<RecordsState> {
  const any = await anyStored();
  // Also with records there: without it, one that could not be read would look as if it was never written.
  const { installed, unread, doubted } = await evidence(files);
  // VITA never keeps a photo without a record, so before this file existed they were evidence too.
  if (!any && (installed || (await files.list('photos')).length > 0)) return 'missing';
  const kept = await keptValues(files);
  watchRecords(files, any);
  // Before any value is read: what iOS answers about these may never have been stored.
  await resumeKept(kept);
  if ((await files.keptWrites().catch(() => null))?.length === 0) await files.clearOwned('writes').catch(() => undefined);
  if (unread.length > 0) {
    const still: string[] = [];
    const listed = await allKeys();
    for (const key of unread) if (!listed.includes(key) || (await readText(key).catch(() => null)) === null) still.push(key);
    lockLost(still);
    await change(files, () => ({ unread: still })).catch(() => undefined);
  }
  if (doubted.length > 0) {
    const left = await resumeDoubted(doubted);
    await change(files, () => ({ doubted: left })).catch(() => undefined);
  }
  // The records are here, and what the file says was read. If it cannot be added to, the next launch tries again.
  if (any) await keepEvidence(files).catch(() => undefined);
  return 'here';
}

/** At launch, once no deletion or restore is unfinished and before any record is read. Changes no record. */
export function findRecords(files: BackupFiles): Promise<RecordsState> {
  return onceEverythingPaused(() => look(files).catch(() => 'unknown' as const));
}

/**
 * The person has agreed to go on without the records that are missing. Resolves
 * what is true now: `missing` still, if that could not be stored. If they turn
 * out to be there after all, it just opens.
 */
export function openWithoutRecords(files: BackupFiles, asked: Session = openSession()): Promise<RecordsState> {
  return onceEverythingPaused(async () => {
    asked.check();
    try {
      if ((await look(files)) !== 'missing') return 'here';
      // They begin without all of it, and one list of it must not come back alone.
      await files.clearOwned('writes');
      await change(files, () => ({ installed: true, lostIndex: true, unread: [], doubted: [] }));
      await AsyncStorage.setItem(MARK, '1');
      return await look(files);
    } catch {
      return 'unknown';
    }
  });
}

/**
 * For deleting everything, once the values are gone. What VITA may have left
 * unseen stays true after that, so only that is kept. Rejects unless it is so.
 */
export async function forgetInstalled(files: BackupFiles, lostIndex: boolean): Promise<void> {
  if (lostIndex) await change(files, () => ({ ...NEW, lostIndex: true }));
  else {
    await files.removeInstalled().catch(() => undefined);
    if ((await files.readInstalled()) !== null) throw new Error('It is still there.');
  }
}
