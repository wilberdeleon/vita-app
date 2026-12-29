/**
 * What VITA does when iOS's own storage fails, through the whole app, over a
 * model of how that storage really behaves (`nativeStorage.ts`). Made-up
 * records only.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
let mockApp: unknown = null;
jest.mock('expo-router', () => {
  function Stack() {
    mockApp = { water: require('../lib/water').useWater(), nutrition: require('../lib/nutrition').useNutrition() };
    return null;
  }
  return {
    Stack: Object.assign(Stack, { Screen: () => null }),
    router: { back: jest.fn(), push: jest.fn() },
    Redirect: () => null,
    useLocalSearchParams: () => ({}),
  };
});
jest.mock('../lib/backup/files', () => {
  const { memoryFiles } = jest.requireActual('./backupHarness');
  return { ...jest.requireActual('../lib/backup/files'), deviceBackupFiles: memoryFiles() };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import RootLayout from '../app/_layout';
import { BackupNotMadeError, checkBackup, createBackup, deleteEverything, reloadEverything, recoverInterruptedRestore, restoreBackup } from '../lib/backup';
import { deviceBackupFiles } from '../lib/backup/files';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { forgetSession } from '../lib/daily/safeList';
import { deletionState } from '../lib/daily/writeGate';
import type { WaterEntry } from '../lib/water';
import { image, resetRestoreState, type MemoryFiles } from './backupHarness';
import { installNativeStorage, type NativeStorage } from './nativeStorage';
import { settle, type App } from './safetyHarness';

const files = deviceBackupFiles as MemoryFiles;
const TODAY = todayLogDate();
const PAST = shiftLogDate(TODAY, -1);
const water = (day: string) => `vita:v1:water:log:${day}`;
const drink = (id: string, day = TODAY): WaterEntry =>
  ({ id, logDate: day, loggedAt: new Date(`${day}T00:00:01`).toISOString(), amountMl: 500, enteredAmount: 500, enteredUnit: 'ml' }) as WaterEntry;
/** Enough of them that iOS keeps the list in a file of its own. */
const many = (day = TODAY, count = 12) => Array.from({ length: count }, (_, i) => drink(`w${i}`, day));
const idsOn = (day = TODAY) =>
  (JSON.parse(native.disk.files.get(water(day)) ?? (JSON.parse(native.disk.index!) as Record<string, string>)[water(day)] ?? '[]') as { id: string }[]).map(({ id }) => id);

const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => flat(node.props.children)).join('\n');
const app = () => mockApp as Pick<App, 'water' | 'nutrition'> | null;
const press = async (tree: ReactTestRenderer, label: string) => {
  await act(async () => {
    tree.root.findAll((node) => typeof node.props.onPress === 'function' && node.props.label === label)[0].props.onPress();
  });
  await settle();
};
const answer = async (text: string) => {
  const buttons = alert.mock.calls[alert.mock.calls.length - 1][2] as { text: string; onPress?: () => void }[];
  await act(async () => buttons.find((option) => option.text === text)!.onPress?.());
  await settle();
};
const add = async (entry: WaterEntry) => {
  let done = false;
  await act(async () => void (done = await app()!.water.addEntry(entry)));
  await settle();
  return done;
};

const trees: ReactTestRenderer[] = [];
/** iOS starts the app: nothing that was only in memory is left. Or, with `reload`, only the JavaScript starts again. */
async function open(how: 'restart' | 'reload' = 'restart') {
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
  native[how]();
  forgetSession();
  resetRestoreState();
  mockApp = null;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 402, height: 874 }, insets: { top: 59, left: 0, right: 0, bottom: 34 } }}>
        <RootLayout />
      </SafeAreaProvider>,
    );
  });
  trees.push(tree);
  await settle();
  await settle();
  return tree;
}

let native: NativeStorage;
let alert: jest.SpyInstance;
beforeEach(async () => {
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  native = installNativeStorage();
  files.folders.clear();
  files.backups.clear();
  files.markers.clear();
  files.journal = null;
  files.deletion = null;
  files.installed = null;
  files.writes.clear();
  files.otherCopies = 'none';
});
afterEach(async () => {
  for (const name of Object.keys(files) as (keyof MemoryFiles)[]) {
    if (typeof files[name] === 'function' && name !== 'fail') files.fail(name as never, Infinity, 0);
  }
  native.uninstall();
  alert.mockRestore();
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
});

