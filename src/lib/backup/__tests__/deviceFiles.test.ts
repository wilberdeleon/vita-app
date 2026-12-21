/**
 * The phone's side of a backup, over a stand-in for `expo-file-system` that
 * behaves as its iOS source does: moving onto a folder that exists puts one
 * inside the other, writes can append, and reads come in pieces.
 */

const mockDisk = new Map<string, Uint8Array | 'dir'>();

jest.mock('expo-file-system', () => {
  const join = (...parts: (string | { uri: string })[]) =>
    parts
      .map((part) => (typeof part === 'string' ? part : part.uri))
      .join('/')
      .replace(/^file:\/+/, 'file:///')
      .replace(/([^:/])\/+/g, '$1/')
      .replace(/\/$/, '');
  const under = (root: string) => [...mockDisk.keys()].filter((path) => path.startsWith(`${root}/`));
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(...parts);
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return mockDisk.get(this.uri) === 'dir';
    }
    get parentDirectory() {
      return new Directory(this.uri.split('/').slice(0, -1).join('/'));
    }
    create() {
      const parts = this.uri.split('/');
      for (let i = 3; i <= parts.length; i += 1) mockDisk.set(parts.slice(0, i).join('/'), 'dir');
    }
    delete() {
      for (const path of [this.uri, ...under(this.uri)]) mockDisk.delete(path);
    }
    list() {
      return under(this.uri)
        .filter((path) => !path.slice(this.uri.length + 1).includes('/'))
        .map((path) => (mockDisk.get(path) === 'dir' ? new Directory(path) : new File(path)));
    }
    async move(destination: Directory) {
      const target = destination.exists ? `${destination.uri}/${this.name}` : destination.uri;
      for (const path of [this.uri, ...under(this.uri)]) {
        mockDisk.set(target + path.slice(this.uri.length), mockDisk.get(path)!);
        mockDisk.delete(path);
      }
    }
  }
  class File {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(...parts);
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return mockDisk.get(this.uri) instanceof Uint8Array;
    }
    get parentDirectory() {
      return new Directory(this.uri.split('/').slice(0, -1).join('/'));
    }
    create() {
      mockDisk.set(this.uri, new Uint8Array());
    }
    delete() {
      mockDisk.delete(this.uri);
    }
    async write(content: string, options: { encoding?: string; append?: boolean } = {}) {
      const bytes = options.encoding === 'base64' ? Uint8Array.from(Buffer.from(content, 'base64')) : Uint8Array.from(Buffer.from(content, 'utf8'));
      const before = options.append ? (mockDisk.get(this.uri) as Uint8Array) : new Uint8Array();
      mockDisk.set(this.uri, Uint8Array.from([...before, ...bytes]));
    }
    async text() {
      return Buffer.from(mockDisk.get(this.uri) as Uint8Array).toString('utf8');
    }
    async base64() {
      return Buffer.from(mockDisk.get(this.uri) as Uint8Array).toString('base64');
    }
    async digest() {
      return require('crypto').createHash('sha256').update(mockDisk.get(this.uri)).digest('hex').toUpperCase();
    }
    open() {
      const bytes = mockDisk.get(this.uri) as Uint8Array;
      let offset = 0;
      return {
        readBytes: async (length: number) => bytes.slice(offset, (offset += length)),
        close: () => undefined,
      };
    }
  }
  return { Directory, File, Paths: { document: new Directory('file:///doc'), cache: new Directory('file:///cache') } };
});

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { checkBackup, createBackup, restoreBackup } from '../backup';
import { deviceBackupFiles as files } from '../files';

const photo = (seed: number, size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 13 + seed) % 256);

beforeEach(async () => {
  mockDisk.clear();
  await AsyncStorage.clear();
});

it('round-trips records and images larger than one read, through the real file code', async () => {
  const big = photo(1, 3_000_000);
  mockDisk.set('file:///doc/journey-photos', 'dir');
  mockDisk.set('file:///doc/journey-photos/j1', 'dir');
  mockDisk.set('file:///doc/journey-photos/j1/a.jpg', big);
  mockDisk.set('file:///doc/journey-photos/j1/b.png', photo(2, 10));
  await AsyncStorage.setItem('vita:v1:journey:weight', JSON.stringify([{ id: 'w', note: 'Ça — ✓ 体重' }]));

  const made = await createBackup(files, '1.0.0');
  expect(made.uri).toMatch(/^file:\/\/\/cache\/vita-backup\/VITA backup .*\.vitabackup$/);
  // Plain ASCII, whatever the records say.
  expect([...(mockDisk.get(made.uri) as Uint8Array)].every((byte) => byte < 128)).toBe(true);

  await AsyncStorage.clear();
  mockDisk.set('file:///doc/journey-photos/j1/a.jpg', photo(9, 5));
  const backup = await checkBackup(files, made.uri);
  expect(await restoreBackup(files, backup)).toBe('restored');

  expect(mockDisk.get('file:///doc/journey-photos/j1/a.jpg')).toEqual(big);
  expect(mockDisk.get('file:///doc/journey-photos/j1/b.png')).toEqual(photo(2, 10));
  expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toBe(JSON.stringify([{ id: 'w', note: 'Ça — ✓ 体重' }]));
  // Nothing set aside or staged is left.
  expect([...mockDisk.keys()].filter((path) => path.includes('vita-restore/'))).toEqual([]);

  await files.discardBackup(made.uri);
  expect(mockDisk.has(made.uri)).toBe(false);
});

it('starts each backup in an empty folder, so no earlier one lingers', async () => {
  const first = await createBackup(files, '1.0.0', new Date(2026, 0, 1));
  const second = await createBackup(files, '1.0.0', new Date(2026, 0, 2));
  expect(mockDisk.has(first.uri)).toBe(false);
  expect(mockDisk.has(second.uri)).toBe(true);
});

it('never moves a folder into one that already exists', async () => {
  mockDisk.set('file:///doc/journey-photos', 'dir');
  mockDisk.set('file:///doc/vita-restore', 'dir');
  mockDisk.set('file:///doc/vita-restore/previous', 'dir');
  await expect(files.move('photos', 'previous')).rejects.toThrow('already there');
  expect(mockDisk.get('file:///doc/journey-photos')).toBe('dir');
});
