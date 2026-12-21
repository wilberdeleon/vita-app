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
 * ## In stages, so a failure leaves things as they were
 *
 * 1. **Check** the whole file. Every line is verified, every image is written
 *    to a staging folder and checked against its checksum. Nothing in use has
 *    been touched; a bad file stops here.
 * 2. **Record** everything that is there now in a journal file, before any change.
 * 3. **Swap**: current images aside, staged images in, stored values replaced.
 * 4. **Verify** the result against the backup, value by value and image by image.
 * 5. **Confirm**: delete the journal and the set-aside images.
 *
 * If 3 or 4 fails, the journal puts everything back and that is verified too.
 * If the app is closed first, the journal is still there at the next launch,
 * and `recoverInterruptedRestore` puts everything back then. Only after step 5
 * is the restore final.
 *
 * Every other change waits or is refused while this runs (`withEverythingPaused`).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { forgetSession, withEverythingPaused } from '../daily/safeList';
import { NAMESPACE } from '../daily/keys';
import {
  BACKUP_EXTENSION,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  CUT_SHORT,
  DAMAGED,
  InvalidBackupError,
  asciiJson,
  isBackedUpKey,
  readHeader,
  readItem,
  sha256,
} from './format';
import type { BackupFiles } from './files';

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

async function storedValues(): Promise<Map<string, string>> {
  const keys = (await AsyncStorage.getAllKeys()).filter(isBackedUpKey).sort();
  const pairs = await AsyncStorage.multiGet(keys);
  return new Map(pairs.filter((pair): pair is [string, string] => pair[1] !== null));
}

/** What a backup made now would hold. */
export async function summarizeDevice(files: BackupFiles): Promise<BackupSummary> {
  return summarize(await storedValues(), await files.list('photos'));
}

/* ── creating a backup ─────────────────────────────────────────────────── */

export type CreatedBackup = { uri: string; name: string; summary: BackupSummary };

export function backupName(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `VITA backup ${day} ${pad(now.getHours())}${pad(now.getMinutes())}.${BACKUP_EXTENSION}`;
}

export function createBackup(files: BackupFiles, app: string, now = new Date()): Promise<CreatedBackup> {
  // Paused, so the records and images in it are from the same moment.
  return withEverythingPaused(async () => {
    const values = await storedValues();
    const photos = await files.list('photos');
    const name = backupName(now);
    const writer = await files.createBackup(name);
    const header = asciiJson({ t: BACKUP_FORMAT, v: BACKUP_VERSION, createdAt: now.toISOString(), app });
    const hashes: string[] = [header];
    await writer.append(`${header}\n`);
    for (const [key, text] of values) {
      const h = sha256(text);
      hashes.push(h);
      await writer.append(`${asciiJson({ t: 'key', k: key, v: text, h })}\n`);
    }
    for (const path of photos) {
      const h = await files.digest('photos', path);
      hashes.push(h);
      await writer.append(`${asciiJson({ t: 'photo', f: path, d: await files.readBase64('photos', path), h })}\n`);
    }
    await writer.append(`${asciiJson({ t: 'end', keys: values.size, photos: photos.length, h: sha256(hashes.join('\n')) })}\n`);
    return { uri: await writer.finish(), name, summary: summarize(values, photos) };
  });
}

/* ── checking a backup ─────────────────────────────────────────────────── */

/** A backup that has been checked in full, with its images staged. Nothing in use has changed. */
export type CheckedBackup = {
  createdAt: string;
  app: string;
  values: Map<string, string>;
  photos: Map<string, string>;
  summary: BackupSummary;
};

const UNREADABLE_FILE = "VITA couldn't read this file. Nothing was changed.";

export async function checkBackup(files: BackupFiles, uri: string): Promise<CheckedBackup> {
  await files.remove('staged');
  let reader: Awaited<ReturnType<BackupFiles['openBackup']>> | null = null;
  try {
    reader = await files.openBackup(uri);
    const first = await reader.next();
    const header = readHeader(first);
    const hashes: string[] = [first!];
    const values = new Map<string, string>();
    const photos = new Map<string, string>();
    for (let line = await reader.next(); ; line = await reader.next()) {
      if (line === null) throw new InvalidBackupError(CUT_SHORT);
      if (line === '') continue;
      const item = readItem(line);
      if (item.t === 'end') {
        const complete =
          item.keys === values.size && item.photos === photos.size && item.h === sha256(hashes.join('\n'));
        for (let rest = await reader.next(); rest !== null; rest = await reader.next()) {
          if (rest !== '') throw new InvalidBackupError(DAMAGED);
        }
        if (!complete) throw new InvalidBackupError(DAMAGED);
        break;
      }
      hashes.push(item.h);
      if (item.t === 'key') {
        if (values.has(item.k)) throw new InvalidBackupError(DAMAGED);
        values.set(item.k, item.v);
      } else {
        if (photos.has(item.f)) throw new InvalidBackupError(DAMAGED);
        await files.writeBase64('staged', item.f, item.d);
        if ((await files.digest('staged', item.f)) !== item.h.toLowerCase()) throw new InvalidBackupError(DAMAGED);
        photos.set(item.f, item.h.toLowerCase());
      }
    }
    return { createdAt: header.createdAt, app: header.app, values, photos, summary: summarize(values, [...photos.keys()]) };
  } catch (error) {
    await files.remove('staged').catch(() => undefined);
    if (error instanceof InvalidBackupError) throw error;
    throw new InvalidBackupError(UNREADABLE_FILE);
  } finally {
    reader?.close();
  }
}

