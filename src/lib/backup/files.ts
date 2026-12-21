/**
 * The files a backup and a restore touch, behind one small interface so the
 * logic can be tested without a phone.
 *
 * Folders, all in VITA's own app storage:
 *
 *   photos    Documents/journey-photos      the images VITA owns (see `journey/photos/fileStore.ts`)
 *   staged    Documents/vita-restore/staged images from a backup, checked, not yet in use
 *   previous  Documents/vita-restore/previous the images a restore replaced, until it is confirmed
 *
 * The restore journal is `Documents/vita-restore/journal.json`. Backup files
 * are written to the cache folder and deleted once shared.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { Share } from 'react-native';

export type PhotoFolder = 'photos' | 'staged' | 'previous';

export interface BackupWriter {
  append(text: string): Promise<void>;
  /** Finishes the file and returns where it is. */
  finish(): Promise<string>;
}

export interface BackupFiles {
  /** Relative paths of every file in a folder, `journeyId/name.ext`. `[]` when it does not exist. */
  list(folder: PhotoFolder): Promise<string[]>;
  readBase64(folder: PhotoFolder, path: string): Promise<string>;
  writeBase64(folder: PhotoFolder, path: string, data: string): Promise<void>;
  /** SHA-256 of the file's bytes, lowercase hex. */
  digest(folder: PhotoFolder, path: string): Promise<string>;
  exists(folder: PhotoFolder): Promise<boolean>;
  remove(folder: PhotoFolder): Promise<void>;
  /** Renames a whole folder. `to` must not exist. */
  move(from: PhotoFolder, to: PhotoFolder): Promise<void>;

  readJournal(): Promise<string | null>;
  writeJournal(text: string): Promise<void>;
  removeJournal(): Promise<void>;

  createBackup(name: string): Promise<BackupWriter>;
  /** Reads a backup a line at a time. `null` at the end. */
  openBackup(uri: string): Promise<{ next(): Promise<string | null>; close(): void }>;
  /** Deletes a backup this app wrote or was handed. */
  discardBackup(uri: string): Promise<void>;
}

/* ── on the phone ──────────────────────────────────────────────────── */

const RESTORE = 'vita-restore';
const OUTGOING = 'vita-backup';

function folder(name: PhotoFolder): Directory {
  if (name === 'photos') return new Directory(Paths.document, 'journey-photos');
  return new Directory(Paths.document, RESTORE, name);
}
const fileIn = (name: PhotoFolder, path: string) => new File(folder(name), ...path.split('/'));
const journal = () => new File(Paths.document, RESTORE, 'journal.json');

const CHUNK = 1 << 20;

export const deviceBackupFiles: BackupFiles = {
  async list(name) {
    const root = folder(name);
    if (!root.exists) return [];
    const paths: string[] = [];
    for (const journey of root.list()) {
      if (!(journey instanceof Directory)) continue;
      for (const item of journey.list()) {
        if (item instanceof File) paths.push(`${journey.name}/${item.name}`);
      }
    }
    return paths.sort();
  },

  readBase64: (name, path) => fileIn(name, path).base64(),

  async writeBase64(name, path, data) {
    const file = fileIn(name, path);
    file.parentDirectory.create({ intermediates: true, idempotent: true });
    await file.write(data, { encoding: 'base64' });
  },

  async digest(name, path) {
    return (await fileIn(name, path).digest('SHA-256')).toLowerCase();
  },

  async exists(name) {
    return folder(name).exists;
  },

  async remove(name) {
    const target = folder(name);
    if (target.exists) target.delete();
  },

  async move(from, to) {
    const destination = folder(to);
    // Moving onto a folder that exists would put one inside the other.
    if (destination.exists) throw new Error(`${to} is already there`);
    destination.parentDirectory.create({ intermediates: true, idempotent: true });
    await folder(from).move(destination);
  },

  async readJournal() {
    const file = journal();
    return file.exists ? file.text() : null;
  },

  async writeJournal(text) {
    const file = journal();
    file.parentDirectory.create({ intermediates: true, idempotent: true });
    await file.write(text);
  },

  async removeJournal() {
    const file = journal();
    if (file.exists) file.delete();
  },

  async createBackup(name) {
    const outgoing = new Directory(Paths.cache, OUTGOING);
    // Anything left from an earlier backup goes first: these files hold health records.
    if (outgoing.exists) outgoing.delete();
    outgoing.create({ intermediates: true });
    const file = new File(outgoing, name);
    file.create();
    return {
      append: (text) => file.write(text, { append: true }),
      finish: async () => file.uri,
    };
  },

  async openBackup(uri) {
    const handle = new File(uri).open();
    let pending = '';
    let done = false;
    const lines: string[] = [];
    return {
      async next() {
        while (lines.length === 0 && !done) {
          const bytes = await handle.readBytes(CHUNK);
          if (bytes.length === 0) {
            done = true;
            if (pending) lines.push(pending);
            break;
          }
          let text = '';
          for (let at = 0; at < bytes.length; at += 8192) {
            text += String.fromCharCode(...bytes.subarray(at, at + 8192));
          }
          const parts = (pending + text).split('\n');
          pending = parts.pop()!;
          lines.push(...parts);
        }
        return lines.shift() ?? null;
      },
      close: () => handle.close(),
    };
  },

  async discardBackup(uri) {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
};

/* ── handing a backup to the person, and taking one back ────────────── */

/** Opens the system file picker. `null` if they cancel. iOS hands over a copy; the original is never touched. */
export async function pickBackupFile(): Promise<string | null> {
  const picked = await File.pickFileAsync({ mimeTypes: ['*/*'] });
  return picked.canceled ? null : picked.result.uri;
}

/** Opens the share sheet for a finished backup, where it can be saved to Files or sent elsewhere. */
export async function shareBackup(uri: string): Promise<void> {
  await Share.share({ url: uri });
}

/** Deletes a picked backup once used, but only VITA's own temporary copy, never a file elsewhere. */
export async function discardPickedBackup(uri: string): Promise<void> {
  const file = new File(uri);
  const temporary = file.uri.startsWith(Paths.cache.uri) || file.uri.includes('/tmp/');
  if (temporary && file.exists) file.delete();
}
