/**
 * Backing up everything VITA stores, and putting a backup back.
 *
 * ## Restoring replaces; it never merges
 *
 * A backup is a whole history. Merging two would mean deciding, record by
 * record, which version of someone's health history is true, and getting that
 * wrong duplicates or loses records. So a restore makes the phone hold exactly
 * what the backup holds, nothing more, after the person has agreed to replace
 * what is there. Restoring the same backup twice gives the same result.
 *
 * ## The restore contract
 *
 * 1. **Check** the whole file. Every line and the checksum chain are verified,
 *    every image is written to this restore's own staging folder and checked.
 *    Nothing in use has been touched; a bad file stops here.
 * 2. **Record** what is there now, every value and every image checksum, in a
 *    journal. It is published (written aside, read back, renamed into place)
 *    and checked as a journal before anything changes. A value that is listed
 *    but cannot be read stops the restore here.
 * 3. **Swap**: current images aside into this restore's own folder, staged
 *    images in, stored values replaced.
 * 4. **Verify** the result against the backup, value by value and image by image.
 * 5. **Mark it final** with a marker naming this restore and its journal.
 *    Only now is it a restore that happened; the journal and set-aside images
 *    are then deleted, and if deleting fails that is only tidying, never undone.
 *
 * If 2–5 fails, the journal puts every value and image back, and both are
 * verified against it. While a journal without its marker remains, the
 * restore is **unresolved**: the journal can still replace what is stored, so
 * every write stays refused (`writeGate.ts`) and the app shows only the
 * recovery screen until it is settled, by trying again or at the next launch.
 *
 * A journal VITA cannot fully check is never used to change anything.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetSession, withEverythingPaused } from '../daily/safeList';
import { NAMESPACE } from '../daily/keys';
import { setRestoreUnresolved } from '../daily/writeGate';
import {
  BACKUP_EXTENSION,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  CUT_SHORT,
  DAMAGED,
  InvalidBackupError,
  MAX_BACKUP_BYTES,
  MAX_KEYS,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS,
  MAX_VALUE_CHARS,
  MAX_VALUES_CHARS,
  SHA256_HEX,
  SPACE_MARGIN_BYTES,
  TOO_LARGE,
  asciiJson,
  chainEntry,
  chainHash,
  isBackedUpKey,
  isPhotoPath,
  readHeader,
  readItem,
  sha256,
} from './format';
import { OPERATION_ID, previousFolder, stagedFolder, type BackupFiles } from './files';

/* ── what a set of records holds ──────────────────────────────────────── */

export type BackupSummary = {
  journeys: number;
  activeJourneys: number;
  weighIns: number;
  photos: number;
  /** Image files, including any that no photo record names. */
  photoFiles: number;
  /** Photo records whose image file is not there. */
  missingPhotoFiles: number;
  foodEntries: number;
  waterEntries: number;
  routines: number;
  customPeptides: number;
  administrations: number;
  routineAnswers: number;
  goals: number;
  /** Display choices and layout. */
  settings: number;
  /** Stored values VITA cannot read. Kept as they are, in both directions. */
  unreadable: number;
};

const ns = (rest: string) => `${NAMESPACE}:${rest}`;

export function summarize(values: ReadonlyMap<string, string>, photoFiles: readonly string[]): BackupSummary {
  const summary: BackupSummary = {
    journeys: 0,
    activeJourneys: 0,
    weighIns: 0,
    photos: 0,
    photoFiles: photoFiles.length,
    missingPhotoFiles: 0,
    foodEntries: 0,
    waterEntries: 0,
    routines: 0,
    customPeptides: 0,
    administrations: 0,
    routineAnswers: 0,
    goals: 0,
    settings: 0,
    unreadable: 0,
  };
  const files = new Set(photoFiles);
  for (const [key, text] of values) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      summary.unreadable += 1;
      continue;
    }
    const list = Array.isArray(value) ? (value as Record<string, unknown>[]) : null;
    const count = (field: keyof BackupSummary) => {
      if (list) summary[field] += list.length;
      else summary.unreadable += 1;
    };
    if (key === ns('journey:journeys')) {
      count('journeys');
      summary.activeJourneys += list?.filter((journey) => journey?.status === 'active').length ?? 0;
    } else if (key === ns('journey:weight')) count('weighIns');
    else if (key === ns('journey:photos')) {
      count('photos');
      summary.missingPhotoFiles += list?.filter((photo) => typeof photo?.file === 'string' && !files.has(photo.file)).length ?? 0;
    } else if (key.startsWith(ns('foodlog:'))) count('foodEntries');
    else if (key.startsWith(ns('water:log:'))) count('waterEntries');
    else if (key.startsWith(ns('peptides:routine:log:'))) count('routineAnswers');
    else if (key.startsWith(ns('peptides:log:'))) count('administrations');
    else if (key === ns('peptides:setups')) count('routines');
    else if (key === ns('peptides:customdefs')) count('customPeptides');
    else if (key === ns('targets') || key === ns('water:goal')) summary.goals += 1;
    else summary.settings += 1;
  }
  return summary;
}

