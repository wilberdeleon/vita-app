/**
 * Where progress-photo images live: VITA's own document storage (6.6).
 *
 * `Documents/journey-photos/<journeyId>/<photoId>.<ext>` — app-owned,
 * kept by the system (unlike the cache), and never visible to other apps.
 * Local only: nothing here uploads, syncs or backs up anything, and a photo
 * lasts as long as VITA's local app data does.
 *
 * **Structurally safe deletion.** `remove` accepts only a relative path that
 * matches `PHOTO_FILE_PATTERN` and resolves it inside the photo folder, so it
 * can never touch the user's Photo Library, a picker's temporary file, or
 * anything else on the device.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { guardWrite } from '../../daily/writeGate';
import { PHOTO_FILE_PATTERN } from './model';

export interface PhotoFileStore {
  /** Copies a picked/captured image into owned storage at `file`. Rejects with `FileTakenError`, changing nothing, if something is there. */
  copyIn(sourceUri: string, file: string): Promise<void>;
  /** Deletes an owned file, and rejects if it is still there afterwards. Refuses anything outside the photo folder. */
  remove(file: string): Promise<void>;
  /** Whether an owned file is there. */
  exists(file: string): Promise<boolean>;
  /** The URI to render an owned file. */
  uriFor(file: string): string;
  /** SHA-256 of the image at a URI, a picked one or an owned one. Rejects if it cannot be read. */
  fingerprintOf(uri: string): Promise<string>;
}

const ROOT = 'journey-photos';

function assertOwned(file: string) {
  if (!PHOTO_FILE_PATTERN.test(file)) throw new Error(`Refusing a path outside VITA's photo folder: ${file}`);
}

/** Another image is where a new one was to go. It is not the new one's to replace or delete. */
export class FileTakenError extends Error {}

export const documentPhotoFileStore: PhotoFileStore = {
  // Both are refused while a restore runs or is unresolved: it is replacing this folder.
  copyIn: (sourceUri, file) =>
    guardWrite(async () => {
      assertOwned(file);
      const [journeyFolder, name] = file.split('/');
      const folder = new Directory(Paths.document, ROOT, journeyFolder);
      folder.create({ intermediates: true, idempotent: true });
      const target = new File(folder, name);
      if (target.exists) throw new FileTakenError();
      await new File(sourceUri).copy(target);
    }),

  remove: (file) =>
    guardWrite(async () => {
      assertOwned(file);
      const target = new File(Paths.document, ROOT, file);
      if (target.exists) target.delete();
      if (new File(Paths.document, ROOT, file).exists) throw new Error('The photo file is still there.');
    }),

  async exists(file) {
    assertOwned(file);
    return new File(Paths.document, ROOT, file).exists;
  },

  uriFor(file) {
    return new File(Paths.document, ROOT, file).uri;
  },

  async fingerprintOf(uri) {
    return (await new File(uri).digest('SHA-256')).toLowerCase();
  },
};
