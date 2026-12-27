/**
 * Deleting everything VITA keeps on this phone.
 *
 * ## What goes
 *
 * Every stored value of VITA's, whether or not VITA can read, show or name it,
 * and every folder that is only VITA's: photos, restores and their journal, a
 * backup being handed over, and the photo picker's copies. Whole folders and a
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
 * This removes files and values through iOS. It does not overwrite the storage
 * they were in, and does not reach backups kept elsewhere.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetSession, withEverythingPaused } from '../daily/safeList';
import { deletionState, setDeletionState, setRestoreUnresolved } from '../daily/writeGate';
import { OWNED_FOLDERS, type BackupFiles } from './files';

/** The whole of it, so a damaged one is never taken for the person's request. */
const REQUEST = '{"t":"vita-deletion","v":1}';

/** Every version's values, not only this one's. */
const OWN_KEYS = 'vita:';
const CHECK = `${OWN_KEYS}deletion-check`;

/**
 * `deleted`: all of it is seen to be gone.
 * `copies-left`: the same, except that iOS may still hold a temporary copy of a backup that was picked to restore.
 * `unchanged`: it did not begin, and nothing was deleted.
 * `unresolved`: some of it may be gone. Nothing can be recorded until it is finished.
 */
export type DeletionOutcome = 'deleted' | 'copies-left' | 'unchanged' | 'unresolved';

const ownKeys = async () => (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(OWN_KEYS));

/** Rejects unless every value of VITA's is gone from the phone, and not only from memory. */
async function clearStored(): Promise<void> {
  const keys = await ownKeys();
  // It can report failure and have worked, or the reverse. What follows finds out.
  if (keys.length > 0) await AsyncStorage.multiRemove(keys).catch(() => undefined);
  if ((await ownKeys()).length > 0) throw new Error('Some values are still stored.');
  if ((await AsyncStorage.getAllKeys()).length === 0) {
    // Also deletes values its index lost track of, which no list shows.
    await AsyncStorage.clear();
  } else {
    // iOS answers from memory, so a list without them does not prove the index
    // on disk has let them go. Storing something writes that index again.
    await AsyncStorage.setItem(CHECK, '1');
    await AsyncStorage.removeItem(CHECK);
  }
  if ((await ownKeys()).length > 0) throw new Error('Some values are still stored.');
}

/** Deletes all of it, then looks. Resolves whether it is all gone; never rejects. */
async function erase(files: BackupFiles): Promise<boolean> {
  for (const folder of OWNED_FOLDERS) await files.clearOwned(folder).catch(() => undefined);
  let gone = await clearStored().then(
    () => true,
    () => false,
  );
  for (const folder of OWNED_FOLDERS) if (await files.ownedLeft(folder).catch(() => true)) gone = false;
  return gone;
}

async function finish(files: BackupFiles): Promise<DeletionOutcome> {
  setDeletionState('running');
  const copiesGone = await files.clearPickedBackups().catch(() => false);
  if (await erase(files)) {
    await files.removeDeletion().catch(() => undefined);
    // While it is there, a later launch would delete whatever was recorded since.
    if ((await files.readDeletion().catch(() => REQUEST)) === null) {
      forgetSession();
      setRestoreUnresolved(false);
      setDeletionState(null);
      return copiesGone ? 'deleted' : 'copies-left';
    }
  }
  setDeletionState('unfinished');
  return 'unresolved';
}

/**
 * Stores the person's request. `false` if it is not there, so nothing may be
 * deleted; `null` if that cannot be told.
 */
async function request(files: BackupFiles): Promise<boolean | null> {
  const before = deletionState();
  let stored: string | null;
  try {
    stored = await files.readDeletion();
    if (stored === REQUEST) return true;
    await files.publishDeletion(REQUEST).catch(() => undefined);
    stored = await files.readDeletion();
  } catch {
    stored = 'unknown';
  }
  if (stored === REQUEST) return true;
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
 * asked and confirmed. Rejects with `RefusedError` while a backup or restore
 * is running.
 */
export function deleteEverything(files: BackupFiles): Promise<DeletionOutcome> {
  return withEverythingPaused(async () => {
    const stored = await request(files);
    if (stored) return finish(files);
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
 */
export async function resumeDeletion(files: BackupFiles): Promise<DeletionOutcome | 'unclear' | 'unknown' | null> {
  let text: string | null;
  try {
    text = await files.readDeletion();
  } catch {
    setDeletionState('unknown');
    return 'unknown';
  }
  if (text === REQUEST) return withEverythingPaused(() => finish(files), true);
  setDeletionState(text === null ? null : 'unclear');
  return text === null ? null : 'unclear';
}

/** Leaves an `unclear` deletion, keeping whatever is stored. Resolves whether that worked. */
export async function keepRecords(files: BackupFiles): Promise<boolean> {
  if (deletionState() !== 'unclear') return false;
  await files.removeDeletion().catch(() => undefined);
  if ((await files.readDeletion().catch(() => REQUEST)) !== null) return false;
  setDeletionState(null);
  return true;
}
