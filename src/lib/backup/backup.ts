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
 * 5. **Mark it final** with a marker naming this restore and its journal,
 *    then delete the journal. Only once the journal is seen to be gone does
 *    VITA say it is restored, and accept changes again.
 *
 * If 2–4 fails, or the marker cannot be written, the journal puts every value
 * and image back, and both are verified against it.
 *
 * **While any journal remains, final or not, the restore is unresolved**:
 * every write stays refused (`writeGate.ts`) and the app shows only the
 * recovery screen, until trying again or the next launch settles it. So
 * nothing recorded after a restore can ever be behind a journal that could
 * roll back over it.
 *
 * Whether a restore finished does not rest on the marker alone. The journal
 * also names the result it was meant to have, so a finished restore whose
 * marker is lost or damaged is still recognised. A journal VITA cannot fully
 * check, or a damaged marker beside records that are not that result, changes
 * nothing, and everything is kept.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { UnreadableDataError, allKeys, flushIndex, readTexts, settleStorage } from '../daily/storage';
import { forgetSession, onceEverythingPaused, openSession, sessionEra, withEverythingPaused, type Session } from '../daily/safeList';
import { NAMESPACE } from '../daily/keys';
import {
  RefusedError,
  deletionState,
  guardWrite,
  isRestoreUnresolved,
  onReopen,
  setRestoreUnresolved,
  writeRefusal,
} from '../daily/writeGate';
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
import { OPERATION_ID, newOperationId, previousFolder, stagedFolder, type BackupFiles } from './files';
import { anyStored, forgetUnread, keepEvidence, noteMissing, noteReplaced } from './installed';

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
    else if (key.startsWith(ns('unfinished'))) continue; // Notes about changes, not records.
    else if (key === ns('targets') || key === ns('water:goal')) summary.goals += 1;
    else summary.settings += 1;
  }
  return summary;
}

/**
 * Every backed-up value as stored. Throws rather than leave out a key that
 * was listed and then could not be read, at any time since the app opened: a
 * copy missing it is not complete.
 */
const storedValues = async () => readTexts((await allKeys()).filter(isBackedUpKey).sort());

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
const UNSETTLED_RECORDS =
  "An earlier change couldn't be saved, and VITA can't tell what iOS stored, so no backup was made. Nothing was changed. Make sure this iPhone has free space, then close VITA completely and open it again.";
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
    await settleStorage().catch(() => {
      throw new BackupNotMadeError(UNSETTLED_RECORDS);
    });
    let values: Map<string, string>;
    try {
      values = await storedValues();
    } catch (error) {
      if (error instanceof UnreadableDataError) throw new BackupNotMadeError(UNREADABLE_RECORDS);
      throw error;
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
  /** The `sessionEra` it was chosen and checked in. It may replace only what was there then. */
  era: number;
  createdAt: string;
  app: string;
  values: Map<string, string>;
  photos: Map<string, string>;
  summary: BackupSummary;
};

const UNREADABLE_FILE = "VITA couldn't read this file. Nothing was changed.";
const NO_SPACE_TO_CHECK = "There isn't enough free space on this iPhone to check this backup. Nothing was changed.";

export async function checkBackup(files: BackupFiles, uri: string): Promise<CheckedBackup> {
  // What it stages would be cleaned up with what is being settled now.
  const refusal = writeRefusal();
  if (refusal) throw new RefusedError(refusal);
  const id = newOperationId();
  const staged = stagedFolder(id);
  const era = sessionEra();
  // Not paused, as it changes nothing in use. But if everything is deleted meanwhile, it may not add images after that.
  const stage = (path: string, data: string) =>
    guardWrite(async () => {
      if (sessionEra() !== era) throw new Error('Everything was replaced or deleted since.');
      await files.writeBase64(staged, path, data);
    });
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
        await stage(item.f, item.d);
        if ((await files.digest(staged, item.f)) !== item.h) throw new InvalidBackupError(DAMAGED);
        photos.set(item.f, item.h);
      }
    }
    return { id, era, createdAt: header.createdAt, app: header.app, values, photos, summary: summarize(values, [...photos.keys()]) };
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
const JOURNAL_VERSION = 3;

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
  /** What the phone holds once this restore is finished (see `contentHash`). */
  result: string;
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
      journal.result,
    ]),
  );