/** Records from an earlier launch, one list in the index and one in a file. */
async function used() {
  await open();
  await act(async () => void (await app()!.water.addEntry(drink('small', PAST))));
  for (const entry of many()) await add(entry);
  expect(native.disk.files.has(water(TODAY))).toBe(true);
}

describe('the index of everything stored is damaged or missing', () => {
  const damage: Record<string, () => void> = {
    damaged: () => (native.disk.index = native.disk.index!.slice(0, -5)),
    missing: () => (native.disk.index = null),
  };
  for (const [how, harm] of Object.entries(damage)) {
    it(`${how}: VITA says so, does not open as new, and writes nothing over it`, async () => {
      await used();
      harm();
      const index = native.disk.index;
      const kept = new Map(native.disk.files);
      const tree = await open();
      expect(app()).toBeNull();
      expect(words(tree)).toContain('can’t find your records');
      await press(tree, 'Check Again');
      expect(app()).toBeNull();
      expect(native.disk.index).toBe(index);
      expect(native.disk.files).toEqual(kept);
    });
  }

  it('opens as before once the index is back', async () => {
    await used();
    const good = native.disk.index;
    native.disk.index = '{';
    await open();
    native.disk.index = good;
    await open();
    expect(app()!.water.entries).toHaveLength(12);
  });

  it('opens empty only once the person has confirmed that, and then keeps new records', async () => {
    await used();
    native.disk.index = '{';
    const tree = await open();
    await press(tree, 'Open Without Them');
    await answer('Cancel');
    expect(app()).toBeNull();
    expect(native.disk.index).toBe('{');
    await press(tree, 'Open Without Them');
    await answer('Open Without Them');
    expect(app()!.water.entries).toEqual([]);
    expect(await add(drink('new'))).toBe(true);
    await open();
    expect(app()!.water.entries.map(({ id }) => id)).toEqual(['new']);
  });

  it('knows an installation from before VITA kept that evidence by its photos', async () => {
    files.folders.set('photos', new Map([['j1/a.jpg', image(1)]]));
    await open();
    expect(app()).toBeNull();
  });

  it('a new installation simply opens, writes nothing, and is known from its first record on', async () => {
    await open();
    expect(app()).not.toBeNull();
    expect(native.disk.index).toBeNull();
    expect(files.installed).toBeNull();
    await add(drink('first'));
    native.disk.index = '{';
    await open();
    expect(app()).toBeNull();
  });

  it('having deleted every record one by one is not losing them', async () => {
    await open();
    await add(drink('only'));
    await act(async () => void (await app()!.water.removeEntry('only')));
    await open();
    expect(app()).not.toBeNull();
  });

  it('cannot be opened at all for a moment: VITA waits, and opens once it can', async () => {
    await used();
    native.faults.readIndex = true;
    const tree = await open();
    expect(app()).toBeNull();
    expect(words(tree)).toContain('couldn’t open its storage');
    native.faults.readIndex = false;
    await press(tree, 'Try Again');
    expect(app()!.water.entries).toHaveLength(12);
  });
});

describe('a list kept in a file of its own cannot be read', () => {
  it('is never taken for an empty one, however often it is tried, and nothing is saved over it', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    expect(app()!.water.loadFailed).toBe(true);
    await act(async () => app()!.water.reload());
    await settle();
    expect(app()!.water.loadFailed).toBe(true);
    expect(await add(drink('new'))).toBe(false);
    expect(await add(drink('new'))).toBe(false);
    expect(idsOn()).toHaveLength(12);
  });

  it('is there again at the next launch: until then nothing at all is saved, as that would drop it from the index', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    expect(await add(drink('other', PAST))).toBe(false);
    expect(app()!.water.lastFailure()).toMatch(/close VITA completely/);
    expect(native.indexed()).toContain(water(TODAY));
    native.faults.readFile = () => false;
    await open();
    expect(app()!.water.entries).toHaveLength(12);
    expect(await add(drink('new'))).toBe(true);
    expect(idsOn()).toHaveLength(13);
  });

  it('still unreadable at the next launch: the rest can be used, and that list stays locked for good', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    await open();
    expect(app()!.water.loadFailed).toBe(true);
    expect(await add(drink('other', PAST))).toBe(true);
    native.faults.readFile = () => false;
    for (let i = 0; i < 2; i += 1) {
      await open();
      expect(app()!.water.loadFailed).toBe(true);
      expect(await add(drink('new'))).toBe(false);
      expect(idsOn(PAST)).toEqual(['small', 'other']);
    }
    expect(native.disk.files.get(water(TODAY))).toContain('w0');
  });

  it('whose file is gone is reported as unreadable, at later launches too', async () => {
    await used();
    native.disk.files.delete(water(TODAY));
    await open();
    expect(app()!.water.loadFailed).toBe(true);
    expect(await add(drink('new'))).toBe(false);
    expect(await add(drink('other', PAST))).toBe(true);
    await open();
    expect(app()!.water.loadFailed).toBe(true);
  });

  it('a backup is refused every time, never made without it', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    native.restart();
    for (let i = 0; i < 2; i += 1) {
      await expect(createBackup(files, '1.0.0')).rejects.toBeInstanceOf(BackupNotMadeError);
    }
  });
});