/** A stored value was listed but could not be read, so a complete copy cannot be made. */
class IncompleteReadError extends Error {}

/**
 * Every backed-up value as stored. Throws rather than leave out a key that
 * was listed and then could not be read: a copy missing it is not complete.
 */
async function storedValues(): Promise<Map<string, string>> {
  const keys = (await AsyncStorage.getAllKeys()).filter(isBackedUpKey).sort();
  const pairs = await AsyncStorage.multiGet(keys);
  const values = new Map<string, string>();
  for (const [key, value] of pairs) {
    if (typeof value !== 'string') throw new IncompleteReadError(key);
    values.set(key, value);
  }
  if (values.size !== keys.length || keys.some((key) => !values.has(key))) throw new IncompleteReadError('listed keys');
  return values;
}

/** What a backup made now would hold. */
export async function summarizeDevice(files: BackupFiles): Promise<BackupSummary> {
  return summarize(await storedValues(), await files.list('photos'));
}

/* ── creating a backup ─────────────────────────────────────────────────── */

export type CreatedBackup = { uri: string; name: string; summary: BackupSummary };

/** Why a backup was not made, in words for the person. Nothing was changed. */
export class BackupNotMadeError extends Error {}

const NO_SPACE_TO_BACK_UP = "There isn't enough free space on this iPhone to create a backup. Nothing was changed.";
const TOO_LARGE_TO_BACK_UP =
  'Your records are larger than a VITA backup can hold, so no backup was made. Nothing was changed.';
const UNREADABLE_RECORDS = "VITA couldn't read all of your records, so no backup was made. Nothing was changed.";

export function backupName(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `VITA backup ${day} ${pad(now.getHours())}${pad(now.getMinutes())}.${BACKUP_EXTENSION}`;
}

const valuesChars = (values: ReadonlyMap<string, string>) => [...values].reduce((total, [key, text]) => total + key.length + text.length, 0);

export function createBackup(files: BackupFiles, app: string, now = new Date()): Promise<CreatedBackup> {
  // Paused, so the records and images in it are from the same moment.
  return withEverythingPaused(async () => {
    let values: Map<string, string>;
    try {
      values = await storedValues();
    } catch (error) {
      throw error instanceof IncompleteReadError ? new BackupNotMadeError(UNREADABLE_RECORDS) : error;
    }
    const photos = await files.list('photos');
    // Never write a backup that VITA would refuse to restore.
    const tooLarge =
      values.size > MAX_KEYS ||
      photos.length > MAX_PHOTOS ||
      valuesChars(values) > MAX_VALUES_CHARS ||
      [...values.values()].some((text) => text.length > MAX_VALUE_CHARS);
    if (tooLarge) throw new BackupNotMadeError(TOO_LARGE_TO_BACK_UP);
    const photoBytes = await files.folderBytes('photos');
    const expected = Math.ceil((photoBytes * 4) / 3) + valuesChars(values) * 2;
    if (expected > MAX_BACKUP_BYTES) throw new BackupNotMadeError(TOO_LARGE_TO_BACK_UP);
    const free = await files.freeSpace();
    if (free !== null && free < expected + SPACE_MARGIN_BYTES) throw new BackupNotMadeError(NO_SPACE_TO_BACK_UP);

    const name = backupName(now);
    const writer = await files.createBackup(name);
    try {
      const header = asciiJson({ t: BACKUP_FORMAT, v: BACKUP_VERSION, createdAt: now.toISOString(), app });
      const entries: string[] = [];
      await writer.append(`${header}\n`);
      for (const [key, text] of values) {
        const h = sha256(text);
        entries.push(chainEntry({ t: 'key', k: key, h }));
        await writer.append(`${asciiJson({ t: 'key', k: key, v: text, h })}\n`);
      }
      for (const path of photos) {
        const data = await files.readBase64('photos', path);
        if (data.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4) throw new BackupNotMadeError(TOO_LARGE_TO_BACK_UP);
        const h = await files.digest('photos', path);
        entries.push(chainEntry({ t: 'photo', f: path, h }));
        await writer.append(`${asciiJson({ t: 'photo', f: path, d: data, h })}\n`);
      }
      const end = { t: 'end', keys: values.size, photos: photos.length, h: chainHash(header, entries, values.size, photos.length) };
      await writer.append(`${asciiJson(end)}\n`);
      return { uri: await writer.finish(), name, summary: summarize(values, photos) };
    } catch (error) {
      // An unfinished file still holds health records.
      await files.discardBackup(writer.uri).catch(() => undefined);
      throw error;
    }
  });
}

