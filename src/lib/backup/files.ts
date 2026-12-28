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
 *   Documents/vita-installed.json             VITA has kept records here (see `installed.ts`)
 *   Documents/vita-writes/<id>.json           what a value held, until a change to it is confirmed (see `installed.ts`)
 *   Caches/vita-backup/                       a backup being handed over
 *   Caches/vita-chosen/                       a backup chosen to restore, until it is restored or left
 *   Caches/ImagePicker/                       the photo picker's own copies of photos chosen for VITA
 *
 * Each restore has its own `<id>`, so files left by an earlier one can never
 * be taken for the current one's. Backup files are written to the cache
 * folder and deleted once shared.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { Share } from 'react-native';
import { openSession } from '../daily/safeList';
import { BACKUP_FORMAT, InvalidBackupError, MAX_LINE_CHARS, TOO_LARGE } from './format';

/** The images in use, or one restore's own folders. */
export type PhotoFolder = 'photos' | `staged:${string}` | `previous:${string}`;
export const stagedFolder = (id: string): PhotoFolder => `staged:${id}`;
export const previousFolder = (id: string): PhotoFolder => `previous:${id}`;

/** A restore's id: also a folder name, so nothing that could be a path. */
export const OPERATION_ID = /^[a-z0-9]{12,40}$/;

/** A name nothing had before, so a cleanup that comes late can never mean something newer. */
export function newOperationId(): string {
  const random = () => Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, '0');
  return `${Date.now().toString(36)}${random()}${random()}`;
}

/** Every folder that is only VITA's, whatever is in it. */
export type OwnedFolder = 'photos' | 'restores' | 'outgoing' | 'chosen' | 'picked' | 'writes';
export const OWNED_FOLDERS: readonly OwnedFolder[] = ['restores', 'outgoing', 'chosen', 'picked', 'writes', 'photos'];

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
   * Whether iOS's temporary folder holds a VITA backup, whatever its name.
   * Only looks: in Expo Go that folder is shared with other projects, and
   * nothing about such a file shows which of them it is for.
   */
  otherBackupCopies(): Promise<'none' | 'left' | 'unknown'>;

  /** What says that everything is to be deleted, or `null`. Throws if that cannot be told. */
  readDeletion(): Promise<string | null>;
  /** Puts it in place: written aside, read back, renamed. */
  publishDeletion(text: string): Promise<void>;
  removeDeletion(): Promise<void>;

  /** The evidence that VITA has kept records here, or `null`. Throws if that cannot be told. */
  readInstalled(): Promise<string | null>;
  /** Puts it in place: written aside, read back, renamed. */
  publishInstalled(text: string): Promise<void>;
  removeInstalled(): Promise<void>;

  /** The id of every value kept until a change to it is confirmed. Throws if that cannot be told. */
  keptWrites(): Promise<string[]>;
  readWrite(id: string): Promise<string>;
  /** Puts one in place: written aside, read back, renamed. */
  keepWrite(id: string, text: string): Promise<void>;
  /** Deletes one. Throws unless it is gone. */
  dropWrite(id: string): Promise<void>;
}

/* ── on the phone ──────────────────────────────────────────────────── */

const RESTORE = 'vita-restore';
const OUTGOING = 'vita-backup';
const CHOSEN = 'vita-chosen';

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
const INSTALLED = 'vita-installed.json';
const WRITES = 'vita-writes';
const writeFile = (id: string, ending: 'json' | 'new') => new File(Paths.document, WRITES, `${id}.${ending}`);
const owned: Record<OwnedFolder, () => [Directory, string]> = {
  photos: () => [Paths.document, 'journey-photos'],
  writes: () => [Paths.document, WRITES],
  restores: () => [Paths.document, RESTORE],
  outgoing: () => [Paths.cache, OUTGOING],
  chosen: () => [Paths.cache, CHOSEN],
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

/* Small files of VITA's own, beside everything else. */
const readNote = async (name: string) => (listed(Paths.document, name) ? new File(Paths.document, name).text() : null);
/**
 * iOS cannot rename over a file, so for a moment while one is replaced only
 * the new one is there: whole, as `<name>.next`. A first one has nothing to
 * replace and can be cut short, so where `.next` is ever read it is written
 * under another `ending`, which nothing reads.
 */
async function publishNote(name: string, text: string, ending = 'next') {
  const target = new File(Paths.document, name);
  const aside = new File(Paths.document, `${name}.next`);
  if (aside.exists) {
    // One left when a replacement was cut short may be the only one.
    if (target.exists) aside.delete();
    else await new File(Paths.document, `${name}.next`).move(target);
  }
  const own = `${name}.${new File(Paths.document, name).exists ? 'next' : ending}`;
  const next = new File(Paths.document, own);
  try {
    await next.write(text);
    if ((await new File(Paths.document, own).text()) !== text) throw new Error('It did not read back.');
  } catch (error) {
    deleteQuietly(next);
    throw error;
  }
  const replaced = new File(Paths.document, name);
  if (replaced.exists) replaced.delete();
  // A rename: it is either all there or not there.
  await next.move(replaced);
}
async function removeNote(name: string) {
  for (const each of [name, `${name}.next`, `${name}.new`]) {
    const file = new File(Paths.document, each);
    if (file.exists) file.delete();
  }
}

const CHUNK = 1 << 20;

/** Whether a file begins as every VITA backup does. */
async function isBackup(file: File): Promise<boolean> {
  const handle = file.open();
  try {
    const bytes = await handle.readBytes(64);
    return String.fromCharCode(...bytes).startsWith(`{"t":"${BACKUP_FORMAT}"`);
  } finally {
    handle.close();
  }
}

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
    // Its own folder: two backups made in the same minute have the same name.
    const own = new Directory(outgoing, newOperationId());
    own.create({ intermediates: true });
    const file = new File(own, name);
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

  async otherBackupCopies() {
    const temporary = temporaryFolder();
    if (!temporary) return 'unknown';
    let found: 'none' | 'unknown' = 'none';
    for (const inbox of new Directory(temporary).list()) {
      if (!(inbox instanceof Directory) || !inbox.name.endsWith('-Inbox')) continue;
      for (const file of inbox.list()) {
        if (!(file instanceof File)) continue;
        try {
          if (await isBackup(file)) return 'left';
        } catch {
          found = 'unknown';
        }
      }
    }
    return found;
  },

  readDeletion: () => readNote(DELETION),
  publishDeletion: (text) => publishNote(DELETION, text),
  removeDeletion: () => removeNote(DELETION),
  // Taken for missing, it would say that nothing was ever kept here.
  readInstalled: async () => (await readNote(INSTALLED)) ?? readNote(`${INSTALLED}.next`),
  publishInstalled: (text) => publishNote(INSTALLED, text, 'new'),
  removeInstalled: () => removeNote(INSTALLED),

  async keptWrites() {
    if (!listed(Paths.document, WRITES)) return [];
    const names = new Directory(Paths.document, WRITES).list().map((item) => item.name);
    return names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length));
  },
  readWrite: (id) => writeFile(id, 'json').text(),
  async keepWrite(id, text) {
    new Directory(Paths.document, WRITES).create({ intermediates: true, idempotent: true });
    const aside = writeFile(id, 'new');
    try {
      await aside.write(text);
      if ((await writeFile(id, 'new').text()) !== text) throw new Error('It did not read back.');
      await aside.move(writeFile(id, 'json'));
    } catch (error) {
      deleteQuietly(writeFile(id, 'new'));
      throw error;
    }
  },
  async dropWrite(id) {
    const file = writeFile(id, 'json');
    if (file.exists) file.delete();
    if ((await this.keptWrites()).includes(id)) throw new Error('It is still there.');
  },
};

