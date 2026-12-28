/**
 * Deleting everything: what is on the phone afterwards, by value and by file,
 * after every way it can go wrong. Made-up data only.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  checkBackup,
  createBackup,
  deleteEverything,
  keepRecords,
  recoverInterruptedRestore,
  restoreBackup,
  resumeDeletion,
  type BackupFiles,
} from '../lib/backup';
import { OWNED_FOLDERS } from '../lib/backup/files';
import { RefusedError, exclusive, sessionEra } from '../lib/daily';
import { deletionState, isRestoreUnresolved, setDeletionState } from '../lib/daily/writeGate';
import { writeJson } from '../lib/daily/storage';
import { readCachedFoodSync, readQueryCache, rememberFoods, writeQueryCache } from '../lib/nutrition/search/cache';
import type { VitaFood } from '../lib/nutrition';
import { image, memoryFiles, resetRestoreState, type MemoryFiles } from './backupHarness';
import { put } from './safetyHarness';

const REQUEST = '{"t":"vita-deletion","v":1}';
const UNRELATED = { 'other-app:token': 'keep me', vitamins: 'not VITA’s' };
const EXTERNAL = 'file:///iCloud/VITA backup.vitabackup';

const RECORDS: Record<string, unknown> = {
  'vita:v1:journey:journeys': [{ id: 'j1', status: 'completed' }, { id: 'j1', status: 'active' }],
  'vita:v1:journey:weight': [{ id: 'w', weightKg: 80 }],
  'vita:v1:journey:photos': '{"cut short',
  'vita:v1:journey:from-a-newer-version': { extra: true },
  'vita:v1:foodlog:2026-12-01': [{ id: 'f' }],
  'vita:v1:foodlog:favorites': ['usda:1'],
  'vita:v1:foodlog:targets': { calories: 2000 },
  'vita:v1:water:log:2026-12-01': [{ id: 'd', amountMl: 500 }],
  'vita:v1:water:goal': { amount: 3 },
  'vita:v1:peptides:setups': [{ id: 's' }],
  'vita:v1:peptides:customdefs': [{ id: 'c' }],
  'vita:v1:peptides:log:2026-12-01': [{ id: 'a' }],
  'vita:v1:peptides:routine:log:2026-12-01': [{ id: 'r' }],
  'vita:v1:unfinished:x': { note: true },
  'vita:v1:unfinished-damaged:y': 'not json',
  'vita:v1:unfinished-located:z': { days: [] },
  'vita:v1:cache:food:usda:1': { at: 1, food: {} },
  'vita:v1:settings:prefs': { theme: 'dark' },
  'vita:v1:dashboard:layout': ['water'],
  'vita:v0:left-by-an-older-version': 'old',
};

/** A phone with everything on it that VITA can leave there. */
async function populated(): Promise<MemoryFiles> {
  await AsyncStorage.clear();
  resetRestoreState();
  for (const [key, value] of Object.entries({ ...RECORDS, ...UNRELATED })) await put(key, value);
  const files = memoryFiles();
  files.folders.set('photos', new Map([['j1/a.jpg', image(1)], ['j1/orphan.jpg', image(2)], ['gone/b.jpg', image(3)]]));
  files.folders.set('staged:aaaaaaaaaaaaaa', new Map([['j1/c.jpg', image(4)]]));
  files.folders.set('previous:bbbbbbbbbbbbbb', new Map([['j1/d.jpg', image(5)]]));
  files.markers.set('bbbbbbbbbbbbbb', 'damaged');
  files.journal = '{"previous":[["vita:v1:journey:weight","[old]"]]';
  for (const folder of OWNED_FOLDERS) files.stray.set(folder, new Set(['unknown.bin']));
  files.backups.set(EXTERNAL, 'someone’s own copy');
  return files;
}

type Disk = { storage: Record<string, string>; files: Pick<MemoryFiles, 'folders' | 'journal' | 'markers' | 'stray' | 'deletion' | 'otherCopies' | 'backups'> };
const STORAGE = ['getAllKeys', 'multiRemove', 'setItem', 'removeItem', 'clear'] as const;
const working = Object.fromEntries(
  [...STORAGE, 'multiGet', 'multiSet'].map((name) => [name, (AsyncStorage[name as 'clear'] as jest.Mock).getMockImplementation()!]),
) as Record<string, (...args: unknown[]) => Promise<unknown>>;
const repair = () => STORAGE.forEach((name) => (AsyncStorage[name] as jest.Mock).mockImplementation(working[name] as never));