/** One checksum for a whole set of stored values and images, by key, file name and content. */
function contentHash(values: ReadonlyMap<string, string>, photos: ReadonlyMap<string, string>): string {
  const sorted = (pairs: [string, string][]) => pairs.sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(
    asciiJson([sorted([...values].map(([key, text]): [string, string] => [key, sha256(text)])), sorted([...photos])]),
  );
}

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
  const fields = ['format', 'v', 'id', 'createdAt', 'hadPhotos', 'previousPhotos', 'previous', 'result', 'h'];
  if (Object.keys(value).length !== fields.length || fields.some((field) => !(field in value))) return null;
  if (value.format !== JOURNAL_FORMAT || value.v !== JOURNAL_VERSION) return null;
  if (typeof value.id !== 'string' || !OPERATION_ID.test(value.id)) return null;
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) return null;
  if (typeof value.hadPhotos !== 'boolean' || typeof value.h !== 'string') return null;
  if (typeof value.result !== 'string' || !SHA256_HEX.test(value.result)) return null;
  if (!isPairList(value.previous, ([key]) => isBackedUpKey(key))) return null;
  if (!isPairList(value.previousPhotos, ([path, hash]) => isPhotoPath(path) && SHA256_HEX.test(hash))) return null;
  if (!value.hadPhotos && value.previousPhotos.length > 0) return null;
  const journal = value as unknown as Journal;
  return journalHash(journal) === journal.h ? journal : null;
}

const markerText = (journal: Journal) => asciiJson({ t: 'vita-restore-done', id: journal.id, h: journal.h });

/* ── restoring ─────────────────────────────────────────────────────────── */

/**
 * `restored`: the phone now holds the backup, verified, and its journal is gone.
 * `unchanged`: it did not happen; everything was put back and verified.
 * `unresolved`: it could not be finished or settled, or its journal could not
 * be deleted. Nothing may change until it is: the app shows the recovery screen.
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

async function replaceStored(files: BackupFiles, values: Iterable<[string, string]>) {
  const current = (await AsyncStorage.getAllKeys()).filter(isBackedUpKey);
  if (current.length) await AsyncStorage.multiRemove(current);
  const next = [...values];
  if (next.length) await AsyncStorage.multiSet(next);
  // What follows reads from memory, so the index must be on disk by now.
  await flushIndex();
  await forgetUnread(files);
}

/**
 * Puts back every value and image the journal recorded, from wherever the
 * restore had got to, and verifies both. True only when both match.
 * Doing it again gives the same result.
 */