describe('the index cannot be written', () => {
  it('a save that is tried again is not called saved until the index has it', async () => {
    await used();
    native.faults.writeIndex = true;
    const day = shiftLogDate(TODAY, -2);
    // Long enough for a file of its own: the library only reports the first failure.
    const long = { ...drink('long', day), note: 'x'.repeat(1100) } as WaterEntry;
    expect(await add(long)).toBe(false);
    expect(await add({ ...long, id: 'long2' })).toBe(false);
    native.faults.writeIndex = false;
    expect(await add({ ...long, id: 'long3' })).toBe(true);
    expect(native.indexed()).toContain(water(day));
  });

  it('a restore that had to be put back is not called undone until the index has it', async () => {
    await used();
    const backup = await createBackup(files, '1.0.0');
    const checked = await checkBackup(files, backup.uri);
    await add(drink('since'));
    native.faults.writeIndex = true;
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    expect(outcome).toBe('unresolved');
    expect(files.journal).not.toBeNull();
    native.faults.writeIndex = false;
    await open();
    expect(app()!.water.entries).toHaveLength(13);
    expect(idsOn()).toHaveLength(13);
  });

  it('nor when there was nothing to put back, however often that is tried', async () => {
    await used();
    const saved = files.backups.get((await createBackup(files, '1.0.0')).uri)!;
    // A new phone, with only that backup.
    native.disk.index = null;
    native.disk.files.clear();
    files.installed = null;
    await open();
    files.backups.set('memory://saved', saved);
    const checked = await checkBackup(files, 'memory://saved');
    const mark = jest.spyOn(files, 'writeMarker').mockImplementation(async () => {
      native.faults.writeIndex = true;
      throw new Error('disk full');
    });
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    expect(outcome).toBe('unresolved');
    await act(async () => void (await recoverInterruptedRestore(files)));
    expect(files.journal).not.toBeNull();
    mark.mockRestore();
    native.faults.writeIndex = false;
    await open();
    expect(files.journal).toBeNull();
    expect(app()!.water.entries).toEqual([]);
    expect(native.indexed().filter((key) => key.startsWith('vita:v1:'))).toEqual([]);
  });

  it.each([1, 2, 3, 4, 5, 6])('from write %i of a restore on: the next launch has all the old records or all the new ones, and can save', async (k) => {
    await used();
    const checked = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    await add(drink('since'));
    await add(drink('later', shiftLogDate(TODAY, -3)));
    let writes = 0;
    Object.defineProperty(native.faults, 'writeIndex', { configurable: true, get: () => (writes += 1) >= k });
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    // The app closes there, and iOS can write again.
    Object.defineProperty(native.faults, 'writeIndex', { configurable: true, value: false, writable: true });
    await open();
    expect(files.journal).toBeNull();
    const now = app()!.water.entries.length;
    expect(outcome === 'restored' ? [12] : [12, 13]).toContain(now);
    expect(native.indexed().includes(water(shiftLogDate(TODAY, -3)))).toBe(now === 13);
    expect(await add(drink('next'))).toBe(true);
    await expect(createBackup(files, '1.0.0')).resolves.toBeDefined();
  });

  it('a restore leaves nothing locked that it replaced', async () => {
    await used();
    const checked = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    // Noted as unreadable once, on a day that the backup does not have.
    const old = water(shiftLogDate(TODAY, -5));
    files.installed = files.installed!.replace('"unread":[]', `"unread":["${old}"]`);
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    expect(outcome).toBe('restored');
    await open();
    expect(app()!.water.entries).toHaveLength(12);
    await expect(createBackup(files, '1.0.0')).resolves.toBeDefined();
  });
});