/** All that would still be there if VITA closed now. */
async function onDisk(files: MemoryFiles): Promise<Disk> {
  const keys = (await working.getAllKeys()) as string[];
  const { folders, journal, markers, stray, deletion, otherCopies, backups } = files;
  return {
    storage: Object.fromEntries((await working.multiGet([...keys].sort())) as [string, string][]),
    files: structuredClone({ folders, journal, markers, stray, deletion, otherCopies, backups }),
  };
}

/** The next launch, with only that. */
async function relaunch(at: Disk): Promise<MemoryFiles> {
  await working.clear();
  await working.multiSet(Object.entries(at.storage));
  resetRestoreState();
  // `folders` is held inside the stand-in, so it is filled rather than replaced.
  const files = memoryFiles();
  const { folders, backups, ...rest } = structuredClone(at.files);
  for (const [name, contents] of folders) files.folders.set(name, contents);
  for (const [uri, text] of backups) files.backups.set(uri, text);
  return Object.assign(files, rest);
}

/** Runs `around` for every file and storage call, numbered from 1. */
function instrument(files: MemoryFiles, around: (n: number, call: () => Promise<unknown>, name: string) => Promise<unknown>) {
  let n = 0;
  const target = files as unknown as Record<string, unknown>;
  for (const name of Object.keys(files) as (keyof BackupFiles)[]) {
    const original = files[name] as unknown;
    if (typeof original !== 'function' || (name as string) === 'fail') continue;
    target[name] = (...args: unknown[]) => around((n += 1), async () => original.apply(files, args), name);
  }
  for (const name of STORAGE) {
    (AsyncStorage[name] as jest.Mock).mockImplementation(((...args: unknown[]) => around((n += 1), () => working[name](...args), name)) as never);
  }
  return () => n;
}

const own = (disk: Disk) => Object.keys(disk.storage).filter((key) => key.startsWith('vita:'));
/** Everything of VITA's is gone, and nothing else is. */
async function expectAllGone(files: MemoryFiles) {
  const disk = await onDisk(files);
  expect(disk.storage).toEqual(UNRELATED);
  expect(disk.files).toEqual({
    folders: new Map(),
    journal: null,
    markers: new Map(),
    stray: new Map(),
    deletion: null,
    otherCopies: disk.files.otherCopies,
    backups: new Map([[EXTERNAL, 'someone’s own copy']]),
  });
  expect(deletionState()).toBeNull();
}

let CALLS = 0;
beforeAll(async () => {
  const files = await populated();
  const count = instrument(files, (_n, call) => call());
  await deleteEverything(files);
  repair();
  CALLS = count();
});
afterEach(() => {
  repair();
  resetRestoreState();
});

it('deletes every value and file of VITA’s, seen or not, and nothing else', async () => {
  const files = await populated();
  expect(await deleteEverything(files)).toBe('deleted');
  await expectAllGone(files);
  expect(isRestoreUnresolved()).toBe(false);
});

it('stores the request before deleting anything, and takes it away last', async () => {
  const files = await populated();
  const order: string[] = [];
  instrument(files, (_n, call, name) => (order.push(name), call()));
  await deleteEverything(files);
  expect(order.indexOf('publishDeletion')).toBeLessThan(order.findIndex((name) => ['clearOwned', 'multiRemove', 'otherBackupCopies'].includes(name)));
  expect(order.slice(-2)).toEqual(['removeDeletion', 'readDeletion']);
});

it('leaves VITA able to record and back up, and deletes that too when asked again', async () => {
  const files = await populated();
  await deleteEverything(files);
  expect(await recoverInterruptedRestore(files)).toBeNull();
  await writeJson('vita:v1:journey:weight', [{ id: 'new', weightKg: 70 }]);
  const made = await createBackup(files, '1.0.0');
  expect(files.backups.get(made.uri)).toContain('new');
  expect(await deleteEverything(files)).toBe('deleted');
  await expectAllGone(files);
});

it('can be undone only with a backup saved elsewhere, which it does not touch', async () => {
  const files = await populated();
  files.journal = null;
  const made = await createBackup(files, '1.0.0');
  files.backups.set('file:///mine', files.backups.get(made.uri)!);
  await deleteEverything(files);
  expect(await restoreBackup(files, await checkBackup(files, 'file:///mine'))).toBe('restored');
  expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toBe(JSON.stringify(RECORDS['vita:v1:journey:weight']));
});