/* ── handing a backup to the person, and taking one back ────────────── */

/**
 * Opens the system file picker. `null` if they cancel. The original is never
 * touched: iOS hands over a copy, in a temporary folder VITA may be sharing.
 * It is moved at once into VITA's own, under a name used only once, so from
 * then on whose it is does not have to be guessed.
 */
export async function pickBackupFile(): Promise<string | null> {
  const session = openSession();
  const picked = await File.pickFileAsync({ mimeTypes: ['*/*'] });
  if (picked.canceled) return null;
  const given = new File(picked.result.uri);
  const own = new Directory(Paths.cache, CHOSEN, newOperationId());
  const chosen = new File(own, 'chosen');
  const isCopy = isPickedCopy(given.uri);
  try {
    // Not after everything was deleted: it would be one more thing to delete.
    await session.write(async () => {
      own.create({ intermediates: true, idempotent: true });
      if (isCopy) await given.move(chosen);
      else await given.copy(chosen);
    });
  } catch (error) {
    await discardPickedBackup(chosen.uri);
    throw error;
  } finally {
    // This very file was made for VITA just now. If it stays, `otherBackupCopies` finds it.
    if (isCopy) deleteQuietly(new File(picked.result.uri));
  }
  return chosen.uri;
}

function deleteQuietly(file: File | Directory): boolean {
  try {
    if (file.exists) file.delete();
    return true;
  } catch {
    return false;
  }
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
 * The folders where the picker's copy of a chosen file can be: the app's own
 * temporary folder and VITA's cache. Nothing outside them is ever deleted as
 * a "picked copy".
 */
function pickedCopyFolders(): string[] {
  const temporary = temporaryFolder();
  return temporary ? [Paths.cache.uri, temporary] : [Paths.cache.uri];
}

/**
 * The app container's `tmp/`, beside its `Documents/`. In Expo Go, VITA's own
 * documents are further down inside that. `null` if they are somewhere else.
 */
function temporaryFolder(): string | null {
  const documents = `${Paths.document.uri}/`;
  const at = documents.indexOf('/Documents/');
  return at < 0 ? null : `${documents.slice(0, at)}/tmp/`;
}

/** iOS writes the same folder with and without `/private`. */
const plain = (uri: string) => uri.replace(/^file:\/\/\/private\/var\//, 'file:///var/');

/** Whether `uri`, just handed over by the picker, is the kind of copy it makes for VITA, and not an original. */
export function isPickedCopy(uri: string, folders = pickedCopyFolders()): boolean {
  return folders.some((root) => isInside(plain(uri), plain(root)));
}

/** Copies that could not be deleted yet. Each later discard tries them again. Their names are never used twice. */
const undeleted = new Set<string>();

/** Deletes a chosen backup once used: only from VITA's own folder, never a file elsewhere. */
export async function discardPickedBackup(uri: string): Promise<void> {
  for (const target of new Set([uri, ...undeleted])) {
    if (!isInside(target, new Directory(Paths.cache, CHOSEN).uri)) continue;
    // It holds health records: keep trying whenever another is discarded.
    if (deleteQuietly(new File(target).parentDirectory)) undeleted.delete(target);
    else undeleted.add(target);
  }
}