describe('deleting everything', () => {
  const erase = async () => {
    let outcome!: string;
    await act(async () => void (outcome = await deleteEverything(files)));
    await act(async () => reloadEverything());
    await settle();
    return outcome;
  };

  it('leaves nothing readable in a large file that iOS does not remove, and does not say so when it cannot', async () => {
    await used();
    native.faults.removeFile = () => true;
    native.faults.writeFile = () => true;
    expect(await erase()).toBe('unresolved');
    expect(deletionState()).toBe('unfinished');
    native.faults.writeFile = () => false;
    expect(await erase()).toBe('deleted');
    expect([...native.disk.files.values()].join('').trim()).toBe('');
  });

  it('reaches a list that VITA could not read, at a later launch too', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    await open();
    await add(drink('other', PAST));
    native.faults.removeFile = () => true;
    await open();
    expect(await erase()).toBe('deleted');
    expect([...native.disk.files.values()].join('').trim()).toBe('');
    expect(await add(drink('new'))).toBe(true);
  });

  it('does not claim everything is gone after the index was lost, even if it was interrupted', async () => {
    await used();
    native.disk.index = '{';
    const tree = await open();
    await press(tree, 'Open Without Them');
    await answer('Open Without Them');
    files.fail('removeDeletion', 1, 1);
    expect(await erase()).toBe('unresolved');
    alert.mockClear();
    await open();
    expect(alert.mock.calls.map(([title]) => title)).toEqual(['VITA can’t confirm that everything is gone']);
    expect(app()).not.toBeNull();
    await add(drink('new'));
    expect(await erase()).toBe('values-unknown');
  });

  it('never touches what another part of the phone stored beside it', async () => {
    await used();
    await AsyncStorage.setItem('someone-else', 'x'.repeat(2000));
    expect(await erase()).toBe('deleted');
    expect(native.indexed()).toEqual(['someone-else']);
    expect(native.disk.files.get('someone-else')).toBe('x'.repeat(2000));
  });
});

const remove = async (id: string) => {
  let done = false;
  await act(async () => void (done = await app()!.water.removeEntry(id)));
  await settle();
  return done;
};
const titles = () => alert.mock.calls.map(([title]) => title);
const works = (name: Parameters<MemoryFiles['fail']>[0]) => files.fail(name, Infinity, 0);
/** What the files on disk still say, blanks aside. */
const leftOnDisk = () => [...native.disk.files.values()].join('').trim();
const erase = async () => {
  let outcome!: string;
  await act(async () => void (outcome = await deleteEverything(files)));
  await act(async () => reloadEverything());
  await settle();
  return outcome;
};

describe('the evidence of what could not be read cannot be read itself', () => {
  it('VITA does not open: a list that was locked would look as if it had never been written', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    await open();
    // Another list is saved, so the index is written again without the one that could not be read.
    expect(await add(drink('other', PAST))).toBe(true);
    expect(native.indexed()).not.toContain(water(TODAY));
    const original = native.disk.files.get(water(TODAY));
    native.faults.readFile = () => false;

    files.fail('readInstalled');
    const tree = await open();
    if (app()) await add(drink('over'));
    expect(native.disk.files.get(water(TODAY))).toBe(original);
    expect(app()).toBeNull();
    expect(words(tree)).toContain('couldn’t open its storage');
    await press(tree, 'Try Again');
    expect(app()).toBeNull();

    works('readInstalled');
    await press(tree, 'Try Again');
    expect(app()!.water.loadFailed).toBe(true);
    expect(await add(drink('over'))).toBe(false);
    expect(native.disk.files.get(water(TODAY))).toBe(original);
    expect(idsOn(PAST)).toEqual(['small', 'other']);
  });

  it('once, at any later launch: the list is still locked at the one after', async () => {
    await used();
    native.faults.readFile = (key) => key === water(TODAY);
    await open();
    await open();
    await add(drink('other', PAST));
    native.faults.readFile = () => false;
    const evidence = files.installed;
    for (let i = 0; i < 2; i += 1) {
      files.fail('readInstalled');
      await open();
      expect(app()).toBeNull();
      works('readInstalled');
      expect(files.installed).toBe(evidence);
      await open();
      expect(app()!.water.loadFailed).toBe(true);
    }
  });
});