describe('interrupted before or after any call', () => {
  /** Runs `task`, and has VITA close at the `at`th call. `null` if it finished first. */
  async function closeAt(files: MemoryFiles, at: number, landed: boolean, task: () => Promise<unknown>): Promise<Disk | null> {
    let disk: Disk | null = null;
    instrument(files, async (n, call) => {
      if (n === at && landed) await call().catch(() => undefined);
      if (n === at) disk = await onDisk(files);
      if (n >= at) throw new Error('VITA closed');
      return call();
    });
    await task().catch(() => undefined);
    repair();
    return disk;
  }

  it('either never began, or is finished at the next launch', async () => {
    let began = 0;
    for (let at = 1; at <= CALLS; at += 1) {
      for (const landed of [false, true]) {
        const first = await populated();
        const before = await onDisk(first);
        const disk = (await closeAt(first, at, landed, () => deleteEverything(first)))!;
        expect(disk).not.toBeNull();
        const files = await relaunch(disk);
        const outcome = await resumeDeletion(files);
        if (disk.files.deletion === null) {
          expect(outcome).toBeNull();
          // Not begun, or done: never something in between.
          if (own(disk).length > 0) expect(disk).toEqual(before);
          else await expectAllGone(files);
        } else {
          began += 1;
          expect(outcome).toBe('deleted');
          await expectAllGone(files);
        }
      }
    }
    expect(began).toBeGreaterThan(CALLS);
  });

  it('is finished however often it is interrupted again', async () => {
    let second = 0;
    for (const at of Array.from({ length: CALLS }, (_, i) => i + 1)) {
      const first = await populated();
      const disk = (await closeAt(first, at, true, () => deleteEverything(first)))!;
      if (disk.files.deletion === null) continue;
      for (let again = 1; ; again += 1) {
        const files = await relaunch(disk);
        const next = await closeAt(files, again, again % 2 === 0, () => resumeDeletion(files));
        if (!next) break;
        second += 1;
        const third = await relaunch(next);
        const outcome = await resumeDeletion(third);
        if (next.files.deletion !== null) expect(outcome).toBe('deleted');
        await expectAllGone(third);
      }
    }
    expect(second).toBeGreaterThan(100);
  });
});

describe('when a call fails', () => {
  const modes = {
    'does nothing': async () => {},
    'has worked': async (call: () => Promise<unknown>) => void (await call()),
  };
  for (const [name, effect] of Object.entries(modes)) {
    for (const forever of [false, true]) {
      it(`${forever ? 'and all after it, ' : ''}and ${name}: says only what is so, and finishes on Try Again`, async () => {
        const seen = new Set<string>();
        for (let at = 1; at <= CALLS; at += 1) {
          const files = await populated();
          const before = await onDisk(files);
          let broken = true;
          instrument(files, async (n, call) => {
            if (broken && (forever ? n >= at : n === at)) {
              await effect(call);
              throw new Error('failed');
            }
            return call();
          });
          const outcome = await deleteEverything(files);
          broken = false;
          seen.add(outcome);
          if (outcome === 'unchanged') {
            expect(await onDisk(files)).toEqual(before);
            expect(deletionState()).toBeNull();
          } else if (outcome === 'unresolved') {
            expect(deletionState()).toBe('unfinished');
            await expect(writeJson('vita:v1:journey:weight', [])).rejects.toBeInstanceOf(RefusedError);
            expect(['deleted', 'copies-unknown']).toContain(await deleteEverything(files));
            await expectAllGone(files);
          } else {
            await expectAllGone(files);
          }
        }
        expect(seen).toContain('unresolved');
      });
    }
  }

  it('says nothing was deleted when the request cannot be stored', async () => {
    const files = await populated();
    const before = await onDisk(files);
    files.fail('publishDeletion');
    expect(await deleteEverything(files)).toBe('unchanged');
    expect(await onDisk(files)).toEqual(before);
  });

  it('is not taken for finished when something reports success and stays', async () => {
    const files = await populated();
    files.clearOwned = async () => undefined;
    expect(await deleteEverything(files)).toBe('unresolved');
    expect(files.folders.has('photos')).toBe(true);
    expect(files.deletion).toBe(REQUEST);
  });

  it('says so when iOS’s own copies of a backup could not be looked for, or one is there', async () => {
    const files = await populated();
    files.fail('otherBackupCopies', 1, 1);
    expect(await deleteEverything(files)).toBe('copies-unknown');
    await expectAllGone(files);
    files.otherCopies = 'left';
    expect(await deleteEverything(files)).toBe('copies-left');
    await expectAllGone(files);
  });
});