/* ── checking a backup ─────────────────────────────────────────────────── */

/** A backup that has been checked in full, with its images staged. Nothing in use has changed. */
export type CheckedBackup = {
  /** This restore's id: its staged images, and later its journal, belong to it. */
  id: string;
  createdAt: string;
  app: string;
  values: Map<string, string>;
  photos: Map<string, string>;
  summary: BackupSummary;
};

const UNREADABLE_FILE = "VITA couldn't read this file. Nothing was changed.";
const NO_SPACE_TO_CHECK = "There isn't enough free space on this iPhone to check this backup. Nothing was changed.";

function newOperationId(): string {
  const random = () => Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, '0');
  return `${Date.now().toString(36)}${random()}${random()}`;
}

export async function checkBackup(files: BackupFiles, uri: string): Promise<CheckedBackup> {
  const id = newOperationId();
  const staged = stagedFolder(id);
  let reader: Awaited<ReturnType<BackupFiles['openBackup']>> | null = null;
  try {
    const size = await files.fileBytes(uri);
    if (size !== null && size > MAX_BACKUP_BYTES) throw new InvalidBackupError(TOO_LARGE);
    const free = await files.freeSpace();
    // The staged images take about three quarters of the file.
    if (size !== null && free !== null && free < Math.ceil(size * 0.75) + SPACE_MARGIN_BYTES) {
      throw new InvalidBackupError(NO_SPACE_TO_CHECK);
    }

    reader = await files.openBackup(uri);
    const first = await reader.next();
    const header = readHeader(first);
    const entries: string[] = [];
    const values = new Map<string, string>();
    const photos = new Map<string, string>();
    let chars = 0;
    for (let line = await reader.next(); ; line = await reader.next()) {
      if (line === null) throw new InvalidBackupError(CUT_SHORT);
      const item = readItem(line);
      if (item.t === 'end') {
        const complete =
          item.keys === values.size &&
          item.photos === photos.size &&
          item.h === chainHash(first!, entries, item.keys, item.photos);
        for (let rest = await reader.next(); rest !== null; rest = await reader.next()) {
          if (rest !== '') throw new InvalidBackupError(DAMAGED);
        }
        if (!complete) throw new InvalidBackupError(DAMAGED);
        break;
      }
      entries.push(chainEntry(item));
      if (item.t === 'key') {
        if (values.has(item.k)) throw new InvalidBackupError(DAMAGED);
        chars += item.k.length + item.v.length;
        if (values.size >= MAX_KEYS || chars > MAX_VALUES_CHARS) throw new InvalidBackupError(TOO_LARGE);
        values.set(item.k, item.v);
      } else {
        if (photos.has(item.f)) throw new InvalidBackupError(DAMAGED);
        if (photos.size >= MAX_PHOTOS) throw new InvalidBackupError(TOO_LARGE);
        await files.writeBase64(staged, item.f, item.d);
        if ((await files.digest(staged, item.f)) !== item.h) throw new InvalidBackupError(DAMAGED);
        photos.set(item.f, item.h);
      }
    }
    return { id, createdAt: header.createdAt, app: header.app, values, photos, summary: summarize(values, [...photos.keys()]) };
  } catch (error) {
    await files.removeOperation(id).catch(() => undefined);
    if (error instanceof InvalidBackupError) throw error;
    throw new InvalidBackupError(UNREADABLE_FILE);
  } finally {
    reader?.close();
  }
}