describe('deleting everything, where something could be left unseen', () => {
  it('reaches the file of a list that an earlier version made short', async () => {
    await used();
    // iOS does not say that it could not remove the file.
    native.faults.removeFile = () => true;
    await AsyncStorage.setItem(water(TODAY), JSON.stringify([drink('w0')]));
    expect(JSON.parse(native.disk.index!)[water(TODAY)]).toContain('w0');
    expect(native.disk.files.get(water(TODAY))).toContain('w8');
    expect(await erase()).toBe('deleted');
    expect(leftOnDisk()).toBe('');
  });

  it.each([
    ['short', 2],
    ['empty', 0],
  ])('a list that becomes %s leaves nothing behind in its file, as VITA could not name it later', async (_how, left) => {
    await used();
    native.faults.removeFile = () => true;
    for (let i = 11; i >= left; i -= 1) await remove(`w${i}`);
    expect(app()!.water.entries).toHaveLength(left);
    expect(native.disk.files.get(water(TODAY))).not.toContain('w8');
    await open();
    expect(app()!.water.entries).toHaveLength(left);
    for (let i = left - 1; i >= 0; i -= 1) await remove(`w${i}`);
    expect(leftOnDisk()).not.toMatch(/w\d/);
    expect(await erase()).toBe('deleted');
  });

  /** Asked for, and stopped before any value was reached. */
  const stopped = async () => {
    await used();
    native.faults.writeFile = () => true;
    expect(await erase()).toBe('unresolved');
    native.faults.writeFile = () => false;
    alert.mockClear();
  };

  it('says it is not sure if the index is lost before it is finished', async () => {
    await stopped();
    native.disk.index = null;
    await open();
    expect(leftOnDisk()).not.toBe('');
    expect(titles()).toEqual(['VITA can’t confirm that everything is gone']);
    // And does not forget that.
    await open();
    await add(drink('new'));
    expect(await erase()).toBe('values-unknown');
  });

  it.each(['removeInstalled', 'publishInstalled', 'removeDeletion', 'readDeletion', 'otherBackupCopies', 'ownedLeft'] as const)(
    'nor does it forget that when %s fails on the way',
    async (step) => {
      await stopped();
      native.disk.index = '{';
      files.fail(step, 1, 2);
      for (let i = 0; i < 4 && titles().length === 0; i += 1) await open();
      expect(titles()).toEqual(['VITA can’t confirm that everything is gone']);
    },
  );

  it('is sure when the index was there all along, wherever it was interrupted', async () => {
    for (const step of ['clearOwned', 'removeInstalled', 'removeDeletion', 'ownedLeft'] as const) {
      await used();
      files.fail(step, 1, 1);
      await erase();
      works(step);
      if (deletionState() !== null) {
        alert.mockClear();
        await open();
        expect([step, ...titles()]).toEqual([step, 'Everything was deleted']);
      }
      expect(leftOnDisk()).toBe('');
      expect(native.indexed()).toEqual([]);
      expect(files.installed).toBeNull();
    }
  });

  /** A restore that could be neither finished nor undone. */
  const stuck = async () => {
    await used();
    const checked = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    native.faults.writeIndex = true;
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    expect(outcome).toBe('unresolved');
    native.faults.writeIndex = false;
  };

  it('from the screen of an unfinished restore, it says so too', async () => {
    await stuck();
    files.journal = files.journal!.slice(0, -20);
    native.disk.index = null;
    const tree = await open();
    expect(words(tree)).toContain('A restore isn’t finished');
    await press(tree, 'Delete Everything');
    await answer('Delete Everything');
    expect(titles()[titles().length - 1]).toBe('VITA can’t confirm that everything is gone');
    expect(app()).not.toBeNull();
  });

  it('a restore undone after the index was lost brings the records back, and the loss is remembered', async () => {
    await stuck();
    native.disk.index = null;
    await open();
    expect(files.journal).toBeNull();
    expect(app()!.water.entries).toHaveLength(12);
    expect(await erase()).toBe('values-unknown');
  });

  it('never touches what another part of the phone stored, short or long', async () => {
    await used();
    await AsyncStorage.setItem('someone-short', 'x');
    await AsyncStorage.setItem('someone-else', 'x'.repeat(2000));
    expect(await erase()).toBe('deleted');
    expect(native.indexed().sort()).toEqual(['someone-else', 'someone-short']);
    expect(native.disk.files.get('someone-else')).toBe('x'.repeat(2000));
  });
});