/**
 * iOS keeps an index in memory and another on disk. Removing values changes the
 * first, then writes the second; if that fails, memory looks clean and removing
 * them again writes nothing.
 */
describe('over an index on disk that lags behind memory', () => {
  function iosStorage(disk: Record<string, string>) {
    const state = { memory: { ...disk }, disk: { ...disk }, failing: 0 };
    const write = () => {
      if (state.failing-- > 0) throw new Error('disk full');
      state.disk = { ...state.memory };
    };
    const set = (name: string, run: (...args: never[]) => unknown) =>
      (AsyncStorage[name as 'clear'] as jest.Mock).mockImplementation((async (...args: never[]) => run(...args)) as never);
    set('getAllKeys', () => Object.keys(state.memory));
    set('multiRemove', (keys: string[]) => {
      const present = keys.filter((key) => key in state.memory);
      present.forEach((key) => delete state.memory[key]);
      if (present.length > 0) write();
    });
    set('removeItem', (key: string) => {
      if (!(key in state.memory)) return;
      delete state.memory[key];
      write();
    });
    set('setItem', (key: string, value: string) => {
      state.memory[key] = value;
      write();
    });
    // The storage may not be only VITA's, whatever the list says.
    set('clear', () => {
      throw new Error('never');
    });
    return state;
  }

  for (const [title, unrelated] of [['alone', {}], ['beside unrelated values', UNRELATED]] as const) {
    it(`does not say deleted while the disk still holds them, ${title}`, async () => {
      for (const failing of [1, 2, 3, 4, 5]) {
        resetRestoreState();
        const files = memoryFiles();
        const state = iosStorage({ 'vita:v1:journey:weight': '[80]', ...unrelated });
        state.failing = failing;
        for (let tries = 0; ; tries += 1) {
          const outcome = await deleteEverything(files);
          if (outcome === 'deleted') break;
          expect(outcome).toBe('unresolved');
          expect(files.deletion).toBe(REQUEST);
          expect(tries).toBeLessThan(6);
        }
        expect(state.disk).toEqual(unrelated);
      }
    });
  }
});

