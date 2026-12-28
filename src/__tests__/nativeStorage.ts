/**
 * AsyncStorage as it behaves on iOS, faults included. The ordinary mock is a
 * plain object, so it cannot show what a damaged index or a failed file does.
 *
 * Follows `ios/RNCAsyncStorage.mm` of version 2.2.0 step by step: values up to
 * 1,024 characters are inside one index file; a longer one is a file of its
 * own, `null` in the index; the index is read once per launch and written
 * whole; values from files are also kept in memory. Check this against that
 * file whenever the library is updated.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

const INLINE = 1024;
type Index = Record<string, string | null>;

export type NativeStorage = {
  disk: { index: string | null; files: Map<string, string> };
  /** Each is asked with the key, or with nothing for the index. */
  faults: {
    readIndex: boolean;
    writeIndex: boolean;
    readFile: (key: string) => boolean;
    writeFile: (key: string) => boolean;
    removeFile: (key: string) => boolean;
    /** iOS does its part of a change to this key, well or not, and the JavaScript is gone before it hears of it. */
    unheard: (key: string) => boolean;
  };
  /** The app closes and opens again: what was only in memory is gone. */
  restart(): void;
  /** Only the JavaScript starts again: values kept in memory outlive that, as `invalidate` leaves them. */
  reload(): void;
  /** What the index on disk lists. */
  indexed(): string[];
  uninstall(): void;
};

export function installNativeStorage(): NativeStorage {
  const mock = AsyncStorage as unknown as Record<string, jest.Mock>;
  const names = ['multiGet', 'multiSet', 'multiRemove', 'getAllKeys', 'clear'] as const;
  const before = names.map((name) => mock[name].getMockImplementation());
  let index: Index | null = null;
  const cache = new Map<string, string>();
  const never = () => false;
  const native: NativeStorage = {
    disk: { index: null, files: new Map() },
    faults: { readIndex: false, writeIndex: false, readFile: never, writeFile: never, removeFile: never, unheard: never },
    restart() {
      index = null;
      cache.clear();
    },
    reload() {
      index = null;
    },
    indexed: () => Object.keys(JSON.parse(native.disk.index ?? '{}') as Index),
    uninstall: () => names.forEach((name, i) => mock[name].mockImplementation(before[i])),
  };
  const { disk, faults } = native;

  /** `_ensureSetup` */
  function setUp(): Index {
    if (index) return index;
    if (disk.index !== null && faults.readIndex) throw new Error('Failed to read storage file.');
    try {
      index = JSON.parse(disk.index ?? '{}') as Index;
    } catch {
      index = {}; // "Failed to parse manifest - creating a new one."
    }
    return index;
  }
  /** `_writeManifest` */
  function writeIndex(errors: Error[]) {
    if (faults.writeIndex) errors.push(new Error('Failed to write manifest file.'));
    else disk.index = JSON.stringify(index);
  }
  /** `removeItemAtPath:error:nil`: a failure is not reported. */
  function removeFile(key: string) {
    if (!faults.removeFile(key)) disk.files.delete(key);
    cache.delete(key);
  }
  const report = (errors: Error[]) => {
    if (errors.length > 0) throw errors[0];
  };

  /** Answers, unless nobody is there to hear it. */
  const heard = (keys: string[], errors: Error[]): Promise<null> => {
    if (keys.some((key) => faults.unheard(key))) return new Promise(() => undefined);
    report(errors);
    return Promise.resolve(null);
  };

  mock.multiGet.mockImplementation(async (keys: string[]) => {
    const list = setUp();
    const errors: Error[] = [];
    const found = keys.map((key): [string, string | null] => {
      const value = list[key];
      if (value !== null) return [key, value ?? null];
      const cached = cache.get(key);
      if (cached !== undefined) return [key, cached];
      const text = disk.files.get(key);
      if (text !== undefined && !faults.readFile(key)) {
        cache.set(key, text);
        return [key, text];
      }
      if (text !== undefined) errors.push(new Error('Failed to read storage file.'));
      // "file does not exist after all, so remove from manifest", after a failed read too.
      delete list[key];
      return [key, null];
    });
    report(errors);
    return found;
  });
  mock.multiSet.mockImplementation(async (pairs: [string, string][]) => {
    const list = setUp();
    const errors: Error[] = [];
    let changed = false;
    for (const [key, value] of pairs) {
      if (value.length <= INLINE) {
        if (list[key] === null) removeFile(key);
        list[key] = value;
        changed = true;
        continue;
      }
      cache.set(key, value); // Even when the file could not be written.
      if (faults.writeFile(key)) errors.push(new Error('Failed to write value.'));
      else {
        disk.files.set(key, value);
        if (list[key] !== null) {
          list[key] = null;
          changed = true;
        }
      }
    }
    if (changed) writeIndex(errors);
    return heard(pairs.map(([key]) => key), errors);
  });
  mock.multiRemove.mockImplementation(async (keys: string[]) => {
    const list = setUp();
    const errors: Error[] = [];
    let changed = false;
    for (const key of keys) {
      if (list[key] === null) removeFile(key);
      if (key in list) {
        delete list[key];
        changed = true;
      }
    }
    if (changed) writeIndex(errors);
    return heard(keys, errors);
  });
  mock.getAllKeys.mockImplementation(async () => Object.keys(setUp()));
  mock.clear.mockImplementation(async () => {
    index = {};
    cache.clear();
    disk.index = null;
    disk.files.clear();
    return null;
  });
  return native;
}