/**
 * Leaves a restore before it began: its staged images go. Never while a
 * journal may belong to it, because then the restore owns those files.
 */
export async function discardCheckedBackup(files: BackupFiles, backup: Pick<CheckedBackup, 'id'>): Promise<void> {
  const text = await files.readJournal();
  if (text !== null && (readJournal(text)?.id ?? backup.id) === backup.id) return;
  await files.removeOperation(backup.id);
}

/* ── the journal ───────────────────────────────────────────────────────── */

const JOURNAL_FORMAT = 'vita-restore-journal';
const JOURNAL_VERSION = 2;

type Journal = {
  format: typeof JOURNAL_FORMAT;
  v: typeof JOURNAL_VERSION;
  /** The restore this journal belongs to, and whose folders it may use. */
  id: string;
  createdAt: string;
  /** Whether there was a photo folder. Without one, a restored folder is removed on the way back. */
  hadPhotos: boolean;
  /** Every image there was, with its checksum, so putting them back can be verified. */
  previousPhotos: [string, string][];
  /** Every backed-up stored value there was, as stored. */
  previous: [string, string][];
  /** Checksum of everything above, so a damaged journal is never used. */
  h: string;
};

const journalHash = (journal: Omit<Journal, 'h'>) =>
  sha256(
    asciiJson([
      journal.format,
      journal.v,
      journal.id,
      journal.createdAt,
      journal.hadPhotos,
      journal.previousPhotos,
      journal.previous,
    ]),
  );

const isPairList = (value: unknown, valid: (pair: [string, string]) => boolean): value is [string, string][] => {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return false;
    if (seen.has(pair[0]) || !valid(pair as [string, string])) return false;
    seen.add(pair[0]);
  }
  return true;
};

/**
 * The journal, if every part of it is as VITA writes one: its version, every
 * field and type, only VITA's keys and photo paths, each once, a restore id,
 * and a checksum that matches. Anything else is `null`, and is never used.
 */
function readJournal(text: string): Journal | null {
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    value = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const fields = ['format', 'v', 'id', 'createdAt', 'hadPhotos', 'previousPhotos', 'previous', 'h'];
  if (Object.keys(value).length !== fields.length || fields.some((field) => !(field in value))) return null;
  if (value.format !== JOURNAL_FORMAT || value.v !== JOURNAL_VERSION) return null;
  if (typeof value.id !== 'string' || !OPERATION_ID.test(value.id)) return null;
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) return null;
  if (typeof value.hadPhotos !== 'boolean' || typeof value.h !== 'string') return null;
  if (!isPairList(value.previous, ([key]) => isBackedUpKey(key))) return null;
  if (!isPairList(value.previousPhotos, ([path, hash]) => isPhotoPath(path) && SHA256_HEX.test(hash))) return null;
  if (!value.hadPhotos && value.previousPhotos.length > 0) return null;
  const journal = value as unknown as Journal;
  return journalHash(journal) === journal.h ? journal : null;
}

const markerText = (journal: Journal) => asciiJson({ t: 'vita-restore-done', id: journal.id, h: journal.h });

/* ── restoring ─────────────────────────────────────────────────────────── */

/**
 * `restored`: the phone now holds the backup, verified and marked final.
 * `unchanged`: it did not happen; everything was put back and verified.
 * `unresolved`: it could not be finished or settled. The journal still
 * decides what the records should be, so nothing may change until it is
 * settled: the app shows the recovery screen.
 */
export type RestoreOutcome = 'restored' | 'unchanged' | 'unresolved';

async function storedMatches(expected: ReadonlyMap<string, string>): Promise<boolean> {
  const now = await storedValues();
  return now.size === expected.size && [...expected].every(([key, text]) => now.get(key) === text);
}