describe('a long list could not be written, and iOS answers with what was not stored', () => {
  const broken = async () => {
    await used();
    native.faults.writeFile = (key) => key === water(TODAY);
  };
  const ALL = many().map(({ id }) => id);

  it('a deletion that failed is not made real by adding something else', async () => {
    await broken();
    expect(await remove('w0')).toBe(false);
    expect(idsOn()).toEqual(ALL);
    native.faults.writeFile = () => false;
    expect(await add(drink('new'))).toBe(true);
    expect(idsOn()).toEqual([...ALL, 'new']);
    await open();
    expect(app()!.water.entries.map(({ id }) => id)).toEqual([...ALL, 'new']);
  });

  it('an entry that could not be added is not there twice after it is added again', async () => {
    await broken();
    expect(await add(drink('first try'))).toBe(false);
    native.faults.writeFile = () => false;
    expect(await add(drink('second try'))).toBe(true);
    expect(idsOn()).toEqual([...ALL, 'second try']);
  });

  it('a backup is not made without a record that is still stored', async () => {
    await broken();
    await remove('w0');
    await expect(createBackup(files, '1.0.0')).rejects.toBeInstanceOf(BackupNotMadeError);
    native.faults.writeFile = () => false;
    const { uri } = await createBackup(files, '1.0.0');
    expect(idsOn()).toEqual(ALL);
    const { values } = await checkBackup(files, uri);
    expect(values.get(water(TODAY))).toBe(native.disk.files.get(water(TODAY)));
  });

  it('while it cannot tell, it says so, shows what was there before, and refuses only that list', async () => {
    await broken();
    await remove('w0');
    expect(app()!.water.lastFailure()).toMatch(/can't tell whether that was saved/);
    expect(app()!.water.entries).toHaveLength(12);
    await act(async () => app()!.water.reload());
    await settle();
    expect(app()!.water.entries).toHaveLength(12);
    expect(await add(drink('new'))).toBe(false);
    expect(app()!.water.lastFailure()).toMatch(/close VITA completely/);
    expect(await add(drink('other', PAST))).toBe(true);
  });

  it('a restore does not begin until it can tell', async () => {
    await used();
    const checked = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    native.faults.writeFile = (key) => key === water(TODAY);
    await remove('w0');
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    expect(outcome).toBe('unchanged');
    expect(files.journal).toBeNull();
    expect(idsOn()).toEqual(ALL);
  });

  it.each(['restart', 'reload'] as const)('after a %s that list is still doubted until iOS has written it', async (how) => {
    await broken();
    await remove('w0');
    await open(how);
    expect(app()!.water.entries).toHaveLength(12);
    await expect(createBackup(files, '1.0.0')).rejects.toBeInstanceOf(BackupNotMadeError);
    expect(await add(drink('new'))).toBe(false);
    expect(idsOn()).toEqual(ALL);
    native.faults.writeFile = () => false;
    await open(how);
    expect(await add(drink('new'))).toBe(true);
    expect(idsOn()).toEqual([...ALL, 'new']);
    expect(files.installed).not.toContain(water(TODAY));
  });

  it('a list that becomes short needs no index: what was said to be saved is what is stored', async () => {
    await used();
    let left = many();
    while (JSON.stringify(left.slice(1)).length > 1024) {
      expect(await remove(left[0].id)).toBe(true);
      left = left.slice(1);
    }
    native.faults.writeIndex = true;
    expect(await remove(left[0].id)).toBe(true);
    native.faults.writeIndex = false;
    // The app closes there.
    await open();
    expect(app()!.water.loadFailed).toBe(false);
    expect(app()!.water.entries.map(({ id }) => id)).toEqual(left.slice(1).map(({ id }) => id));
  });

  it('after a failed index, a backup holds what is stored by then', async () => {
    await used();
    native.faults.writeIndex = true;
    await act(async () => void (await app()!.water.removeEntry('w0')));
    await add(drink('other', PAST));
    await expect(createBackup(files, '1.0.0')).rejects.toBeInstanceOf(BackupNotMadeError);
    native.faults.writeIndex = false;
    const { values } = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    const index = JSON.parse(native.disk.index!) as Record<string, string | null>;
    for (const [key, text] of values) expect(index[key] ?? native.disk.files.get(key)).toBe(text);
    expect(Object.keys(index).filter((key) => key.startsWith('vita:v1:')).sort()).toEqual([...values.keys()]);
  });
});

describe('restoring onto a new phone', () => {
  /** An empty phone, with a backup of twelve drinks today and one yesterday. */
  const newPhone = async () => {
    await used();
    const saved = files.backups.get((await createBackup(files, '1.0.0')).uri)!;
    native.disk.index = null;
    native.disk.files.clear();
    files.installed = null;
    await open();
    expect(app()!.water.entries).toEqual([]);
    files.backups.set('memory://saved', saved);
    return checkBackup(files, 'memory://saved');
  };
  const restore = async (checked: Awaited<ReturnType<typeof newPhone>>) => {
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, checked)));
    return outcome;
  };
  const losesIndex = async () => {
    native.disk.index = null;
    const tree = await open();
    expect(app()).toBeNull();
    expect(words(tree)).toContain('can’t find your records');
  };

  it('leaves the evidence at once: an index lost before anything else happens is noticed', async () => {
    expect(await restore(await newPhone())).toBe('restored');
    await losesIndex();
  });

  it('nor is it called restored without it', async () => {
    const checked = await newPhone();
    files.fail('publishInstalled');
    expect(await restore(checked)).toBe('unchanged');
    works('publishInstalled');
    await open();
    expect(app()!.water.entries).toEqual([]);
  });

  it('a restore finished at the next launch leaves it too', async () => {
    const checked = await newPhone();
    files.fail('removeJournal');
    expect(await restore(checked)).toBe('unresolved');
    works('removeJournal');
    // As one left by a version that kept no evidence.
    files.installed = null;
    files.fail('publishInstalled');
    await open();
    expect(app()).toBeNull();
    expect(files.journal).not.toBeNull();
    works('publishInstalled');
    await open();
    expect(app()!.water.entries).toHaveLength(12);
    await losesIndex();
  });

  it('a finished restore whose records are lost before it is closed is not announced as restored', async () => {
    const checked = await newPhone();
    files.fail('removeJournal');
    expect(await restore(checked)).toBe('unresolved');
    works('removeJournal');
    alert.mockClear();
    await losesIndex();
    expect(titles()).toEqual([]);
  });

  it('one that was put back on an empty phone leaves an app that opens, and can be deleted for certain', async () => {
    const checked = await newPhone();
    files.fail('writeMarker');
    expect(await restore(checked)).toBe('unchanged');
    works('writeMarker');
    await open();
    expect(app()!.water.entries).toEqual([]);
    expect(await erase()).toBe('deleted');
  });

  it('files it wrote before iOS closed the app, which no index names, are deleted too', async () => {
    const checked = await newPhone();
    const old = native.disk.index;
    files.fail('writeMarker');
    files.fail('removeJournal');
    await restore(checked);
    // Closed after the files were written, before the index was.
    native.disk.index = old;
    native.disk.files.set(water(TODAY), JSON.stringify(many()));
    works('writeMarker');
    works('removeJournal');
    await open();
    expect(app()!.water.entries).toEqual([]);
    await erase();
    expect(leftOnDisk()).toBe('');
  });
});

