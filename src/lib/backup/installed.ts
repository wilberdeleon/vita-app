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
 * a date: those that could not be read, those whose last write is in doubt
 * (`daily/storage.ts`), and those a restore was about to write, which may have
 * files that no index names. **If the file cannot be read, none of that is
 * known, so VITA does not open.**
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { onceEverythingPaused, openSession, type Session } from '../daily/safeList';
import { allKeys, forgetLost, lockLost, readText, resumeDoubted, watchStorage } from '../daily/storage';
import { guardWrite } from '../daily/writeGate';
import type { BackupFiles } from './files';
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
  /** Values whose last write failed, and could not be taken back. */
  doubted: string[];
  /** Values a restore set out to write that were not here before. Kept until everything is deleted. */
  restoring: string[];
};

const textOf = ({ installed, lostIndex, unread, doubted, restoring }: Evidence) =>
  JSON.stringify({ t: 'vita-installed', v: 1, installed, lostIndex, unread, doubted, restoring });
/** Absent in a file from before there were any. */
const names = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter((key): key is string => typeof key === 'string' && isBackedUpKey(key));

const NEW: Evidence = { installed: false, lostIndex: false, unread: [], doubted: [], restoring: [] };

function parse(text: string): Evidence {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const { installed, lostIndex, unread, doubted, restoring } = value;
    if (value.t === 'vita-installed' && value.v === 1 && typeof installed === 'boolean' && typeof lostIndex === 'boolean' && Array.isArray(unread)) {
      return { installed, lostIndex, unread: names(unread), doubted: names(doubted), restoring: names(restoring) };
    }
  } catch {
    // Damaged, which is evidence too: only VITA writes this file.
  }
  return { ...NEW, installed: true, lostIndex: true };
}

/** What the file says. Throws if that cannot be told. */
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

/** Before a restore writes these: iOS can close VITA with their files written and no index that names them. */
export const willRestore = (files: BackupFiles, keys: readonly string[]) =>
  change(files, ({ restoring }) => ({ restoring: [...new Set([...restoring, ...keys])] }));

/** Whether the index was ever lost, up to now. Rejects if that cannot be told. */
export async function indexLost(files: BackupFiles): Promise<boolean> {
  const { installed, lostIndex } = await evidence(files);
  return lostIndex || (installed && !(await marked()));
}

/** For a finished restore whose records are gone: leaves it to the next look to say so. */
export const noteMissing = (files: BackupFiles) => change(files, () => ({ installed: true, lostIndex: true }));
export const anyStored = async () => (await marked()) || (await allKeys()).some(isBackedUpKey);

/** From now on, notices the first record that is stored, and any that cannot be read. */
export function watchRecords(files: BackupFiles, noted: boolean) {
  let done = noted;
  watchStorage({
    lost: (keys) =>
      change(files, (now) => ({ unread: [...new Set([...now.unread, ...keys])].filter(isBackedUpKey) })).then(
        () => true,
        () => false,
      ),
    doubted: (keys) =>
      change(files, () => ({ doubted: keys.filter(isBackedUpKey) })).then(
        () => true,
        () => false,
      ),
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
  if (any) {
    watchRecords(files, true);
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
    await keepEvidence(files).catch(() => undefined);
    return 'here';
  }
  // VITA never keeps a photo without a record, so before this file existed they were evidence too.
  if (installed || (await files.list('photos')).length > 0) return 'missing';
  watchRecords(files, false);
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
