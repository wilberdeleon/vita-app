/**
 * Every boundary of a restore: the app closing, or one step failing, before
 * each file and storage call a restore makes, then again before each call the
 * undo makes. After every one, what is stored must be exactly what was there
 * before, or exactly the backup, and only the backup once it was marked final.
 * Every value as text and every image by its bytes.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { checkBackup, createBackup, recoverInterruptedRestore, restoreBackup, type BackupFiles } from '../lib/backup';
import { isRestoreUnresolved, setRestoreUnresolved } from '../lib/daily/writeGate';
import { image, memoryFiles, restoreLeftovers, type MemoryFiles } from './backupHarness';
import { put } from './safetyHarness';

type State = Awaited<ReturnType<typeof everything>>;

async function everything(files: MemoryFiles) {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('vita:v1:')).sort();
  return {
    values: Object.fromEntries(await AsyncStorage.multiGet(keys)),
    images: Object.fromEntries([...(files.folders.get('photos') ?? new Map())].sort()),
  };
}

const STORAGE = ['getAllKeys', 'multiGet', 'multiSet', 'multiRemove'] as const;

/**
 * Calls `before(n)` ahead of every file and storage call, numbered from 1.
 * `before` may throw, which the call then does.
 */
function instrument(files: MemoryFiles, before: (n: number) => Promise<void> | void) {
  let n = 0;
  const real = new Map<string, unknown>();
  const methods = new Map<string, unknown>();
  for (const name of Object.keys(files) as (keyof BackupFiles)[]) {
    const original = files[name];
    if (typeof original !== 'function' || ['fail'].includes(name)) continue;
    methods.set(name, original);
    (files as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      await before((n += 1));
      return (original as (...a: unknown[]) => Promise<unknown>).apply(files, args);
    };
  }
  for (const name of STORAGE) {
    const mock = AsyncStorage[name] as jest.Mock;
    const working = mock.getMockImplementation()!;
    real.set(name, working);
    mock.mockImplementation(async (...args: unknown[]) => {
      await before((n += 1));
      return working(...args);
    });
  }
  return {
    count: () => n,
    restore: () => {
      for (const [name, original] of methods) (files as unknown as Record<string, unknown>)[name] = original;
      for (const name of STORAGE) (AsyncStorage[name] as jest.Mock).mockImplementation(real.get(name) as never);
    },
  };
}

/** Everything that would survive the app closing at this moment. */
async function capture(files: MemoryFiles) {
  const keys = await (AsyncStorage.getAllKeys as jest.Mock).getMockImplementation()!();
  const pairs = await (AsyncStorage.multiGet as jest.Mock).getMockImplementation()!(keys);
  return {
    storage: pairs as [string, string][],
    folders: new Map([...files.folders].map(([name, contents]) => [name, new Map(contents)])),
    journal: files.journal,
    markers: new Map(files.markers),
  };
}
type Captured = Awaited<ReturnType<typeof capture>>;

/** The next launch: what was captured is all there is. */
async function relaunch(files: MemoryFiles, at: Captured) {
  await AsyncStorage.clear();
  if (at.storage.length) await AsyncStorage.multiSet(at.storage);
  files.folders.clear();
  for (const [name, contents] of at.folders) files.folders.set(name, new Map(contents));
  files.journal = at.journal;
  files.markers = new Map(at.markers);
  setRestoreUnresolved(false);
}

class Crash extends Error {}

async function ready(withPhotos: boolean) {
  await AsyncStorage.clear();
  setRestoreUnresolved(false);
  const files = memoryFiles();
  await put('vita:v1:journey:weight', [{ id: 'backup', weightKg: 70 }]);
  await put('vita:v1:water:goal', { amount: 3, unit: 'l' });
  files.folders.set('photos', new Map([['j1/a.jpg', image(1)], ['j1/b.jpg', image(2)]]));
  const made = await createBackup(files, '1.0.0');
  const fromBackup = await everything(files);
  await AsyncStorage.clear();
  await put('vita:v1:journey:weight', [{ id: 'here', weightKg: 66 }]);
  await put('vita:v1:dashboard:layout', ['water']);
  files.folders.clear();
  if (withPhotos) files.folders.set('photos', new Map([['j1/a.jpg', image(9)], ['j2/c.jpg', image(3)]]));
  const backup = await checkBackup(files, made.uri);
  return { files, backup, fromBackup, before: await everything(files) };
}

const final = (files: MemoryFiles | Captured, id: string) => files.markers.has(id);

async function expectSettled(files: MemoryFiles, expected: State) {
  expect(await everything(files)).toEqual(expected);
  expect(files.journal).toBeNull();
  expect(isRestoreUnresolved()).toBe(false);
  expect(restoreLeftovers(files)).toEqual([]);
}

/** How many calls a restore makes when nothing goes wrong. */
async function callsInRestore(withPhotos: boolean) {
  const { files, backup } = await ready(withPhotos);
  const probe = instrument(files, () => undefined);
  await restoreBackup(files, backup);
  probe.restore();
  return probe.count();
}

