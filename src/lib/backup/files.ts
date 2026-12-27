/**
 * The files a backup and a restore touch, behind one small interface so the
 * logic can be tested without a phone.
 *
 * Everything is in VITA's own app storage:
 *
 *   Documents/journey-photos/                 the images VITA owns (see `journey/photos/fileStore.ts`)
 *   Documents/vita-restore/<id>/staged/       one restore's images from the backup, checked, not yet in use
 *   Documents/vita-restore/<id>/previous/     the images that restore replaced, until it is settled
 *   Documents/vita-restore/<id>/done.json     written once that restore is verified: it is final
 *   Documents/vita-restore/journal.json       the restore in progress, and everything it replaced
 *   Documents/vita-deletion.json              the person asked to delete everything, and it is not finished
 *   Caches/vita-backup/                       a backup being handed over
 *   Caches/ImagePicker/                       the photo picker's own copies of photos chosen for VITA
 *
 * Each restore has its own `<id>`, so files left by an earlier one can never
 * be taken for the current one's. Backup files are written to the cache
 * folder and deleted once shared.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { Share } from 'react-native';
import { BACKUP_EXTENSION, InvalidBackupError, MAX_LINE_CHARS, TOO_LARGE } from './format';

/** The images in use, or one restore's own folders. */
export type PhotoFolder = 'photos' | `staged:${string}` | `previous:${string}`;
export const stagedFolder = (id: string): PhotoFolder => `staged:${id}`;
export const previousFolder = (id: string): PhotoFolder => `previous:${id}`;

/** A restore's id: also a folder name, so nothing that could be a path. */
export const OPERATION_ID = /^[a-z0-9]{12,40}$/;

/** Every folder that is only VITA's, whatever is in it. */
export type OwnedFolder = 'photos' | 'restores' | 'outgoing' | 'picked';
export const OWNED_FOLDERS: readonly OwnedFolder[] = ['restores', 'outgoing', 'picked', 'photos'];

export interface BackupWriter {
  /** Where the file is being written, so a failed one can be deleted. */
  uri: string;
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
  /** Renames a whole folder. Throws if `to` exists. */
  move(from: PhotoFolder, to: PhotoFolder): Promise<void>;
  /** The bytes every file in a folder takes. */
  folderBytes(folder: PhotoFolder): Promise<number>;

  /** The id of every restore that has files on the phone. */
  operations(): Promise<string[]>;
  /** Deletes everything one restore left: its staged and set-aside images, and its marker. */
  removeOperation(id: string): Promise<void>;
  readMarker(id: string): Promise<string | null>;
  /** Writes a restore's marker and reads it back. Throws if it does not read back the same. */
  writeMarker(id: string, text: string): Promise<void>;
  removeMarker(id: string): Promise<void>;

  readJournal(): Promise<string | null>;
  /**
   * Puts the journal in place: written aside, read back, moved into place,
   * read back again. Throws if a journal is already there, or any step
   * fails; then no journal it wrote is left.
   */
  publishJournal(text: string): Promise<void>;
  removeJournal(): Promise<void>;

  /** Free space on the phone in bytes, or `null` if it cannot be told. */
  freeSpace(): Promise<number | null>;
  /** A file's size in bytes, or `null` if it cannot be told. */
  fileBytes(uri: string): Promise<number | null>;

  /** Starts a backup file, after deleting any left from before. */
  createBackup(name: string): Promise<BackupWriter>;
  /** Reads a backup a line at a time. `null` at the end. Throws `InvalidBackupError` for a line too long to be VITA's. */
  openBackup(uri: string): Promise<{ next(): Promise<string | null>; close(): void }>;
  /** Deletes a backup this app wrote. */
  discardBackup(uri: string): Promise<void>;
  /** Deletes every backup this app wrote and still holds: they hold health records. */
  clearOutgoing(): Promise<void>;

  /** Deletes one of VITA's own folders and everything in it, known to VITA or not. */
  clearOwned(folder: OwnedFolder): Promise<void>;
  /** Whether that folder is still there. Throws if that cannot be told. */
  ownedLeft(folder: OwnedFolder): Promise<boolean>;
  /**
   * Deletes the copies iOS made of backups picked to restore. Those are in a
   * temporary folder that is not only VITA's, so only VITA backups go.
   * Resolves whether it could look, and none is left.
   */
  clearPickedBackups(): Promise<boolean>;

