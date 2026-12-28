/**
 * Deleting everything VITA keeps on this phone.
 *
 * ## What goes
 *
 * Every stored value of VITA's, whether or not VITA can read, show or name it,
 * and every folder that is only VITA's: photos, restores and their journal, a
 * backup being handed over or chosen, and the photo picker's copies. Whole folders and a
 * whole key prefix, never a list of known records, because what is hidden,
 * damaged or left over is on no list. Display choices go too, so VITA is as
 * it was when first installed.
 *
 * ## How it is made safe to interrupt
 *
 * Nothing here can be undone, so it is made certain to finish instead:
 *
 * 1. Everything else is paused, and waits (`daily/writeGate.ts`).
 * 2. A file records that the person asked for this. It is outside everything
 *    being deleted, and holds nothing about them. If it cannot be stored,
 *    nothing is deleted.
 * 3. Everything is deleted. One part failing does not stop the others.
 * 4. Each part is looked at again. Only if all of it is seen to be gone is
 *    that file deleted, and only then does VITA say so and take records again.
 *
 * While the file is there, VITA opens on that screen and nowhere else, and
 * carries on deleting. A restore's journal and the notes of unfinished changes
 * are not looked at before that, so neither can bring anything back.
 *
 * ## What it can never touch
 *
 * What is recorded after it finished. Each attempt looks for the request only
 * while everything is paused, so one that comes late finds none; a press or a
 * confirmation from before counts for nothing; and every provider, Undo and
 * checked backup belongs to a session that ends here (`daily/safeList.ts`).
 *
 * Nor what VITA cannot show to be its own: other keys in the same storage, and
 * backups in iOS's temporary folder, which it only looks for and reports.
 *
 * This removes files and values through iOS. It does not reach backups kept
 * elsewhere.
 *
 * ## What it cannot see
 *
 * iOS keeps each long value in a file of its own, and does not say when that
 * file could not be removed. So the content of every value is replaced by long
 * blanks first, which iOS does report: also of short ones, because one that was
 * long before may have left its file. And if the index was ever lost
 * (`installed.ts`), before this or while it was unfinished, there may be such
 * files that VITA has no name for. Then it says it cannot be sure.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetSession, onceEverythingPaused, openSession, withEverythingPaused, type Session } from '../daily/safeList';
import { allKeys, flushIndex, forgetLost } from '../daily/storage';
import { deletionState, onReopen, setDeletionState, setRestoreUnresolved } from '../daily/writeGate';
import { OWNED_FOLDERS, type BackupFiles } from './files';
import { MARK, evidence, forgetInstalled, indexLost, keepEvidence, prepareDeletion, watchRecords } from './installed';

/** The whole of it, so a damaged one is never taken for the person's request. */
const REQUEST = '{"t":"vita-deletion","v":1}';
/** The same, where long values may be left that VITA cannot see. Said here, as what shows it is deleted too. */
const REQUEST_UNSURE = '{"t":"vita-deletion","v":1,"lostIndex":true}';
const isRequest = (text: string | null) => text === REQUEST || text === REQUEST_UNSURE;

/** Every version's values, not only this one's. */
const OWN_KEYS = 'vita:';
/** Long enough that iOS puts it in the same file as the value it replaces. */
const BLANK = ' '.repeat(1025);

/**
 * The first three: everything VITA keeps is seen to be gone. They differ in
 * temporary copies of a backup that iOS made and VITA does not own. The next
 * two: everything it can find is.
 *
 * `deleted`: VITA looked, and there is none.
 * `copies-left`: there is one. It was left, as it may not be VITA's.
 * `copies-unknown`: VITA could not look.
 * `values-unknown`: the index was lost once, so older values may be left unseen.
 * `values-unknown-copies-left`: that, and there is a copy.
 *
 * `unchanged`: it did not begin, and nothing was deleted.
 * `unresolved`: some of it may be gone. Nothing can be recorded until it is finished.
 */
export type DeletionOutcome =
  | 'deleted'
  | 'copies-left'
  | 'copies-unknown'
  | 'values-unknown'
  | 'values-unknown-copies-left'
  | 'unchanged'
  | 'unresolved';

const valuesLeft = async (list = AsyncStorage.getAllKeys) => (await list()).filter((key) => key.startsWith(OWN_KEYS) && key !== MARK);

/**
 * Rejects unless every value of VITA's but `MARK` is gone from the phone, and
 * not only from memory. Never clears the whole storage, even when nothing else
 * is listed: something else may be stored there a moment later.
 */
async function clearStored(files: BackupFiles): Promise<void> {
  const { unread, restoring } = await evidence(files);
  // Those that no index may name too: their files are still there, under the same names.
  const keys = [...new Set([...(await valuesLeft(allKeys)), ...unread, ...restoring])];
  // Short ones as well: a value that was long once may still have its file.
  if (keys.length > 0) await AsyncStorage.multiSet(keys.map((key) => [key, BLANK]));
  // It can report failure and have worked, or the reverse. What follows finds out.
  if (keys.length > 0) await AsyncStorage.multiRemove(keys).catch(() => undefined);
  if ((await valuesLeft()).length > 0) throw new Error('Some values are still stored.');
  // iOS answers from memory, so a list without them does not prove the index
  // on disk has let them go. Storing something writes that index again.
  await flushIndex();
  if ((await valuesLeft()).length > 0) throw new Error('Some values are still stored.');
}

