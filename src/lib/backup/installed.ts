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
 * The file holds nothing about them, except the names of values that could not
 * be read (`daily/storage.ts`), which can include a date.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { onceEverythingPaused, openSession, type Session } from '../daily/safeList';
import { allKeys, forgetLost, lockLost, readText, watchStorage } from '../daily/storage';
import { guardWrite } from '../daily/writeGate';
import type { BackupFiles } from './files';
import { isBackedUpKey } from './format';

/** Outside `vita:v1:`, so no backup holds it and no restore removes it. */
const MARK = 'vita:installed';

type Evidence = {
  /** Records were stored here since everything was last deleted. */
  installed: boolean;
  /** The index was lost once, so long values may remain in files that VITA can no longer name or delete. */
  lostIndex: boolean;
  /** Values that were there and could not be read. */
  unread: string[];
};

const textOf = ({ installed, lostIndex, unread }: Evidence) => JSON.stringify({ t: 'vita-installed', v: 1, installed, lostIndex, unread });

function parse(text: string): Evidence {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const { installed, lostIndex, unread } = value;
    if (value.t === 'vita-installed' && value.v === 1 && typeof installed === 'boolean' && typeof lostIndex === 'boolean' && Array.isArray(unread)) {
      return { installed, lostIndex, unread: unread.filter((key): key is string => typeof key === 'string' && isBackedUpKey(key)) };
    }
  } catch {
    // Damaged, which is evidence too: only VITA writes this file.
  }
  return { installed: true, lostIndex: true, unread: [] };
}

const NEW: Evidence = { installed: false, lostIndex: false, unread: [] };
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

/**
 * For a restore, once every backed-up value was replaced: none that was there
 * before is missing any more. Rejects unless that is stored.
 */
export async function forgetUnread(files: BackupFiles): Promise<void> {
  forgetLost(isBackedUpKey);
  await change(files, () => ({ unread: [] }));
}

/** The value first: a file without it would say that records were lost. */
async function mark(files: BackupFiles): Promise<void> {
  await AsyncStorage.setItem(MARK, '1');
  await change(files, () => ({ installed: true }));
}

/** From now on, notices the first record that is stored, and any that cannot be read. */
export function watchRecords(files: BackupFiles, marked: boolean) {
  let done = marked;
  watchStorage({
    lost: (keys) =>
      change(files, (now) => ({ unread: [...new Set([...now.unread, ...keys])].filter(isBackedUpKey) })).then(
        () => true,
        () => false,
      ),
    stored: () => {
      if (done) return;
      done = true;
      // Behind the gate, so a deletion waits for it. If it fails, the next record tries again.
      void guardWrite(() => mark(files)).catch(() => (done = false));
    },
  });
}

/**
 * `here`: open VITA. `missing`: records were kept here, and there are none.
 * `unknown`: VITA could not look.
 */
export type RecordsState = 'here' | 'missing' | 'unknown';

async function look(files: BackupFiles): Promise<RecordsState> {
  const marked = (await AsyncStorage.getItem(MARK)) !== null;
  const any = (await allKeys()).some(isBackedUpKey);
  if (marked || any) {
    // Whatever goes wrong with the file, the records are here. The next launch tries again.
    const { unread } = await evidence(files).catch(() => NEW);
    if (unread.length > 0) {
      const still: string[] = [];
      const listed = await allKeys();
      for (const key of unread) if (!listed.includes(key) || (await readText(key).catch(() => null)) === null) still.push(key);
      lockLost(still);
      await change(files, () => ({ unread: still })).catch(() => undefined);
    }
    await (marked ? change(files, () => ({ installed: true })) : mark(files)).catch(() => undefined);
    watchRecords(files, true);
    return 'here';
  }
  const { installed } = await evidence(files);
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
      await change(files, () => ({ installed: true, lostIndex: true, unread: [] }));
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
  if (lostIndex) await change(files, () => ({ installed: false, lostIndex: true, unread: [] }));
  else {
    await files.removeInstalled().catch(() => undefined);
    if ((await files.readInstalled()) !== null) throw new Error('It is still there.');
  }
}