/** Leaves the restore before it began. */
export async function discardCheckedBackup(files: BackupFiles): Promise<void> {
  await files.remove('staged');
}

/* ── restoring ─────────────────────────────────────────────────────────── */

type Journal = { phase: 'applying'; hadPhotos: boolean; previous: [string, string][] };

/**
 * `restored`: the phone now holds the backup, verified.
 * `unchanged`: it failed, and everything was put back and verified.
 * `unknown`: it failed and could not be put back. The journal stays, and the
 * next launch tries again; nothing may be deleted meanwhile.
 */
export type RestoreOutcome = 'restored' | 'unchanged' | 'unknown';

async function storedMatches(expected: ReadonlyMap<string, string>): Promise<boolean> {
  const now = await storedValues();
  return now.size === expected.size && [...expected].every(([key, text]) => now.get(key) === text);
}

async function replaceStored(values: Iterable<[string, string]>) {
  const current = (await AsyncStorage.getAllKeys()).filter(isBackedUpKey);
  if (current.length) await AsyncStorage.multiRemove(current);
  const next = [...values];
  if (next.length) await AsyncStorage.multiSet(next);
}

async function putBack(files: BackupFiles, journal: Journal): Promise<boolean> {
  try {
    await replaceStored(journal.previous);
    if (await files.exists('previous')) {
      await files.remove('photos');
      await files.move('previous', 'photos');
    } else if (!journal.hadPhotos) {
      await files.remove('photos');
    }
    await files.remove('staged');
    if (!(await storedMatches(new Map(journal.previous)))) return false;
  } catch {
    return false;
  }
  // Everything is back. A journal that cannot be removed only means the next
  // launch puts the same things back again.
  await files.removeJournal().catch(() => undefined);
  return true;
}

export function restoreBackup(files: BackupFiles, backup: CheckedBackup): Promise<RestoreOutcome> {
  return withEverythingPaused(async () => {
    // An earlier restore that could not be put back still needs its journal and set-aside images.
    if ((await files.readJournal()) !== null) return 'unknown';
    const journal: Journal = {
      phase: 'applying',
      hadPhotos: await files.exists('photos'),
      previous: [...(await storedValues())],
    };
    try {
      await files.writeJournal(JSON.stringify(journal));
    } catch {
      await files.removeJournal().catch(() => undefined);
      await files.remove('staged').catch(() => undefined);
      return 'unchanged';
    }

    try {
      await files.remove('previous');
      if (journal.hadPhotos) await files.move('photos', 'previous');
      if (backup.photos.size > 0) await files.move('staged', 'photos');
      await replaceStored(backup.values);

      const photos = await files.list('photos');
      const same =
        (await storedMatches(backup.values)) &&
        photos.length === backup.photos.size &&
        (await Promise.all(photos.map(async (path) => backup.photos.get(path) === (await files.digest('photos', path))))).every(Boolean);
      if (!same) throw new Error('The restored records are not what the backup holds.');
    } catch {
      return (await putBack(files, journal)) ? 'unchanged' : 'unknown';
    }

    try {
      await files.removeJournal();
    } catch {
      // Still recorded as unfinished, so the next launch would undo it: say so.
      return (await putBack(files, journal)) ? 'unchanged' : 'unknown';
    }
    await files.remove('previous').catch(() => undefined);
    forgetSession();
    return 'restored';
  });
}

/**
 * At launch, before any records are read: a restore that never finished is
 * undone. `null` when there was none.
 */
export async function recoverInterruptedRestore(files: BackupFiles): Promise<RestoreOutcome | null> {
  const text = await files.readJournal();
  if (text === null) {
    await files.remove('staged').catch(() => undefined);
    return null;
  }
  let journal: Journal;
  try {
    journal = JSON.parse(text) as Journal;
    if (journal.phase !== 'applying' || !Array.isArray(journal.previous)) throw new Error('unexpected journal');
  } catch {
    // Not something to guess about: leave every file where it is.
    return 'unknown';
  }
  return (await putBack(files, journal)) ? 'unchanged' : 'unknown';
}