/** Whether the images in use are exactly `expected`, by name and by checksum. */
async function photosMatch(files: BackupFiles, expected: ReadonlyMap<string, string>): Promise<boolean> {
  const paths = await files.list('photos');
  if (paths.length !== expected.size || paths.some((path) => !expected.has(path))) return false;
  for (const path of paths) if ((await files.digest('photos', path)) !== expected.get(path)) return false;
  return true;
}

async function replaceStored(values: Iterable<[string, string]>) {
  const current = (await AsyncStorage.getAllKeys()).filter(isBackedUpKey);
  if (current.length) await AsyncStorage.multiRemove(current);
  const next = [...values];
  if (next.length) await AsyncStorage.multiSet(next);
}

/**
 * Puts back every value and image the journal recorded, from wherever the
 * restore had got to, and verifies both. True only when both match.
 * Doing it again gives the same result.
 */
async function putBack(files: BackupFiles, journal: Journal): Promise<boolean> {
  try {
    await replaceStored(journal.previous);
    const aside = previousFolder(journal.id);
    // Only this restore's own folder can hold the images it set aside.
    if (await files.exists(aside)) {
      await files.remove('photos');
      await files.move(aside, 'photos');
    } else if (!journal.hadPhotos) {
      // There were none, so anything here came from the backup.
      await files.remove('photos');
    }
    // Otherwise they were never moved, and the check below says whether they are all there.
    return (await storedMatches(new Map(journal.previous))) && (await photosMatch(files, new Map(journal.previousPhotos)));
  } catch {
    return false;
  }
}

/** After putting everything back: the journal goes, then the restore's own folder. True once the journal is gone. */
async function closeUndone(files: BackupFiles, journal: Journal): Promise<boolean> {
  try {
    await files.removeJournal();
  } catch {
    return false;
  }
  await files.removeOperation(journal.id).catch(() => undefined);
  return true;
}

/**
 * After a restore is marked final: only tidying. The journal goes first, so
 * the marker that makes it final is never deleted while the journal remains.
 * Whatever cannot be deleted now is deleted later; nothing is undone.
 */
async function tidyFinished(files: BackupFiles, journal: Journal) {
  try {
    await files.removeJournal();
  } catch {
    return;
  }
  await files.removeOperation(journal.id).catch(() => undefined);
}

/** Deletes every restore's files that no journal relies on. Best effort. */
async function tidyOperations(files: BackupFiles, keep?: string) {
  try {
    const text = await files.readJournal();
    if (text !== null && readJournal(text) === null) return;
    const owner = text === null ? undefined : readJournal(text)!.id;
    for (const id of await files.operations()) {
      if (id !== keep && id !== owner) await files.removeOperation(id).catch(() => undefined);
    }
  } catch {
    // Tried again at the next launch.
  }
}

/** Puts things back after a failed swap, and says how it ended. */
async function undo(files: BackupFiles, journal: Journal): Promise<RestoreOutcome> {
  try {
    // A marker that was written, even if it did not read back, would make this restore final.
    await files.removeMarker(journal.id);
  } catch {
    setRestoreUnresolved(true);
    return 'unresolved';
  }
  if ((await putBack(files, journal)) && (await closeUndone(files, journal))) return 'unchanged';
  setRestoreUnresolved(true);
  return 'unresolved';
}

type Settled = 'none' | 'restored' | 'unchanged' | 'unresolved' | 'untrusted';

/**
 * Settles whatever journal is there. A journal with this restore's valid
 * marker is final, so it is only tidied. One without is put back, but only
 * when `mayPutBack`: at launch or from the recovery screen, when nothing has
 * been saved since. One that cannot be fully checked changes nothing. Every
 * journal left unsettled leaves VITA unresolved.
 */
async function settleJournal(files: BackupFiles, mayPutBack: boolean): Promise<Settled> {
  try {
    const text = await files.readJournal();
    if (text === null) {
      setRestoreUnresolved(false);
      return 'none';
    }
    const journal = readJournal(text);
    if (!journal) {
      setRestoreUnresolved(true);
      return 'untrusted';
    }
    if ((await files.readMarker(journal.id)) === markerText(journal)) {
      await tidyFinished(files, journal);
      setRestoreUnresolved(false);
      return 'restored';
    }
    if (mayPutBack && (await putBack(files, journal)) && (await closeUndone(files, journal))) {
      setRestoreUnresolved(false);
      return 'unchanged';
    }
  } catch {
    // Not known how far it got: the journal stays in charge.
  }
  setRestoreUnresolved(true);
  return 'unresolved';
}