/** Last of all: until then, its absence says that the index was lost (`installed.ts`). Rejects unless it is gone. */
async function clearMark(): Promise<void> {
  await AsyncStorage.removeItem(MARK).catch(() => undefined);
  await flushIndex();
  if ((await AsyncStorage.getItem(MARK)) !== null) throw new Error('It is still there.');
}

/** Deletes all of it, then looks. Resolves whether it is all gone; never rejects. */
async function erase(files: BackupFiles): Promise<boolean> {
  for (const folder of OWNED_FOLDERS) await files.clearOwned(folder).catch(() => undefined);
  let gone = await clearStored(files).then(
    () => true,
    () => false,
  );
  for (const folder of OWNED_FOLDERS) if (await files.ownedLeft(folder).catch(() => true)) gone = false;
  return gone;
}

const AFTERWARDS = { none: 'deleted', left: 'copies-left', unknown: 'copies-unknown' } as const;
const UNSURE = { none: 'values-unknown', left: 'values-unknown-copies-left', unknown: 'values-unknown' } as const;

async function finish(files: BackupFiles, asUnsure: boolean): Promise<DeletionOutcome> {
  setDeletionState('running');
  let unsure = asUnsure;
  let gone = false;
  try {
    // Each time: the index may have been lost since the person asked. Before
    // anything is deleted, because what shows it goes too.
    unsure = (await prepareDeletion(files)) || unsure;
    // So that a loss from here on is noticed too, if this is interrupted.
    if ((await valuesLeft()).length > 0) await keepEvidence(files).catch(() => undefined);
    if (await erase(files)) {
      await forgetInstalled(files, unsure);
      await clearMark();
      gone = true;
    }
  } catch {
    // Not all of it is known to be gone.
  }
  if (gone) {
    const copies = await files.otherBackupCopies().catch(() => 'unknown' as const);
    await files.removeDeletion().catch(() => undefined);
    // While it is there, a later launch would delete whatever was recorded since.
    if ((await files.readDeletion().catch(() => REQUEST)) === null) {
      // Everything opened until now, or asked for until now, ends here.
      forgetSession();
      forgetLost();
      watchRecords(files, false);
      onReopen(() => {
        setRestoreUnresolved(false);
        setDeletionState(null);
      });
      return (unsure ? UNSURE : AFTERWARDS)[copies];
    }
  }
  setDeletionState('unfinished');
  return 'unresolved';
}

/**
 * Stores the person's request, and returns it. `false` if it is not there, so
 * nothing may be deleted; `null` if that cannot be told.
 */
async function request(files: BackupFiles): Promise<string | false | null> {
  const before = deletionState();
  let stored: string | null;
  try {
    stored = await files.readDeletion();
    if (stored !== null && isRequest(stored)) return stored;
    const unsure = await indexLost(files).catch(() => true);
    await files.publishDeletion(unsure ? REQUEST_UNSURE : REQUEST).catch(() => undefined);
    stored = await files.readDeletion();
  } catch {
    stored = 'unknown';
  }
  if (stored !== null && isRequest(stored)) return stored;
  // One that may belong to a deletion already under way is not taken back.
  if (before !== null) return null;
  // Even when it is not there, a half-written one may be.
  await files.removeDeletion().catch(() => undefined);
  return files.readDeletion().then(
    (text) => (text === null ? false : null),
    () => null,
  );
}

/**
 * Deletes everything, or carries on with that. Only ever because the person
 * asked and confirmed, in `asked`: once another attempt has finished, what
 * they confirmed is done, and what is there now is not what they meant.
 * Rejects with `RefusedError` then, and while anything else has everything paused.
 */
export function deleteEverything(files: BackupFiles, asked: Session = openSession()): Promise<DeletionOutcome> {
  return withEverythingPaused(async () => {
    asked.check();
    const stored = await request(files);
    if (stored) return finish(files, stored === REQUEST_UNSURE);
    if (stored === false) return 'unchanged';
    // A later launch may find the request and act on it, so nothing may be recorded until that is known.
    if (deletionState() === null) setDeletionState('unfinished');
    return 'unresolved';
  }, true);
}

/**
 * At launch, before anything else is read, and from its screen: finishes a
 * deletion that was interrupted. `null` when there is none. Never begins one:
 * a request that is damaged (`unclear`) or could not be looked for (`unknown`)
 * deletes nothing.
 *
 * The request is read only once nothing else can be running. One read before
 * may already have been carried out, and records made since.
 */
export function resumeDeletion(files: BackupFiles): Promise<DeletionOutcome | 'unclear' | 'unknown' | null> {
  return onceEverythingPaused(async () => {
    let text: string | null;
    try {
      text = await files.readDeletion();
    } catch {
      setDeletionState('unknown');
      return 'unknown';
    }
    if (isRequest(text)) return finish(files, text === REQUEST_UNSURE);
    if (text === null) onReopen(() => setDeletionState(null));
    else setDeletionState('unclear');
    return text === null ? null : 'unclear';
  });
}

/** Leaves an `unclear` deletion, keeping whatever is stored. Resolves whether that worked. */
export function keepRecords(files: BackupFiles): Promise<boolean> {
  return onceEverythingPaused(async () => {
    if (deletionState() !== 'unclear') return false;
    await files.removeDeletion().catch(() => undefined);
    if ((await files.readDeletion().catch(() => REQUEST)) !== null) return false;
    onReopen(() => setDeletionState(null));
    return true;
  });
}