  /** What says that everything is to be deleted, or `null`. Throws if that cannot be told. */
  readDeletion(): Promise<string | null>;
  /** Puts it in place: written aside, read back, renamed. */
  publishDeletion(text: string): Promise<void>;
  removeDeletion(): Promise<void>;
}

/* ── on the phone ──────────────────────────────────────────────────── */

const RESTORE = 'vita-restore';
const OUTGOING = 'vita-backup';

function operationFolder(id: string): Directory {
  if (!OPERATION_ID.test(id)) throw new Error('Not a restore id.');
  return new Directory(Paths.document, RESTORE, id);
}

function folder(name: PhotoFolder): Directory {
  if (name === 'photos') return new Directory(Paths.document, 'journey-photos');
  const [part, id] = name.split(':');
  return new Directory(operationFolder(id), part === 'staged' ? 'staged' : 'previous');
}
const fileIn = (name: PhotoFolder, path: string) => new File(folder(name), ...path.split('/'));
const restoreFile = (name: string) => new File(Paths.document, RESTORE, name);
const marker = (id: string) => new File(operationFolder(id), 'done.json');

const DELETION = 'vita-deletion.json';
const owned: Record<OwnedFolder, () => [Directory, string]> = {
  photos: () => [Paths.document, 'journey-photos'],
  restores: () => [Paths.document, RESTORE],
  outgoing: () => [Paths.cache, OUTGOING],
  picked: () => [Paths.cache, 'ImagePicker'],
};
/**
 * Whether something is there, by listing the folder it is in: `exists` also
 * says no when iOS does not let VITA look.
 */
const listed = (parent: Directory, name: string) => {
  // iOS may not have made the folder yet. Where VITA merely cannot look, making it fails, and so does this.
  if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
  return parent.list().some((item) => item.name === name);
};

const CHUNK = 1 << 20;

function filesIn(root: Directory): File[] {
  if (!root.exists) return [];
  const found: File[] = [];
  for (const journey of root.list()) {
    if (!(journey instanceof Directory)) continue;
    for (const item of journey.list()) if (item instanceof File) found.push(item);
  }
  return found;
}