async function putBack(files: BackupFiles, journal: Journal): Promise<boolean> {
  try {
    await replaceStored(files, journal.previous);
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

/**
 * Deletes the journal, and says whether it is gone: by looking, because a
 * deletion can report failure and have worked, or the reverse.
 */
async function journalGone(files: BackupFiles): Promise<boolean> {
  await files.removeJournal().catch(() => undefined);
  return files.readJournal().then(
    (text) => text === null,
    () => false,
  );
}

/**
 * Ends a restore whose records are settled, finished or put back. The journal
 * goes first, so its marker and the images it set aside are never deleted
 * while it remains. True once the journal is gone, when changes are safe again.
 */
async function close(files: BackupFiles, journal: Journal): Promise<boolean> {
  if (!(await journalGone(files))) return false;
  await files.removeOperation(journal.id).catch(() => undefined);
  return true;
}

/** Whether what is stored now is exactly what this restore was meant to leave. */
async function holdsResult(files: BackupFiles, journal: Journal): Promise<boolean> {
  let values: Map<string, string>;
  try {
    values = await storedValues();
  } catch (error) {
    if (error instanceof UnreadableDataError) return false;
    throw error;
  }
  const photos = new Map<string, string>();
  for (const path of await files.list('photos')) photos.set(path, await files.digest('photos', path));
  return contentHash(values, photos) === journal.result;
}

/**
 * The same, where no marker says that all of it was stored. iOS may answer with
 * long values it failed to write, so they count only once they are written.
 */
async function storedResult(files: BackupFiles, journal: Journal): Promise<boolean> {
  if (!(await holdsResult(files, journal))) return false;
  const values = [...(await storedValues())];
  if (values.length > 0) await AsyncStorage.multiSet(values);
  await flushIndex();
  return true;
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
  if ((await putBack(files, journal)) && (await close(files, journal))) return 'unchanged';
  setRestoreUnresolved(true);
  return 'unresolved';
}

type Settled = 'none' | 'restored' | 'unchanged' | 'unresolved' | 'untrusted';

/**
 * Settles whatever journal is there. Every journal left behind leaves VITA
 * unresolved. If none is, that is for the caller to say, once all else it does
 * is done: from then on the app is open.
 *
 * - Its marker is valid, or the phone holds exactly its result: finished, so
 *   it is only closed. If the records are gone since, that is not said to be a
 *   restore: `findRecords` tells the person, as nothing here can.
 * - No marker, and not its result: it stopped partway, so it is put back, but
 *   only when `mayPutBack`: at launch or from the recovery screen, where
 *   nothing can have been saved since.
 * - A damaged marker, and not its result: it may have finished and something
 *   changed since. Changes nothing, like a journal that cannot be checked.
 */
async function settleJournal(files: BackupFiles, mayPutBack: boolean): Promise<Settled> {
  try {
    const text = await files.readJournal();
    if (text === null) return 'none';
    const journal = readJournal(text);
    if (!journal) {
      setRestoreUnresolved(true);
      return 'untrusted';
    }
    await noteReplaced(
      files,
      journal.previous.map(([key]) => key),
    );
    const marker = await files.readMarker(journal.id);
    if (marker === markerText(journal) || (await storedResult(files, journal))) {
      // Nothing could be recorded or deleted since, so if there is nothing now, iOS has lost it.
      const lost = !(await anyStored()) && !(await holdsResult(files, journal));
      if (lost) await noteMissing(files);
      else await keepEvidence(files);
      if (await close(files, journal)) {
        forgetSession();
        return lost ? 'none' : 'restored';
      }
    } else if (marker !== null) {
      setRestoreUnresolved(true);
      return 'untrusted';
    } else if (mayPutBack && (await putBack(files, journal)) && (await close(files, journal))) {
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
    // It was chosen to replace records that are gone. What is here now came after, and nobody agreed to replace that.
    if (backup.era !== sessionEra()) {
      throw new RefusedError('Everything in VITA was deleted or replaced since this backup was checked. Nothing was changed. Choose the backup again to restore it.');
    }
    // No journal should exist while changes are allowed. If one does, only a
    // finished restore is closed; otherwise VITA stops, rather than put back
    // over what was saved since.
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
      // The journal must hold what is stored, not what iOS only has in memory.
      await settleStorage();
      await noteReplaced(files, backup.values.keys());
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
        result: contentHash(backup.values, backup.photos),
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
      if (!(await journalGone(files))) {
        setRestoreUnresolved(true);
        return 'unresolved';
      }
      return notStarted();
    }

    // 3–5. Swap, verify, mark final.
    try {
      if (journal.hadPhotos) await files.move('photos', previousFolder(journal.id));
      if (backup.photos.size > 0) await files.move(stagedFolder(journal.id), 'photos');
      await replaceStored(files, backup.values);
      const same = (await storedMatches(backup.values)) && (await photosMatch(files, backup.photos));
      if (!same) throw new Error('The restored records are not what the backup holds.');
      await files.writeMarker(journal.id, markerText(journal));
    } catch {
      return undo(files, journal);
    }

    // Finished, and never undone from here. But while its journal remains,
    // nothing may be recorded that a later launch could mistake it over.
    forgetSession();
    if (await close(files, journal)) return 'restored';
    setRestoreUnresolved(true);
    return 'unresolved';
  });
}

/* ── at launch, and from the recovery screen ──────────────────────────── */

/**
 * `untrusted`: there is a journal or marker VITA cannot fully check, so it changed nothing.
 * The rest as for `restoreBackup`. `null` when there was nothing to settle.
 */
export type RecoveryOutcome = RestoreOutcome | 'untrusted';

/**
 * Before any record is read: settles a restore that never finished, and
 * deletes files no restore needs any more. Also from the recovery screen's
 * Try Again, whose press counts only while `asked` lasts.
 *
 * Everything stays paused until the cleanup is over too. It deletes whole
 * folders, which the app would by then be putting new files in.
 */
export function recoverInterruptedRestore(files: BackupFiles, asked: Session = openSession()): Promise<RecoveryOutcome | null> {
  return onceEverythingPaused(async () => {
    asked.check();
    // Its journal could bring back what is being deleted.
    if (deletionState()) return 'unresolved';
    try {
      const settled = await settleJournal(files, true);
      if (settled === 'unresolved' || settled === 'untrusted') return settled;
      await tidyOperations(files);
      await files.clearOutgoing().catch(() => undefined);
      // VITA has its own copy of every photo it saved, and nothing is being picked now.
      for (const folder of ['picked', 'chosen'] as const) await files.clearOwned(folder).catch(() => undefined);
      // What the app held before is of records that may have been put back since.
      if (isRestoreUnresolved()) forgetSession();
      onReopen(() => setRestoreUnresolved(false));
      return settled === 'none' ? null : settled;
    } catch {
      setRestoreUnresolved(true);
      return 'unresolved';
    }
  });
}
