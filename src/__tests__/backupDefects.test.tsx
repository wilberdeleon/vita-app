/**
 * Codex's Backup & Restore findings B1–B6, and the temporary-file findings,
 * each as it was reproduced against 6bfcecd, with what must happen instead.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import {
  checkBackup,
  createBackup,
  isInside,
  isPickedCopy,
  keepRecordsAsTheyAre,
  previousFolder,
  recoverInterruptedRestore,
  restoreBackup,
  sha256,
} from '../lib/backup';
import { RefusedError, todayLogDate, writeJson } from '../lib/daily';
import { isRestoreUnresolved } from '../lib/daily/writeGate';
import { createWaterEntry } from '../lib/water';
import { breakMultiSet, image, memoryFiles, resetRestoreState, restoreLeftovers, type MemoryFiles } from './backupHarness';
import { launch, put, quit, settle } from './safetyHarness';

const TODAY = todayLogDate();
const WATER = `vita:v1:water:log:${TODAY}`;

async function everything(files: MemoryFiles) {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('vita:v1:')).sort();
  return {
    values: Object.fromEntries(await AsyncStorage.multiGet(keys)),
    images: Object.fromEntries([...(files.folders.get('photos') ?? new Map())].sort()),
  };
}

async function ready() {
  const files = memoryFiles();
  await put('vita:v1:journey:weight', [{ id: 'backup', weightKg: 70, loggedAt: '2026-01-01T08:00:00.000Z', enteredUnit: 'kg' }]);
  files.folders.set('photos', new Map([['j1/backup.jpg', image(1)]]));
  const made = await createBackup(files, '1.0.0');
  const fromBackup = await everything(files);
  await AsyncStorage.clear();
  await put('vita:v1:journey:weight', [{ id: 'here', weightKg: 66, loggedAt: '2026-02-01T08:00:00.000Z', enteredUnit: 'kg' }]);
  files.folders.set('photos', new Map([['j1/here.jpg', image(5)]]));
  return { files, made, fromBackup, before: await everything(files) };
}

const drink = (id: string) => ({ ...createWaterEntry({ amount: 8, unit: 'floz' }), id, logDate: TODAY });

beforeEach(async () => {
  await AsyncStorage.clear();
  resetRestoreState();
});
afterEach(async () => {
  await quit();
});

describe('B1: an unresolved restore', () => {
  it.each([
    ['the restore and its undo both failed', () => breakMultiSet()],
    [
      'the undo worked but its journal could not be removed',
      (files: MemoryFiles) => {
        files.fail('removeJournal');
        return breakMultiSet(1);
      },
    ],
  ])('refuses every change until it is settled, when %s', async (_when, breakIt) => {
    const { files, made, before } = await ready();
    const backup = await checkBackup(files, made.uri);
    const repair = breakIt(files);
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    repair?.();
    files.fail('removeJournal', 1, 0);
    expect(isRestoreUnresolved()).toBe(true);

    // The real providers, as if the app went on: nothing is accepted.
    const { app } = await launch();
    let added = true;
    await act(async () => {
      added = await app().water.addEntry(drink('after'));
    });
    expect(added).toBe(false);
    expect(app().water.lastFailure()).toMatch(/hasn't finished a restore/);
    await expect(writeJson('vita:v1:water:prefs', { unit: 'ml' })).rejects.toBeInstanceOf(RefusedError);
    await quit();

    // Next launch, or Try Again: settled, and changes are allowed again.
    expect(await recoverInterruptedRestore(files)).toBe('unchanged');
    expect(await everything(files)).toEqual(before);
    expect(isRestoreUnresolved()).toBe(false);
    const again = await launch();
    await act(async () => {
      added = await again.app().water.addEntry(drink('later'));
    });
    expect(added).toBe(true);
    expect(await AsyncStorage.getItem(WATER)).toContain('later');
    // A later launch has nothing to put back, so what was saved stays.
    expect(await recoverInterruptedRestore(files)).toBeNull();
    expect(await AsyncStorage.getItem(WATER)).toContain('later');
  });

  it('keeps refusing while Try Again keeps failing, and says so', async () => {
    const { files, made } = await ready();
    const repair = breakMultiSet();
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('unresolved');
    expect(await recoverInterruptedRestore(files)).toBe('unresolved');
    expect(isRestoreUnresolved()).toBe(true);
    repair();
    expect(await recoverInterruptedRestore(files)).toBe('unchanged');
  });
});

describe('B2: a journal that is not what VITA wrote', () => {
  async function journalFor(files: MemoryFiles, made: { uri: string }) {
    // A real journal, captured as the restore published it.
    let captured = '';
    const publish = files.publishJournal;
    files.publishJournal = async (text) => {
      captured = text;
      throw new Error('stop here');
    };
    await restoreBackup(files, await checkBackup(files, made.uri));
    files.publishJournal = publish;
    return JSON.parse(captured) as Record<string, unknown>;
  }

  const CASES: [string, (journal: Record<string, unknown>) => unknown][] = [
    ['the version 1 shape', () => ({ phase: 'applying', hadPhotos: true, previous: [] })],
    ['no photo state', (journal) => ({ ...journal, hadPhotos: undefined })],
    ['an entry that is not a pair', (journal) => ({ ...journal, previous: [['vita:v1:journey:weight']] })],
    ['storage that is not VITA’s', (journal) => ({ ...journal, previous: [['other:app', '{}']] })],
    ['the same key twice', (journal) => ({ ...journal, previous: [...(journal.previous as unknown[]), ...(journal.previous as unknown[])] })],
    ['a photo path outside the folder', (journal) => ({ ...journal, previousPhotos: [['../x.jpg', '0'.repeat(64)]] })],
    ['a restore id that is a path', (journal) => ({ ...journal, id: '../../Documents' })],
    ['a changed value under a kept checksum', (journal) => ({ ...journal, previous: [['vita:v1:journey:weight', '[]']] })],
    ['an extra field', (journal) => ({ ...journal, extra: true })],
    ['a newer version', (journal) => ({ ...journal, v: 3 })],
    ['text that is cut short', (journal) => JSON.stringify(journal).slice(0, 40)],
  ];

  it.each(CASES)('changes nothing, given %s', async (_what, damage) => {
    const { files, made, before } = await ready();
    await put('other:app', { mine: true });
    const journal = await journalFor(files, made);
    const bad = damage(journal);
    files.journal = typeof bad === 'string' ? bad : JSON.stringify(bad);
    // Images set aside under the id it claims, if it is a valid one.
    expect(await recoverInterruptedRestore(files)).toBe('untrusted');
    expect(await everything(files)).toEqual(before);
    expect(await AsyncStorage.getItem('other:app')).toBe('{"mine":true}');
    expect(isRestoreUnresolved()).toBe(true);
  });

  it('can be set aside by the person, without touching any record or photo', async () => {
    const { files, before } = await ready();
    files.journal = '{"phase":"applying","previous":[]}';
    expect(await recoverInterruptedRestore(files)).toBe('untrusted');
    expect(await keepRecordsAsTheyAre(files)).toBe(true);
    expect(isRestoreUnresolved()).toBe(false);
    expect(files.journal).toBeNull();
    expect(await everything(files)).toEqual(before);
  });

  it('is checked as published before anything is replaced', async () => {
    const { files, made, before } = await ready();
    const publish = files.publishJournal;
    // Published, but not what was written.
    files.publishJournal = async (text) => publish(text.replace('"hadPhotos":true', '"hadPhotos":false'));
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('unchanged');
    expect(await everything(files)).toEqual(before);
    expect(files.journal).toBeNull();
  });
});

describe('B3: images left by an earlier restore', () => {
  it('are never put back in place of the ones there now', async () => {
    const { files, made } = await ready();
    // Every attempt to tidy away a finished restore's folders fails.
    files.fail('removeOperation');
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('restored');
    expect(restoreLeftovers(files).some((name) => name.startsWith('previous:'))).toBe(true);
    await put('vita:v1:journey:weight', [{ id: 'later', weightKg: 64 }]);
    files.folders.set('photos', new Map([['j1/later.jpg', image(9)]]));
    const before = await everything(files);

    const repair = breakMultiSet(1);
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('unchanged');
    repair();
    expect(await everything(files)).toEqual(before);
  });

  it('are verified by content when put back, and a missing one leaves the restore unresolved', async () => {
    const { files, made, before } = await ready();
    const backup = await checkBackup(files, made.uri);
    const repair = breakMultiSet(1);
    // One set-aside image disappears before it can be put back.
    const move = files.move;
    files.move = async (from, to) => {
      await move(from, to);
      if (to === previousFolder(backup.id)) files.folders.get(to)!.delete('j1/here.jpg');
    };
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    repair();
    files.move = move;
    expect((await everything(files)).values).toEqual(before.values);
    expect(isRestoreUnresolved()).toBe(true);
  });
});

describe('B4: what the checksums cover', () => {
  const edit = (text: string, type: string, change: (item: Record<string, unknown>) => void) =>
    text
      .split('\n')
      .map((line) => {
        if (!line.includes(`"t":"${type}"`)) return line;
        const item = JSON.parse(line);
        change(item);
        return JSON.stringify(item);
      })
      .join('\n');

  it.each([
    ['a storage key', 'key', (item: Record<string, unknown>) => (item.k = 'vita:v1:journey:other')],
    ['a photo name', 'photo', (item: Record<string, unknown>) => (item.f = 'j1/renamed.jpg')],
    ['a value, with its own checksum', 'key', (item: Record<string, unknown>) => {
      item.v = '[]';
      item.h = sha256('[]');
    }],
    ['a count', 'end', (item: Record<string, unknown>) => (item.keys = 2)],
  ])('refuses a backup whose %s was changed', async (_what, type, change) => {
    const { files, made, before } = await ready();
    files.backups.set('memory://bad', edit(files.backups.get(made.uri)!, type, change));
    await expect(checkBackup(files, 'memory://bad')).rejects.toThrow(/damaged/);
    expect(await everything(files)).toEqual(before);
    expect(restoreLeftovers(files)).toEqual([]);
  });

  it('refuses a backup whose items were reordered', async () => {
    const files = memoryFiles();
    await put('vita:v1:a', [1]);
    await put('vita:v1:b', [2]);
    const made = await createBackup(files, '1.0.0');
    const [header, a, b, end] = files.backups.get(made.uri)!.trimEnd().split('\n');
    files.backups.set('memory://bad', [header, b, a, end].join('\n'));
    await expect(checkBackup(files, 'memory://bad')).rejects.toThrow(/damaged/);
  });

  it('still restores a backup that was not changed', async () => {
    const { files, made, fromBackup } = await ready();
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('restored');
    expect(await everything(files)).toEqual(fromBackup);
  });
});

describe('B5: a value that was listed but could not be read', () => {
  function hideValue(matches: (key: string) => boolean) {
    const mock = AsyncStorage.multiGet as jest.Mock;
    const working = mock.getMockImplementation()!;
    mock.mockImplementation(async (keys: string[]) =>
      ((await working(keys)) as [string, string | null][]).map(([key, value]) => [key, matches(key) ? null : value]),
    );
    return () => mock.mockImplementation(working);
  }

  it('stops the backup, and leaves no file', async () => {
    const files = memoryFiles();
    await put('vita:v1:journey:weight', [{ id: 'w', weightKg: 70 }]);
    await put('vita:v1:targets', { calories: 2000 });
    const repair = hideValue((key) => key.endsWith('weight'));
    try {
      await expect(createBackup(files, '1.0.0')).rejects.toThrow(/couldn't read all of your records/);
    } finally {
      repair();
    }
    expect(files.backups.size).toBe(0);
  });

  it('stops a restore before anything changes, since what is there could not all be recorded', async () => {
    const { files, made, before } = await ready();
    const backup = await checkBackup(files, made.uri);
    const repair = hideValue((key) => key.endsWith('weight'));
    try {
      expect(await restoreBackup(files, backup)).toBe('unchanged');
    } finally {
      repair();
    }
    expect(await everything(files)).toEqual(before);
    expect(files.journal).toBeNull();
  });
});

describe('B6: changes made while a restore runs', () => {
  async function whileRestoring(change: (app: Awaited<ReturnType<typeof launch>>['app']) => Promise<unknown>) {
    const { files, made, fromBackup } = await ready();
    const backup = await checkBackup(files, made.uri);
    const { app } = await launch();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const publish = files.publishJournal;
    files.publishJournal = async (text) => {
      await held;
      return publish(text);
    };
    const restoring = restoreBackup(files, backup);
    await settle();
    let result: unknown;
    await act(async () => {
      result = await change(app);
    });
    release();
    expect(await restoring).toBe('restored');
    expect(await everything(files)).toEqual(fromBackup);
    return result;
  }

  it('refuses a water unit change, and the restore is exactly the backup', async () => {
    expect(await whileRestoring((app) => app().water.setUnit('ml'))).toBe(false);
  });

  it('refuses a weight unit change', async () => {
    expect(await whileRestoring((app) => app().weight.setUnit('lb'))).toBe(false);
  });

  it('refuses a direct preference write, as every backed-up writer goes through the same gate', async () => {
    const error = await whileRestoring(() => writeJson('vita:v1:dashboard:layout', ['water']).catch((caught) => caught));
    expect(error).toBeInstanceOf(RefusedError);
  });
});

describe('temporary files', () => {
  it('a backup that fails while it is written leaves no partial file of health records', async () => {
    const files = memoryFiles();
    await put('vita:v1:journey:weight', [{ id: 'w', weightKg: 70 }]);
    files.folders.set('photos', new Map([['j1/a.jpg', image(1)]]));
    files.fail('append', 3, 1);
    await expect(createBackup(files, '1.0.0')).rejects.toThrow();
    expect(files.backups.size).toBe(0);
  });

  it('a failed backup never deletes a file VITA did not write', async () => {
    const files = memoryFiles();
    files.backups.set('memory://picked.vitabackup', 'kept');
    await put('vita:v1:journey:weight', [{ id: 'w', weightKg: 70 }]);
    files.fail('append', 2, 1);
    await expect(createBackup(files, '1.0.0')).rejects.toThrow();
    expect(files.backups.get('memory://picked.vitabackup')).toBe('kept');
  });

  it('only VITA’s own temporary copies count as picked copies', () => {
    const app = 'file:///var/mobile/Containers/Data/Application/ABC/';
    const folders = [`${app}Library/Caches/`, `${app}tmp/`];
    expect(isPickedCopy(`${app}tmp/host.exp.Exponent-Inbox/VITA%20backup.vitabackup`, folders)).toBe(true);
    expect(isPickedCopy(`${app}Library/Caches/DocumentPicker/x.vitabackup`, folders)).toBe(true);
    for (const outside of [
      `${app}Documents/journey-photos/j1/a.jpg`,
      `${app}tmp/../Documents/x`,
      `${app}tmp/%2e%2e/Documents/x`,
      'file:///private/var/mobile/Library/Mobile%20Documents/x.vitabackup',
      'file:///tmp/other-app/x.vitabackup',
      `${app}tmp/`,
    ]) {
      expect(isPickedCopy(outside, folders)).toBe(false);
    }
    expect(isInside('file:///a/b/c', 'file:///a/b')).toBe(true);
    expect(isInside('file:///a/bc', 'file:///a/b')).toBe(false);
  });

  it('a backup larger than VITA would restore is not made', async () => {
    const files = memoryFiles();
    await put('vita:v1:journey:weight', 'x'.repeat(16 * 1024 ** 2 + 1));
    await expect(createBackup(files, '1.0.0')).rejects.toThrow(/larger than a VITA backup can hold/);
    expect(files.backups.size).toBe(0);
  });

  it('no backup is made, and nothing changes, when there is not enough free space', async () => {
    const files = memoryFiles();
    await put('vita:v1:journey:weight', [{ id: 'w', weightKg: 70 }]);
    files.free = 1024;
    await expect(createBackup(files, '1.0.0')).rejects.toThrow(/enough free space/);
    expect(files.backups.size).toBe(0);
  });

  it('a backup is not checked when there is not enough free space to stage it', async () => {
    const { files, made, before } = await ready();
    files.free = 1024;
    await expect(checkBackup(files, made.uri)).rejects.toThrow(/enough free space/);
    expect(await everything(files)).toEqual(before);
    expect(restoreLeftovers(files)).toEqual([]);
  });

  it('a backup file too large to check is refused before it is read', async () => {
    const { files, made } = await ready();
    files.fileBytes = async () => 5 * 1024 ** 3;
    await expect(checkBackup(files, made.uri)).rejects.toThrow(/larger than VITA can check/);
    expect(files.calls.openBackup ?? 0).toBe(0);
  });

  it('a value too large is refused while checking, and nothing is staged', async () => {
    const { files, made } = await ready();
    const lines = files.backups.get(made.uri)!.split('\n');
    const big = 'x'.repeat(16 * 1024 ** 2 + 1);
    lines.splice(1, 0, JSON.stringify({ t: 'key', k: 'vita:v1:big', v: big, h: sha256(big) }));
    files.backups.set('memory://big', lines.join('\n'));
    await expect(checkBackup(files, 'memory://big')).rejects.toThrow(/larger than VITA can check/);
    expect(restoreLeftovers(files)).toEqual([]);
  });

  it('files from earlier restores are tidied at launch, but never a journal’s own', async () => {
    const { files, made } = await ready();
    const abandoned = await checkBackup(files, made.uri);
    files.markers.set('zzzzzzzzzzzzzzzz', 'stale');
    expect(restoreLeftovers(files).length).toBe(2);
    expect(await recoverInterruptedRestore(files)).toBeNull();
    expect(restoreLeftovers(files)).toEqual([]);
    expect(abandoned.id).toBeTruthy();
  });
});