export const deviceBackupFiles: BackupFiles = {
  async list(name) {
    return filesIn(folder(name))
      .map((file) => `${file.parentDirectory.name}/${file.name}`)
      .sort();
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

  async folderBytes(name) {
    return filesIn(folder(name)).reduce((total, file) => total + (file.size ?? 0), 0);
  },

  async operations() {
    const root = new Directory(Paths.document, RESTORE);
    if (!root.exists) return [];
    return root
      .list()
      .filter((item): item is Directory => item instanceof Directory && OPERATION_ID.test(item.name))
      .map((item) => item.name);
  },

  async removeOperation(id) {
    const target = operationFolder(id);
    if (target.exists) target.delete();
  },

  async readMarker(id) {
    const file = marker(id);
    return file.exists ? file.text() : null;
  },

  async writeMarker(id, text) {
    const file = marker(id);
    file.parentDirectory.create({ intermediates: true, idempotent: true });
    await file.write(text);
    if ((await marker(id).text()) !== text) throw new Error('The marker did not read back.');
  },

  async removeMarker(id) {
    const file = marker(id);
    if (file.exists) file.delete();
  },

  async readJournal() {
    const file = restoreFile('journal.json');
    return file.exists ? file.text() : null;
  },

  async publishJournal(text) {
    const target = restoreFile('journal.json');
    if (target.exists) throw new Error('A journal is already there.');
    const aside = restoreFile('journal.next');
    aside.parentDirectory.create({ intermediates: true, idempotent: true });
    try {
      if (aside.exists) aside.delete();
      await aside.write(text);
      if ((await restoreFile('journal.next').text()) !== text) throw new Error('The journal did not read back.');
      // A rename: the journal is either all there or not there.
      await aside.move(target);
      if ((await restoreFile('journal.json').text()) !== text) throw new Error('The journal did not read back.');
    } catch (error) {
      // A move can land and still report failure, so look for both. Neither was here before.
      for (const name of ['journal.json', 'journal.next']) {
        const left = restoreFile(name);
        if (left.exists) left.delete();
      }
      throw error;
    }
  },

  async removeJournal() {
    const file = restoreFile('journal.json');
    if (file.exists) file.delete();
    const aside = restoreFile('journal.next');
    if (aside.exists) aside.delete();
  },

  async freeSpace() {
    const free = Paths.availableDiskSpace;
    return Number.isFinite(free) && free > 0 ? free : null;
  },

  async fileBytes(uri) {
    const size = new File(uri).size;
    return typeof size === 'number' && Number.isFinite(size) ? size : null;
  },

  async createBackup(name) {
    const outgoing = new Directory(Paths.cache, OUTGOING);
    // Anything left from an earlier backup goes first: these files hold health records.
    if (outgoing.exists) outgoing.delete();
    outgoing.create({ intermediates: true });
    const file = new File(outgoing, name);
    file.create();
    return {
      uri: file.uri,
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
          // No line of VITA's is this long, so this is not a backup to keep reading.
          if (pending.length > MAX_LINE_CHARS) throw new InvalidBackupError(TOO_LARGE);
          lines.push(...parts);
        }
        return lines.shift() ?? null;
      },
      close: () => handle.close(),
    };
  },

  async discardBackup(uri) {
    const file = new File(uri);
    if (isInside(file.uri, new Directory(Paths.cache, OUTGOING).uri) && file.exists) file.delete();
  },

  async clearOutgoing() {
    const outgoing = new Directory(Paths.cache, OUTGOING);
    if (outgoing.exists) outgoing.delete();
  },

  async clearOwned(name) {
    const target = new Directory(...owned[name]());
    if (target.exists) target.delete();
  },

  async ownedLeft(name) {
    return listed(...owned[name]());
  },

  async clearPickedBackups() {
    const temporary = temporaryFolder();
    if (!temporary) return false;
    let clear = true;
    for (const inbox of new Directory(temporary).list()) {
      if (!(inbox instanceof Directory) || !inbox.name.endsWith('-Inbox')) continue;
      for (const file of inbox.list()) {
        if (!(file instanceof File) || !file.name.endsWith(`.${BACKUP_EXTENSION}`)) continue;
        try {
          file.delete();
        } catch {
          clear = false;
        }
      }
    }
    return clear;
  },

  async readDeletion() {
    return listed(Paths.document, DELETION) ? new File(Paths.document, DELETION).text() : null;
  },

  async publishDeletion(text) {
    const aside = new File(Paths.document, `${DELETION}.next`);
    if (aside.exists) aside.delete();
    await aside.write(text);
    if ((await new File(Paths.document, `${DELETION}.next`).text()) !== text) throw new Error('It did not read back.');
    const target = new File(Paths.document, DELETION);
    if (target.exists) target.delete();
    // A rename: it is either all there or not there.
    await aside.move(target);
  },

  async removeDeletion() {
    for (const name of [DELETION, `${DELETION}.next`]) {
      const file = new File(Paths.document, name);
      if (file.exists) file.delete();
    }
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

/** Whether `uri` is a file inside `folderUri`, by its plain path: no `..`, no escapes. */
export function isInside(uri: string, folderUri: string): boolean {
  const root = folderUri.endsWith('/') ? folderUri : `${folderUri}/`;
  if (!uri.startsWith(root) || uri.length === root.length) return false;
  const rest = uri.slice(root.length);
  return !rest.split('/').some((part) => part === '' || part === '.' || part === '..' || /%2e|%2f|%5c/i.test(part));
}

/**
 * The folders where the picker's copy of a chosen file can be: VITA's own
 * temporary folder (the app container's `tmp/`, beside `Documents/`) and its
 * cache. Nothing outside them is ever deleted as a "picked copy".
 */
function pickedCopyFolders(): string[] {
  const temporary = temporaryFolder();
  return temporary ? [Paths.cache.uri, temporary] : [Paths.cache.uri];
}

/** `null` where VITA's documents are not directly in the app's own container, as Expo Go may have it. */
function temporaryFolder(): string | null {
  const documents = Paths.document.uri;
  const container = documents.replace(/Documents\/?$/, '');
  return container === documents ? null : `${container}tmp/`;
}

/** Copies that could not be deleted yet. Each later discard tries them again. */
const undeleted = new Set<string>();

/** Whether `uri` is the kind of copy the picker makes for VITA, which VITA may delete. */
export function isPickedCopy(uri: string, folders = pickedCopyFolders()): boolean {
  return folders.some((root) => isInside(uri, root));
}

/** Deletes a picked backup once used, but only VITA's own temporary copy, never a file elsewhere. */
export async function discardPickedBackup(uri: string): Promise<void> {
  for (const target of new Set([uri, ...undeleted])) {
    if (!isPickedCopy(target)) {
      undeleted.delete(target);
      continue;
    }
    try {
      const file = new File(target);
      if (file.exists) file.delete();
      undeleted.delete(target);
    } catch {
      // It holds health records: keep trying whenever another is discarded.
      undeleted.add(target);
    }
  }
}