export function restoreBackup(files: BackupFiles, backup: CheckedBackup): Promise<RestoreOutcome> {
  return withEverythingPaused(async () => {
    // An earlier restore that is final but not tidied is tidied first. Any
    // other journal should not exist while changes are allowed; if one does,
    // VITA stops and asks, rather than put back over what was saved since.
    const earlier = await settleJournal(files, false);
    if (earlier === 'unresolved' || earlier === 'untrusted') return 'unresolved';
    // This restore's staged images go whenever it ends before the swap.
    const notStarted = async (): Promise<RestoreOutcome> => {
      await files.removeOperation(backup.id).catch(() => undefined);
      return 'unchanged';
    };
    if ((await files.readJournal().catch(() => 'unknown')) !== null) return notStarted();
    await tidyOperations(files, backup.id);

    // 2. Record what is there now, and publish it.
    let journal: Journal;
    try {
      const paths = await files.list('photos');
      const previousPhotos: [string, string][] = [];
      for (const path of paths) previousPhotos.push([path, await files.digest('photos', path)]);
      const body: Omit<Journal, 'h'> = {
        format: JOURNAL_FORMAT,
        v: JOURNAL_VERSION,
        id: backup.id,
        createdAt: new Date().toISOString(),
        hadPhotos: await files.exists('photos'),
        previousPhotos,
        previous: [...(await storedValues())],
      };
      journal = { ...body, h: journalHash(body) };
      await files.publishJournal(JSON.stringify(journal));
      // What a later launch would read must be what was meant.
      const published = await files.readJournal();
      if (published === null || readJournal(published)?.h !== journal.h) throw new Error('The journal is not as written.');
    } catch {
      // Nothing has changed yet. There was no journal before this restore,
      // so any there now is this one's, readable or not, and must go before
      // anything else may change.
      try {
        if ((await files.readJournal()) !== null) await files.removeJournal();
      } catch {
        setRestoreUnresolved(true);
        return 'unresolved';
      }
      return notStarted();
    }

    // 3–5. Swap, verify, mark final.
    try {
      if (journal.hadPhotos) await files.move('photos', previousFolder(journal.id));
      if (backup.photos.size > 0) await files.move(stagedFolder(journal.id), 'photos');
      await replaceStored(backup.values);
      const same = (await storedMatches(backup.values)) && (await photosMatch(files, backup.photos));
      if (!same) throw new Error('The restored records are not what the backup holds.');
      await files.writeMarker(journal.id, markerText(journal));
    } catch {
      return undo(files, journal);
    }

    // Final. What remains is tidying, which never undoes it.
    forgetSession();
    await tidyFinished(files, journal);
    return 'restored';
  });
}

/* ── at launch, and from the recovery screen ──────────────────────────── */

/**
 * `untrusted`: there is a journal VITA cannot fully check, so it changed nothing.
 * The rest as for `restoreBackup`. `null` when there was nothing to settle.
 */
export type RecoveryOutcome = RestoreOutcome | 'untrusted';

/**
 * Before any record is read: settles a restore that never finished, and
 * deletes files no restore needs any more. Also from the recovery screen's
 * Try Again.
 */
export async function recoverInterruptedRestore(files: BackupFiles): Promise<RecoveryOutcome | null> {
  try {
    const settled = await settleJournal(files, true);
    if (settled !== 'unresolved' && settled !== 'untrusted') {
      await tidyOperations(files);
      await files.clearOutgoing().catch(() => undefined);
    }
    return settled === 'none' ? null : settled;
  } catch {
    setRestoreUnresolved(true);
    return 'unresolved';
  }
}

/**
 * The person's choice, from the recovery screen, to stop trying to settle a
 * restore and keep the records and photos exactly as they are now. Only the
 * journal is deleted; no record or photo in use is touched.
 */
export async function keepRecordsAsTheyAre(files: BackupFiles): Promise<boolean> {
  try {
    await files.removeJournal();
  } catch {
    return false;
  }
  setRestoreUnresolved(false);
  await tidyOperations(files);
  return true;
}
