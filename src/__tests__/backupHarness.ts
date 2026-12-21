/** The files a backup touches, in memory, with ways to make them fail. */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { sha256, type BackupFiles, type PhotoFolder } from '../lib/backup';

export type MemoryFiles = BackupFiles & {
  folders: Map<PhotoFolder, Map<string, string>>;
  backups: Map<string, string>;
  journal: string | null;
  /** Makes the named operation throw at its next `from`th call, for `times` calls. */
  fail(operation: keyof BackupFiles, from?: number, times?: number): void;
  calls: Record<string, number>;
};

const bytesOf = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'));

export function memoryFiles(): MemoryFiles {
  const folders = new Map<PhotoFolder, Map<string, string>>();
  const failing = new Map<string, [number, number]>();
  const calls: Record<string, number> = {};
  const guard = (operation: string) => {
    calls[operation] = (calls[operation] ?? 0) + 1;
    const range = failing.get(operation);
    if (range && calls[operation] >= range[0] && calls[operation] < range[0] + range[1]) throw new Error(`${operation} failed`);
  };
  const files: MemoryFiles = {
    folders,
    backups: new Map(),
    journal: null,
    calls,
    fail(operation, from = 1, times = Infinity) {
      failing.set(operation, [(calls[operation] ?? 0) + from, times]);
    },
    async list(name) {
      guard('list');
      return [...(folders.get(name)?.keys() ?? [])].sort();
    },
    async readBase64(name, path) {
      guard('readBase64');
      const data = folders.get(name)?.get(path);
      if (data === undefined) throw new Error('no such file');
      return data;
    },
    async writeBase64(name, path, data) {
      guard('writeBase64');
      if (!folders.has(name)) folders.set(name, new Map());
      // Like the phone: base64 that is not quite base64 still writes something.
      folders.get(name)!.set(path, Buffer.from(data, 'base64').toString('base64'));
    },
    async digest(name, path) {
      guard('digest');
      const data = folders.get(name)?.get(path);
      if (data === undefined) throw new Error('no such file');
      return sha256(bytesOf(data));
    },
    async exists(name) {
      guard('exists');
      return folders.has(name);
    },
    async remove(name) {
      guard('remove');
      folders.delete(name);
    },
    async move(from, to) {
      guard('move');
      if (folders.has(to)) throw new Error('destination exists');
      const moving = folders.get(from);
      if (!moving) throw new Error('nothing to move');
      folders.set(to, moving);
      folders.delete(from);
    },
    async readJournal() {
      guard('readJournal');
      return files.journal;
    },
    async writeJournal(text) {
      guard('writeJournal');
      files.journal = text;
    },
    async removeJournal() {
      guard('removeJournal');
      files.journal = null;
    },
    async createBackup(name) {
      guard('createBackup');
      const uri = `memory://${name}`;
      files.backups.set(uri, '');
      return {
        append: async (text) => {
          guard('append');
          files.backups.set(uri, files.backups.get(uri)! + text);
        },
        finish: async () => uri,
      };
    },
    async openBackup(uri) {
      guard('openBackup');
      const text = files.backups.get(uri);
      if (text === undefined) throw new Error('no such backup');
      const lines = text.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      return { next: async () => lines.shift() ?? null, close: () => undefined };
    },
    async discardBackup(uri) {
      guard('discardBackup');
      files.backups.delete(uri);
    },
  };
  return files;
}

/** A small image's worth of made-up bytes, different for each `seed`. */
export function image(seed: number, size = 300): string {
  return Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + seed * 7) % 256)).toString('base64');
}

/** Makes AsyncStorage's `multiSet` reject, `times` times. Returns the repair. */
export function breakMultiSet(times = Infinity) {
  const mock = AsyncStorage.multiSet as jest.Mock;
  const working = mock.getMockImplementation()!;
  let left = times;
  mock.mockImplementation((...args: unknown[]) => (left-- > 0 ? Promise.reject(new Error('disk full')) : working(...args)));
  return () => mock.mockImplementation(working);
}