describe('from the screen that stands in for the app when storage is damaged, everything can be deleted', () => {
  const OTHER = 'x'.repeat(2000);
  const find = (tree: ReactTestRenderer, label: string) =>
    tree.root.findAll((node) => typeof node.props.onPress === 'function' && node.props.label === label);
  const everything = () =>
    JSON.stringify([
      native.disk.index,
      [...native.disk.files],
      files.installed,
      files.deletion,
      [...files.writes],
      [...files.backups],
      [...(files.folders.get('photos') ?? [])],
    ]);
  const cut = () => void (files.installed = files.installed!.slice(0, -9));
  const DAMAGE: Record<string, () => void> = {
    'the evidence is damaged': cut,
    'what was kept before a change is damaged': () => void files.writes.set('aaaaaaaaaaaaaaaaaaaa', '{"t":"vita-write","v":2'),
    'the index is damaged': () => void (native.disk.index = '{'),
  };
  /** Something of everything, and then the damage. */
  async function damaged(harm: () => void = cut) {
    await used();
    await AsyncStorage.setItem('someone-else', OTHER);
    files.folders.set('photos', new Map([['j1/a.jpg', image(1)]]));
    files.backups.set('memory://saved', 'a backup the person saved');
    harm();
    alert.mockClear();
    const tree = await open();
    expect(app()).toBeNull();
    return tree;
  }
  const againLabel = (tree: ReactTestRenderer) => (find(tree, 'Try Again').length > 0 ? 'Try Again' : 'Check Again');
  /** All of VITA's is gone, all that is not VITA's is there, and VITA can be used. */
  async function gone({ named = true } = {}) {
    if (named) expect([...native.disk.files].filter(([key]) => key !== 'someone-else').map(([, text]) => text).join('').trim()).toBe('');
    expect(files.folders.size + files.writes.size).toBe(0);
    expect([files.deletion, deletionState()]).toEqual([null, null]);
    expect(files.backups.get('memory://saved')).toBe('a backup the person saved');
    expect(app()!.water.entries).toEqual([]);
    expect(await add(drink('new'))).toBe(true);
    await open();
    expect(app()!.water.entries.map(({ id }) => id)).toEqual(['new']);
  }

  for (const [what, harm] of Object.entries(DAMAGE)) {
    it(`${what}: Cancel changes nothing, and confirming deletes it all without calling that certain`, async () => {
      const tree = await damaged(harm);
      const before = everything();
      expect(find(tree, againLabel(tree)).length).toBeGreaterThan(0);
      await press(tree, 'Delete Everything');
      const [title, text, choices] = alert.mock.calls[0] as [string, string, { text: string; style: string }[]];
      expect(title).toBe('Delete everything in VITA?');
      expect(text).toMatch(/can’t be undone/);
      expect(choices.map((choice) => [choice.text, choice.style])).toEqual([['Cancel', 'cancel'], ['Delete Everything', 'destructive']]);
      expect(everything()).toBe(before);
      await answer('Cancel');
      expect(everything()).toBe(before);
      expect(app()).toBeNull();
      await press(tree, againLabel(tree));
      expect(everything()).toBe(before);

      await press(tree, 'Delete Everything');
      await answer('Delete Everything');
      expect(titles().slice(-1)).toEqual(['VITA can’t confirm that everything is gone']);
      expect(titles()).not.toContain('Everything was deleted');
      const indexed = what !== 'the index is damaged';
      // Without an index, what else is there cannot be named by anyone.
      if (indexed) expect(await AsyncStorage.getItem('someone-else')).toBe(OTHER);
      expect(native.disk.files.get('someone-else')).toBe(OTHER);
      await gone({ named: indexed });
    });
  }

  it('Try Again still opens VITA with everything there, once the file is whole', async () => {
    let whole = '';
    const tree = await damaged(() => {
      whole = files.installed!;
      cut();
    });
    await press(tree, 'Delete Everything');
    await answer('Cancel');
    files.installed = whole;
    await press(tree, 'Try Again');
    expect(app()!.water.entries).toHaveLength(12);
  });

  it('a file that iOS can no longer read as text does not stand in the way', async () => {
    const read = files.readInstalled;
    // As `File.text()` does with bytes that are not text, until the file is replaced.
    files.readInstalled = async () => {
      const text = await read.call(files);
      if (text === 'not text') throw new Error('The file couldn’t be opened.');
      return text;
    };
    try {
      const tree = await damaged(() => void (files.installed = 'not text'));
      await press(tree, 'Delete Everything');
      await answer('Delete Everything');
      expect(titles().slice(-1)).toEqual(['VITA can’t confirm that everything is gone']);
      await gone();
    } finally {
      files.readInstalled = read;
    }
  });

  it('nothing is deleted when the request cannot be stored, and the screen stays', async () => {
    const tree = await damaged();
    const before = everything();
    files.fail('publishDeletion');
    await press(tree, 'Delete Everything');
    await answer('Delete Everything');
    expect(words(tree)).toMatch(/Nothing was deleted, and you can try again/);
    expect(everything()).toBe(before);
    works('publishDeletion');
    await press(tree, 'Delete Everything');
    await answer('Delete Everything');
    await gone();
  });

  it('nothing can be asked for while VITA is looking', async () => {
    const tree = await damaged();
    const asking = find(tree, 'Delete Everything')[0].props as { onPress: () => void };
    await act(async () => {
      find(tree, 'Try Again')[0].props.onPress();
      asking.onPress();
    });
    await settle();
    expect(alert).not.toHaveBeenCalled();
  });

  for (const step of ['clearOwned', 'ownedLeft', 'publishInstalled', 'removeDeletion'] as const) {
    it.each(['Try Again', 'the next launch'])(`stopped at ${step}, it is finished by %s, and VITA then opens`, async (how) => {
      const tree = await damaged();
      files.fail(step);
      await press(tree, 'Delete Everything');
      await answer('Delete Everything');
      expect(words(tree)).toContain('Deleting isn’t finished');
      expect(titles()).toEqual(['Delete everything in VITA?']);
      expect(app()).toBeNull();
      works(step);
      if (how === 'Try Again') await press(tree, 'Try Again');
      else await open();
      expect(titles().slice(-1)).toEqual(['VITA can’t confirm that everything is gone']);
      await gone();
    });
  }
});
