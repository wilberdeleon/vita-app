/** The files a backup touches, in memory, with ways to make them fail. */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { sha256, type BackupFiles, type PhotoFolder } from '../lib/backup';
import type { OwnedFolder } from '../lib/backup/files';
import { forgetLost, watchStorage } from '../lib/daily/storage';
import { setDeletionState, setRestoreUnresolved } from '../lib/daily/writeGate';

type Operation = keyof BackupFiles | 'append';

export type MemoryFiles = BackupFiles & {
  folders: Map<PhotoFolder, Map<string, string>>;
  backups: Map<string, string>;
  journal: string | null;
  markers: Map<string, string>;
  /** Files in VITA's own folders that VITA has no name for, by folder. */
  stray: Map<OwnedFolder, Set<string>>;
  /** The stored request to delete everything. */
  deletion: string | null;
  /** The stored evidence that VITA has been used here. */
  installed: string | null;
  /** Values kept until a change to them is confirmed, by id. */
  writes: Map<string, string>;
  /** What VITA finds of backups in iOS's temporary folder. */
  otherCopies: 'none' | 'left' | 'unknown';
  /** What `freeSpace` reports. */
  free: number | null;
  /** Makes the named operation throw at its next `from`th call, for `times` calls. */
  fail(operation: Operation, from?: number, times?: number): void;
  calls: Record<string, number>;
};

const bytesOf = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'));
const operationOf = (folder: PhotoFolder) => (folder === 'photos' ? null : folder.split(':')[1]);

export function memoryFiles(): MemoryFiles {
  const folders = new Map<PhotoFolder, Map<string, string>>();
  const failing = new Map<string, [number, number]>();
  const calls: Record<string, number> = {};
  const outgoing = new Set<string>();
  const guard = (operation: string) => {
    calls[operation] = (calls[operation] ?? 0) + 1;
    const range = failing.get(operation);
    if (range && calls[operation] >= range[0] && calls[operation] < range[0] + range[1]) throw new Error(`${operation} failed`);
  };
  const files: MemoryFiles = {
    folders,
    backups: new Map(),
    journal: null,
    markers: new Map(),
    stray: new Map(),
    deletion: null,
    installed: null,
    writes: new Map(),
    otherCopies: 'none',
    free: null,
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
    async folderBytes(name) {
      guard('folderBytes');
      return [...(folders.get(name)?.values() ?? [])].reduce((total, data) => total + bytesOf(data).length, 0);
    },
    async operations() {
      guard('operations');
      const ids = new Set<string>(files.markers.keys());
      for (const name of folders.keys()) {
        const id = operationOf(name);
        if (id) ids.add(id);
      }
      return [...ids].sort();
    },
    async removeOperation(id) {
      guard('removeOperation');
      for (const name of [...folders.keys()]) if (operationOf(name) === id) folders.delete(name);
      files.markers.delete(id);
    },
    async readMarker(id) {
      guard('readMarker');
      return files.markers.get(id) ?? null;
    },
    async writeMarker(id, text) {
      guard('writeMarker');
      files.markers.set(id, text);
    },
    async removeMarker(id) {
      guard('removeMarker');
      files.markers.delete(id);
    },
    async readJournal() {
      guard('readJournal');
      return files.journal;
    },
    async publishJournal(text) {
      guard('publishJournal');
      if (files.journal !== null) throw new Error('A journal is already there.');
      files.journal = text;
    },
    async removeJournal() {
      guard('removeJournal');
      files.journal = null;
    },
    async freeSpace() {
      guard('freeSpace');
      return files.free;
    },
    async fileBytes(uri) {
      guard('fileBytes');
      return files.backups.get(uri)?.length ?? null;
    },
    async createBackup(name) {
      guard('createBackup');
      for (const old of outgoing) files.backups.delete(old);
      outgoing.clear();
      const uri = `memory://${name}`;
      files.backups.set(uri, '');
      outgoing.add(uri);
      return {
        uri,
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
      if (outgoing.has(uri)) files.backups.delete(uri);
      outgoing.delete(uri);
    },
    async clearOutgoing() {
      guard('clearOutgoing');
      for (const uri of outgoing) files.backups.delete(uri);
      outgoing.clear();
    },
    async clearOwned(name) {
      guard('clearOwned');
      files.stray.delete(name);
      if (name === 'photos') folders.delete('photos');
      if (name === 'writes') files.writes.clear();
      if (name === 'restores') {
        for (const folder of [...folders.keys()]) if (operationOf(folder)) folders.delete(folder);
        files.markers.clear();
        files.journal = null;
      }
      if (name === 'outgoing') {
        for (const uri of outgoing) files.backups.delete(uri);
        outgoing.clear();
      }
    },
    async ownedLeft(name) {
      guard('ownedLeft');
      if ((files.stray.get(name)?.size ?? 0) > 0) return true;
      if (name === 'photos') return folders.has('photos');
      if (name === 'writes') return files.writes.size > 0;
      if (name === 'restores') return restoreLeftovers(files).length > 0 || files.journal !== null;
      return name === 'outgoing' && outgoing.size > 0;
    },
    async otherBackupCopies() {
      guard('otherBackupCopies');
      return files.otherCopies;
    },
    async readDeletion() {
      guard('readDeletion');
      return files.deletion;
    },
    async publishDeletion(text) {
      guard('publishDeletion');
      files.deletion = text;
    },
    async removeDeletion() {
      guard('removeDeletion');
      files.deletion = null;
    },
    async readInstalled() {
      guard('readInstalled');
      return files.installed;
    },
    async publishInstalled(text) {
      guard('publishInstalled');
      files.installed = text;
    },
    async removeInstalled() {
      guard('removeInstalled');
      files.installed = null;
    },
    async keptWrites() {
      guard('keptWrites');
      return [...files.writes.keys()];
    },
    async readWrite(id) {
      guard('readWrite');
      return files.writes.get(id)!;
    },
    async keepWrite(id, text) {
      guard('keepWrite');
      files.writes.set(id, text);
    },
    async dropWrite(id) {
      guard('dropWrite');
      files.writes.delete(id);
    },
  };
  return files;
}

/** Every folder and marker that belongs to a restore, rather than to the images in use. */
export function restoreLeftovers(files: MemoryFiles): string[] {
  return [...[...files.folders.keys()].filter((name) => name !== 'photos'), ...[...files.markers.keys()].map((id) => `marker:${id}`)];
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

/** Puts the write gate back as a fresh launch has it, between tests. */
export function resetRestoreState() {
  setRestoreUnresolved(false);
  setDeletionState(null);
  watchStorage(null);
  forgetLost();
}