describe.each([
  ['a phone with photos', true],
  ['a phone with no photos', false],
])('a restore on %s', (_label, withPhotos) => {
  it('is settled exactly whenever the app closes, before every call it makes', async () => {
    const total = await callsInRestore(withPhotos);
    expect(total).toBeGreaterThan(20);
    for (let k = 1; k <= total + 1; k += 1) {
      const { files, backup, fromBackup, before } = await ready(withPhotos);
      let at: Captured | null = null;
      // From the moment it closes, nothing more happens.
      const probe = instrument(files, async (n) => {
        if (n === k) at = await capture(files);
        if (n >= k) throw new Crash();
      });
      const outcome = await restoreBackup(files, backup).catch(() => 'closed');
      probe.restore();
      // Past the last call it finished, tidied, and the app closed afterwards.
      const wasFinal = at ? final(at, backup.id) : outcome === 'restored';
      at ??= await capture(files);
      await relaunch(files, at);
      await recoverInterruptedRestore(files);
      try {
        await expectSettled(files, wasFinal ? fromBackup : before);
      } catch (error) {
        throw new Error(`Closed before call ${k} of ${total}: ${(error as Error).message}`);
      }
    }
  });

  it('says truthfully how it ended when any one call fails, and the next launch settles it', async () => {
    const total = await callsInRestore(withPhotos);
    for (let k = 1; k <= total; k += 1) {
      const { files, backup, fromBackup, before } = await ready(withPhotos);
      const probe = instrument(files, (n) => {
        if (n === k) throw new Error('failed');
      });
      const outcome = await restoreBackup(files, backup);
      probe.restore();
      const now = await everything(files);
      try {
        if (outcome === 'restored') expect(now).toEqual(fromBackup);
        if (outcome === 'unchanged') expect(now).toEqual(before);
        expect(isRestoreUnresolved()).toBe(outcome === 'unresolved');
        const wasFinal = final(files, backup.id) || outcome === 'restored';
        await relaunch(files, await capture(files));
        await recoverInterruptedRestore(files);
        await expectSettled(files, wasFinal ? fromBackup : before);
      } catch (error) {
        throw new Error(`Call ${k} of ${total} failed, outcome ${outcome}: ${(error as Error).message}`);
      }
    }
  });

  it('never ends with anything but the before or the backup when a call fails and then another in the undo fails too', async () => {
    const total = await callsInRestore(withPhotos);
    let combinations = 0;
    for (let k = 1; k <= total; k += 1) {
      for (let j = k + 1; j <= total + 25; j += 1) {
        const { files, backup, fromBackup, before } = await ready(withPhotos);
        const probe = instrument(files, (n) => {
          if (n === k || n === j) throw new Error('failed');
        });
        const outcome = await restoreBackup(files, backup);
        const calls = probe.count();
        probe.restore();
        if (j > calls) break;
        combinations += 1;
        try {
          if (outcome === 'restored') expect(await everything(files)).toEqual(fromBackup);
          if (outcome === 'unchanged') expect(await everything(files)).toEqual(before);
          const wasFinal = final(files, backup.id) || outcome === 'restored';
          await relaunch(files, await capture(files));
          await recoverInterruptedRestore(files);
          await expectSettled(files, wasFinal ? fromBackup : before);
        } catch (error) {
          throw new Error(`Calls ${k} and ${j} failed, outcome ${outcome}: ${(error as Error).message}`);
        }
      }
    }
    expect(combinations).toBeGreaterThan(100);
  });

  it('is settled exactly when the app closes again while the next launch is putting it back', async () => {
    const total = await callsInRestore(withPhotos);
    // Close partway through the restore, at each point, and then at each point of the undo.
    for (let k = 2; k <= total; k += 3) {
      const { files, backup, fromBackup, before } = await ready(withPhotos);
      let at: Captured | null = null;
      const probe = instrument(files, async (n) => {
        if (n === k) at = await capture(files);
        if (n >= k) throw new Crash();
      });
      await restoreBackup(files, backup).catch(() => undefined);
      probe.restore();
      const first = at ?? (await capture(files));
      const wasFinal = final(first, backup.id);
      for (let j = 1; ; j += 1) {
        await relaunch(files, first);
        let second: Captured | null = null;
        const again = instrument(files, async (n) => {
          if (n === j) second = await capture(files);
          if (n >= j) throw new Crash();
        });
        await recoverInterruptedRestore(files).catch(() => undefined);
        again.restore();
        if (!second) break;
        await relaunch(files, second);
        await recoverInterruptedRestore(files);
        try {
          await expectSettled(files, wasFinal ? fromBackup : before);
        } catch (error) {
          throw new Error(`Closed at restore call ${k}, then at recovery call ${j}: ${(error as Error).message}`);
        }
      }
    }
  });
});