describe('nothing brings it back', () => {
  /** A restore that stopped after replacing the photos: its journal would put the old records back. */
  async function interruptedRestore() {
    await working.clear();
    resetRestoreState();
    const files = memoryFiles();
    await put('vita:v1:journey:weight', [{ id: 'backup' }]);
    files.folders.set('photos', new Map([['j1/a.jpg', image(1)]]));
    const made = await createBackup(files, '1.0.0');
    await put('vita:v1:journey:weight', [{ id: 'old' }]);
    const checked = await checkBackup(files, made.uri);
    (AsyncStorage.multiSet as jest.Mock).mockRejectedValue(new Error('disk full'));
    files.fail('move', 2);
    expect(await restoreBackup(files, checked)).toBe('unresolved');
    (AsyncStorage.multiSet as jest.Mock).mockImplementation(working.multiSet as never);
    files.fail('move', 1, 0);
    expect(files.journal).not.toBeNull();
    return files;
  }

  it('not an unresolved restore’s journal, wherever the deletion stops', async () => {
    for (let at = 1; at <= CALLS; at += 1) {
      const files = await interruptedRestore();
      files.deletion = REQUEST;
      resetRestoreState();
      let n = 0;
      let closed = true;
      let disk: Disk | null = null;
      instrument(files, async (_n, call) => {
        if (!closed) return call();
        n += 1;
        if (n === at) disk = await onDisk(files);
        if (n >= at) throw new Error('VITA closed');
        return call();
      });
      await resumeDeletion(files);
      closed = false;
      repair();
      // Even in the same launch, with everything working again, the restore's own recovery stands aside.
      if (deletionState()) {
        const before = await onDisk(files);
        expect(await recoverInterruptedRestore(files)).toBe('unresolved');
        expect(await onDisk(files)).toEqual(before);
      }
      const next = await relaunch(disk ?? (await onDisk(files)));
      await resumeDeletion(next);
      expect(await recoverInterruptedRestore(next)).toBeNull();
      expect(own(await onDisk(next))).toEqual([]);
      expect(next.folders.size).toBe(0);
      expect(next.journal).toBeNull();
    }
  });

  it('not a restore, a backup or a change tried while it is unresolved', async () => {
    const files = await populated();
    files.journal = null;
    const made = await createBackup(files, '1.0.0');
    const checked = await checkBackup(files, made.uri);
    files.fail('clearOwned');
    expect(await deleteEverything(files)).toBe('unresolved');
    await expect(restoreBackup(files, checked)).rejects.toBeInstanceOf(RefusedError);
    await expect(createBackup(files, '1.0.0')).rejects.toBeInstanceOf(RefusedError);
    await expect(checkBackup(files, made.uri)).rejects.toThrow();
    await expect(exclusive('weight', async () => undefined)).rejects.toBeInstanceOf(RefusedError);
    await expect(writeJson('vita:v1:water:goal', 1)).rejects.toBeInstanceOf(RefusedError);
    rememberFoods([{ vitaId: 'usda:9' } as VitaFood]);
    await Promise.resolve();
    // No record. This one says that the index was not lost meanwhile, and goes last.
    expect(own(await onDisk(files))).toEqual(['vita:installed']);
  });

  it('not a change already under way: it is waited for, then deleted with the rest', async () => {
    const files = await populated();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const change = exclusive('weight', async () => {
      await held;
      await writeJson('vita:v1:journey:weight', [{ id: 'late' }]);
    });
    const deletion = deleteEverything(files);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(files.deletion).toBeNull();
    finish();
    await change;
    expect(await deletion).toBe('deleted');
    await expectAllGone(files);
  });

  it('not a food search that was waiting for its answer, or one remembered from before', async () => {
    const files = await populated();
    const food = { vitaId: 'usda:7' } as VitaFood;
    writeQueryCache('private search', [food]);
    rememberFoods([food]);
    const era = sessionEra();
    await deleteEverything(files);
    expect(readQueryCache('private search')).toBeNull();
    expect(readCachedFoodSync('usda:7')).toBeUndefined();
    writeQueryCache('private search', [food], era);
    rememberFoods([food], era);
    expect(readQueryCache('private search')).toBeNull();
    await expectAllGone(files);
  });

  it('not images staged by a check of a backup that was running', async () => {
    const files = await populated();
    files.journal = null;
    const made = await createBackup(files, '1.0.0');
    files.backups.set('file:///mine', files.backups.get(made.uri)!);
    const original = files.openBackup.bind(files);
    files.openBackup = async (uri) => {
      const reader = await original(uri);
      return {
        ...reader,
        next: async () => {
          const line = await reader.next();
          if (line?.includes('"photo"') && files.folders.has('photos')) await deleteEverything(files);
          return line;
        },
      };
    };
    await expect(checkBackup(files, 'file:///mine')).rejects.toThrow();
    expect(files.folders.size).toBe(0);
  });
});

describe('at launch', () => {
  it('does nothing without a request', async () => {
    const files = await populated();
    const before = await onDisk(files);
    expect(await resumeDeletion(files)).toBeNull();
    expect(await onDisk(files)).toEqual(before);
  });

  it('deletes nothing for a damaged request, unless asked again', async () => {
    for (const damaged of ['', '{"t":"vita-del', '{"t":"vita-deletion","v":2}']) {
      const files = await populated();
      files.deletion = damaged;
      const before = await onDisk(files);
      expect(await resumeDeletion(files)).toBe('unclear');
      expect(await onDisk(files)).toEqual(before);
      await expect(writeJson('vita:v1:water:goal', 1)).rejects.toBeInstanceOf(RefusedError);
      files.fail('removeDeletion', 1, 1);
      expect(await keepRecords(files)).toBe(false);
      expect(deletionState()).toBe('unclear');
      expect(await keepRecords(files)).toBe(true);
      expect(await onDisk(files)).toEqual({ ...before, files: { ...before.files, deletion: null } });

      files.deletion = damaged;
      await resumeDeletion(files);
      expect(await deleteEverything(files)).toBe('deleted');
      await expectAllGone(files);
    }
  });

  it('deletes nothing while it cannot tell whether there is one', async () => {
    const files = await populated();
    const before = await onDisk(files);
    files.fail('readDeletion', 1, 2);
    expect(await resumeDeletion(files)).toBe('unknown');
    expect(await keepRecords(files)).toBe(false);
    expect(await resumeDeletion(files)).toBe('unknown');
    expect(await onDisk(files)).toEqual(before);
    expect(await resumeDeletion(files)).toBeNull();
    expect(deletionState()).toBeNull();
  });
});

it('keeps nothing about the person in the request', async () => {
  const files = await populated();
  files.fail('clearOwned');
  await deleteEverything(files);
  expect(files.deletion).toBe(REQUEST);
  setDeletionState(null);
});
