/**
 * Once everything has been deleted, nothing that began before may delete what
 * is recorded afterwards, or bring back what was deleted. Through the whole
 * app, as the person uses it, over made-up records.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
/** What the providers the app itself mounted hand to its screens, oldest first. */
const mockApps: unknown[] = [];
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  function Stack() {
    const { useWeight, useJourneys, usePhotos } = require('../lib/journey');
    const { useNutrition } = require('../lib/nutrition');
    const { usePeptideContext } = require('../lib/peptides');
    const { useWater } = require('../lib/water');
    const { useTheme } = require('../theme/ThemeProvider');
    const app = {
      weight: useWeight(),
      journeys: useJourneys(),
      photos: usePhotos(),
      nutrition: useNutrition(),
      water: useWater(),
      peptides: usePeptideContext(),
      theme: useTheme(),
      prefs: require('../lib/preferences/usePersistedPrefs').usePersistedPrefs('vita:v1:dashboard:layout', (value: unknown) => value, null),
    };
    const at = require('react').useRef(-1);
    if (at.current < 0) at.current = mockApps.push(app) - 1;
    useEffect(() => {
      mockApps[at.current] = app;
    });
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
import {
  checkBackup,
  createBackup,
  deleteEverything,
  recoverInterruptedRestore,
  reloadEverything,
  restoreBackup,
  resumeDeletion,
} from '../lib/backup';
import { deviceBackupFiles } from '../lib/backup/files';
import { RefusedError, openSession, shiftLogDate, todayLogDate } from '../lib/daily';
import { forgetSession } from '../lib/daily/safeList';
import { deletionState, isRestoreUnresolved } from '../lib/daily/writeGate';
import { WaterProvider } from '../lib/water';
import type { WaterEntry } from '../lib/water';
import { breakMultiSet, image, resetRestoreState, type MemoryFiles } from './backupHarness';
import { put, settle, type App } from './safetyHarness';

type WholeApp = App & { theme: { setMode(mode: 'dark'): void }; prefs: { setValue(value: unknown): void } };
const files = deviceBackupFiles as MemoryFiles;
const REQUEST = '{"t":"vita-deletion","v":1}';
const TODAY = todayLogDate();
const drink = (id: string): WaterEntry =>
  ({ id, logDate: TODAY, loggedAt: new Date().toISOString(), amountMl: 500, enteredAmount: 500, enteredUnit: 'ml' }) as WaterEntry;

const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => flat(node.props.children)).join('\n');
const handler = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll((node) => typeof node.props.onPress === 'function' && node.props.label === label)[0].props.onPress as () => void;
/** All but the mark that VITA has kept records here (`lib/backup/installed.ts`). */
const stored = async () =>
  Object.fromEntries(await AsyncStorage.multiGet([...(await AsyncStorage.getAllKeys())].filter((key) => key !== 'vita:installed').sort()));
const mounted = (tree: ReactTestRenderer) => tree.root.findAllByType(WaterProvider).length > 0;
const newest = () => mockApps[mockApps.length - 1] as WholeApp;

const trees: ReactTestRenderer[] = [];
async function start() {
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
  return tree;
}
async function quit() {
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
}
/** Holds calls to one file operation until released, each on its own. */
function hold(name: 'readDeletion' | 'clearOutgoing' | 'operations' | 'clearOwned', from = 1) {
  const original = files[name] as (...args: unknown[]) => Promise<unknown>;
  const waiting: (() => void)[] = [];
  let n = 0;
  (files as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
    n += 1;
    // What a read says is what was there when it was asked.
    const answer = name === 'readDeletion' ? await original.apply(files, args) : undefined;
    if (n >= from) await new Promise<void>((resolve) => waiting.push(resolve));
    return name === 'readDeletion' ? answer : original.apply(files, args);
  };
  undo.push(() => {
    (files as unknown as Record<string, unknown>)[name] = original;
    waiting.splice(0).forEach((resolve) => resolve());
  });
  return waiting;
}
const undo: (() => void)[] = [];
const release = () => undo.splice(0).forEach((put) => put());

let alert: jest.SpyInstance;
beforeEach(async () => {
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  files.folders.clear();
  files.backups.clear();
  files.markers.clear();
  files.journal = null;
  files.deletion = null;
  files.installed = null;
  resetRestoreState();
  mockApps.length = 0;
  await put('vita:v1:journey:weight', [{ id: 'old', loggedAt: '2026-12-01T08:00:00.000Z', weightKg: 80, enteredUnit: 'kg' }]);
  files.folders.set('photos', new Map([['j1/old.jpg', image(1)]]));
});
afterEach(async () => {
  release();
  await settle();
  alert.mockRestore();
  await quit();
});

describe('P1: a deletion attempt that finishes late', () => {
  it('erases nothing recorded since, when Try Again was pressed twice', async () => {
    files.deletion = REQUEST;
    files.fail('readDeletion', 1, 1);
    const app = await start();
    expect(words(app)).toContain('VITA couldn’t check its storage');

    // Both presses, before the screen can redraw. The second one's read is slow.
    const read = files.readDeletion;
    const late: (() => void)[] = [];
    let n = 0;
    files.readDeletion = async () => {
      const text = await read.call(files);
      if ((n += 1) === 2) await new Promise<void>((resolve) => late.push(resolve));
      return text;
    };
    undo.push(() => (files.readDeletion = read));
    const press = handler(app, 'Try Again');
    await act(async () => {
      press();
      press();
    });
    await settle();
    late.splice(0).forEach((go) => go());
    await settle();
    // One attempt: it looks for the request, and at the end that it is gone.
    expect(n).toBe(2);
    files.readDeletion = read;
    // Only once the first has finished is anything recorded.
    if (!mounted(app)) await settle();
    expect(mounted(app)).toBe(true);
    await act(async () => void (await newest().water.addEntry(drink('new'))));
    await settle();
    expect((await stored())[`vita:v1:water:log:${TODAY}`]).toContain('new');
    expect(alert.mock.calls.filter(([title]) => title === 'Everything was deleted')).toHaveLength(1);
  });

  it('erases nothing recorded since, however late the second attempt is', async () => {
    files.deletion = REQUEST;
    const read = files.readDeletion;
    let go!: () => void;
    const late = new Promise<void>((resolve) => (go = resolve));
    let n = 0;
    files.readDeletion = async () => {
      const text = await read.call(files);
      if ((n += 1) === 1) await late;
      return text;
    };
    undo.push(() => (files.readDeletion = read));
    const first = resumeDeletion(files);
    const second = resumeDeletion(files);
    await settle();
    // If an attempt could finish without the other, someone could record now.
    const early = deletionState() === null && files.deletion === null;
    if (early) {
      await put('vita:v1:journey:weight', [{ id: 'since' }]);
      files.folders.set('photos', new Map([['j2/since.jpg', image(5)]]));
    }
    go();
    await Promise.all([first, second].map((attempt) => attempt.catch(() => null)));
    if (!early) {
      await put('vita:v1:journey:weight', [{ id: 'since' }]);
      files.folders.set('photos', new Map([['j2/since.jpg', image(5)]]));
    }
    await settle();
    for (let launch = 0; launch < 3; launch += 1) {
      expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toContain('since');
      expect(files.folders.get('photos')?.get('j2/since.jpg')).toBe(image(5));
      resetRestoreState();
      expect(await resumeDeletion(files)).toBeNull();
      expect(await recoverInterruptedRestore(files)).toBeNull();
    }
  });

  it('counts no confirmation from before, for deleting or for settling a restore', async () => {
    const asked = openSession();
    expect(await deleteEverything(files, asked)).toBe('deleted');
    await put('vita:v1:journey:weight', [{ id: 'since' }]);
    const made = await createBackup(files, '1.0.0');
    await expect(deleteEverything(files, asked)).rejects.toBeInstanceOf(RefusedError);
    await expect(recoverInterruptedRestore(files, asked)).rejects.toBeInstanceOf(RefusedError);
    expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toContain('since');
    expect(files.backups.has(made.uri)).toBe(true);
    expect(files.deletion).toBeNull();
  });

  it('does not act again on Try Again, or on a confirmation, given before it finished', async () => {
    files.fail('clearOwned');
    files.deletion = REQUEST;
    const app = await start();
    expect(words(app)).toContain('Deleting isn’t finished');
    files.fail('clearOwned', 1, 0);
    const press = handler(app, 'Try Again');
    await act(async () => press());
    await settle();
    expect(mounted(app)).toBe(true);
    await act(async () => void (await newest().water.addEntry(drink('new'))));
    // The old button, pressed after all.
    await act(async () => press());
    await settle();
    expect((await stored())[`vita:v1:water:log:${TODAY}`]).toContain('new');
    expect(files.deletion).toBeNull();
  });
});

describe('P2: what the app held before', () => {
  /** Every way the old providers can still store something. */
  const callbacks: Record<string, (app: WholeApp) => unknown> = {
    'a drink': (app) => app.water.addEntry(drink('back')),
    'undoing a drink’s removal': (app) => app.water.restoreEntry(drink('back'), 0),
    'a water goal': (app) => app.water.setGoal({ amount: 2, unit: 'l' } as never),
    'a water unit': (app) => app.water.setUnit('ml'),
    'a food entry': (app) => app.nutrition.addEntry({ id: 'back', logDate: TODAY } as never),
    'undoing a food entry’s removal': (app) => app.nutrition.restoreEntry({ id: 'back', logDate: TODAY } as never, 0),
    'nutrition goals': (app) => app.nutrition.updateTargets({ calories: 2000 } as never),
    'a saved food': (app) => app.nutrition.saveCustomFood({ vitaId: 'custom:back' } as never),
    'a favorite': (app) => app.nutrition.toggleFavorite({ vitaId: 'usda:back' } as never),
    'a custom peptide': (app) => app.peptides.createCustomDefinition('Back'),
    'a peptide routine': (app) => app.peptides.addToRoutine('bpc-157'),
    'undoing a dose’s deletion': (app) =>
      app.peptides.restoreLog({ id: 'back', setupId: 's', logDate: TODAY, createdAt: new Date().toISOString() } as never),
    'undoing a cleared day': (app) =>
      app.peptides.restoreRoutineDay({ id: 'back', setupId: 's', logDate: TODAY, state: 'skipped' } as never),
    'a skipped day': (app) => app.peptides.markSkipped('another', TODAY),
    'a weigh-in': (app) => app.weight.addEntry(80, 'kg'),
    'a weight unit': (app) => app.weight.setUnit('kg'),
    'starting a Journey': (app) =>
      app.journeys.startJourney({ name: 'Back', plannedEndDate: '2027-12-01', startingWeight: 80, unit: 'kg' } as never),
    'the appearance': (app) => app.theme.setMode('dark'),
    'the home layout': (app) => app.prefs.setValue(['water']),
  };

  async function appThenDeletion() {
    const app = await start();
    const old = newest();
    // Every one of them works before.
    await act(async () => void (await deleteEverything(files)));
    await act(async () => reloadEverything());
    await settle();
    expect(mounted(app)).toBe(true);
    expect(newest()).not.toBe(old);
    return old;
  }

  it('stores nothing afterwards, whichever callback is kept', async () => {
    const old = await appThenDeletion();
    const before = await stored();
    const wrote: string[] = [];
    for (const [name, call] of Object.entries(callbacks)) {
      await act(async () => {
        try {
          await call(old);
        } catch {
          // Refused is what is wanted.
        }
      });
      await settle();
      if (JSON.stringify(await stored()) !== JSON.stringify(before)) wrote.push(name);
      await AsyncStorage.clear();
    }
    expect(wrote).toEqual([]);
    expect(files.folders.has('photos')).toBe(false);
  });

  it('stores all of the same from the app as it is now', async () => {
    await appThenDeletion();
    const idle: string[] = [];
    for (const [name, call] of Object.entries(callbacks)) {
      // Each on its own: an Undo of something still there rightly changes nothing.
      await AsyncStorage.clear();
      const before = JSON.stringify(await stored());
      await act(async () => void (await call(newest())));
      await settle();
      if (JSON.stringify(await stored()) === before) idle.push(name);
    }
    // Says that the callbacks above are real ones, not ones that never store anything.
    expect(idle).toEqual([]);
  });

  it('adds no photo to a Journey started since', async () => {
    const old = await appThenDeletion();
    let journey: { id: string } | null = null;
    await act(async () => {
      journey = await newest().journeys.startJourney({ name: 'New', plannedEndDate: '2027-12-01', startingWeight: 80, unit: 'kg' } as never);
    });
    const before = await stored();
    let added: unknown;
    await act(async () => {
      added = await old.photos.addPhoto({ journeyId: journey!.id, sourceUri: 'file:///tmp/a.jpg', mimeType: 'image/jpeg', takenAt: new Date() });
    });
    expect(added).toBeNull();
    expect(old.photos.lastFailure()).toMatch(/deleted or replaced since/);
    expect(await stored()).toEqual(before);
  });

  it('refuses a change that was still waiting its turn', async () => {
    const session = openSession();
    let go!: () => void;
    const first = session.exclusive('weight', () => new Promise<void>((resolve) => (go = resolve)));
    const ran = jest.fn(async () => undefined);
    const second = session.exclusive('weight', ran);
    const refused = expect(second).rejects.toBeInstanceOf(RefusedError);
    await Promise.resolve();
    forgetSession();
    go();
    await first;
    await refused;
    await expect(session.write(ran)).rejects.toBeInstanceOf(RefusedError);
    expect(ran).not.toHaveBeenCalled();
    await openSession().exclusive('weight', ran);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('refuses a backup that was checked before, and accepts it once chosen and checked again', async () => {
    const made = await createBackup(files, '1.0.0');
    files.backups.set('file:///mine', files.backups.get(made.uri)!);
    // Without photos too, where nothing staged is there to be missed.
    for (const photos of [true, false]) {
      if (!photos) {
        files.folders.delete('photos');
        files.backups.set('file:///mine', files.backups.get((await createBackup(files, '1.0.0')).uri)!);
      }
      const checked = await checkBackup(files, 'file:///mine');
      await deleteEverything(files);
      await put('vita:v1:water:goal', { amount: 1, unit: 'l' });
      files.folders.set('photos', new Map([['j2/since.jpg', image(6)]]));
      const outcome = await restoreBackup(files, checked).catch((error: Error) => error.message);
      expect(outcome).toMatch(/again/);
      expect(await stored()).toEqual({ 'vita:v1:water:goal': '{"amount":1,"unit":"l"}' });
      expect(files.folders.get('photos')?.get('j2/since.jpg')).toBe(image(6));
      expect(files.journal).toBeNull();

      expect(await restoreBackup(files, await checkBackup(files, 'file:///mine'))).toBe('restored');
      expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toContain('old');
    }
  });

  it('keeps Undo working within the same session', async () => {
    await start();
    const { water } = newest();
    await act(async () => void (await water.addEntry(drink('a'))));
    await act(async () => void (await newest().water.removeEntry('a')));
    let undone = false;
    await act(async () => void (undone = await water.restoreEntry(drink('a'), 0)));
    expect(undone).toBe(true);
    expect((await stored())[`vita:v1:water:log:${TODAY}`]).toContain('"a"');
  });
});

/**
 * Fuel and Water keep one list per day, made when that day is first opened. A
 * day never opened before the deletion must be as closed to them as any other.
 */
describe('P2-A: a day the app had not opened before everything was deleted', () => {
  const PAST = shiftLogDate(TODAY, -1);
  type Entry = { id: string; name?: string; amountMl?: number };
  type Day = {
    key: string;
    entry(id: string): Entry;
    edit: Partial<Entry>;
    of(app: WholeApp): {
      entries: readonly { id: string }[];
      logDate: string;
      addEntry(entry: Entry): Promise<boolean>;
      restoreEntry(entry: Entry, index: number): Promise<boolean>;
      updateEntry(id: string, changes: Partial<Entry>): Promise<boolean>;
      removeEntry(id: string): Promise<boolean>;
      selectDate(day: string): void;
      lastFailure(): string | null;
    };
  };
  const at = new Date(`${PAST}T12:00:00`).toISOString();
  const kinds: Record<string, Day> = {
    Fuel: {
      key: `vita:v1:foodlog:${PAST}`,
      entry: (id) => ({
        id,
        logDate: PAST,
        loggedAt: at,
        meal: 'Breakfast',
        foodRef: { source: 'vita-custom', sourceId: id, vitaFoodId: `custom:${id}` },
        name: id,
        serving: { label: '1 bowl', quantity: 1, unit: 'bowl' },
        nutrition: { calories: 100, protein: 1, carbs: 1, fat: 1 },
      }),
      edit: { name: 'changed' },
      of: (app) => app.nutrition as never,
    },
    Water: {
      key: `vita:v1:water:log:${PAST}`,
      entry: (id) => ({ ...drink(id), logDate: PAST, loggedAt: at }),
      edit: { amountMl: 999 },
      of: (app) => app.water as never,
    },
  };
  /** What each kept callback does. */
  const changes: Record<string, (day: Day, app: WholeApp) => Promise<boolean>> = {
    add: (day, app) => day.of(app).addEntry(day.entry('added')),
    'restore, as Undo does': (day, app) => day.of(app).restoreEntry(day.entry('old'), 0),
    edit: (day, app) => day.of(app).updateEntry('new', day.edit),
    delete: (day, app) => day.of(app).removeEntry('new'),
  };

  for (const [name, day] of Object.entries(kinds)) {
    for (const [change, call] of Object.entries(changes)) {
      for (const selects of [false, true]) {
        it(`${name}: ${change}${selects ? ', after going to that day' : ''}, is refused to the old provider`, async () => {
          await put(day.key, [day.entry('old')]);
          await start();
          const old = newest();
          await act(async () => void (await deleteEverything(files)));
          await act(async () => reloadEverything());
          await settle();
          expect(newest()).not.toBe(old);
          expect(await stored()).toEqual({});

          await act(async () => void (await day.of(newest()).addEntry(day.entry('new'))));
          const before = await stored();
          expect(JSON.parse(before[day.key]!).map((entry: Entry) => entry.id)).toEqual(['new']);

          if (selects) {
            await act(async () => day.of(old).selectDate(PAST));
            await settle();
          }
          let done: boolean | undefined;
          await act(async () => void (done = await call(day, old)));
          await settle();
          expect(await stored()).toEqual(before);
          expect(done).toBe(false);
          expect(day.of(old).lastFailure()).toMatch(/deleted or replaced since/);

          // And it is still so at the next launch.
          await quit();
          resetRestoreState();
          await start();
          await act(async () => day.of(newest()).selectDate(PAST));
          await settle();
          expect(day.of(newest()).entries.map((entry) => entry.id)).toEqual(['new']);
          expect(await stored()).toEqual(before);
        });
      }
    }

    it(`${name}: the app as it is now can still do all of them on that day`, async () => {
      await start();
      await act(async () => void (await deleteEverything(files)));
      await act(async () => reloadEverything());
      await settle();
      const now = () => day.of(newest());
      await act(async () => now().selectDate(PAST));
      await settle();
      const saved = async () => JSON.parse((await stored())[day.key] ?? '[]') as Entry[];
      const did: boolean[] = [];
      const run = (task: () => Promise<boolean>) => act(async () => void did.push(await task()));
      await run(() => now().addEntry(day.entry('new')));
      await run(() => now().updateEntry('new', day.edit));
      expect(await saved()).toEqual([expect.objectContaining({ id: 'new', ...day.edit })]);
      await run(() => now().removeEntry('new'));
      expect(await saved()).toEqual([]);
      await run(() => now().restoreEntry(day.entry('new'), 0));
      expect((await saved()).map((entry) => entry.id)).toEqual(['new']);
      expect(did).toEqual([true, true, true, true]);
    });
  }

  it('Peptides, which keep a list per day too, refuse it', async () => {
    await start();
    const old = newest();
    await act(async () => void (await deleteEverything(files)));
    await act(async () => reloadEverything());
    await settle();
    let answers: unknown[] = [];
    await act(async () => {
      answers = [
        await old.peptides.restoreLog({ id: 'back', setupId: 's', logDate: PAST, createdAt: at } as never),
        await old.peptides.markSkipped('s', PAST),
      ];
    });
    expect(answers).toEqual([false, false]);
    expect(await stored()).toEqual({});
  });
});

describe('P4: nothing opens until the cleanup after a restore is over', () => {
  async function unresolvedRestore() {
    const made = await createBackup(files, '1.0.0');
    const checked = await checkBackup(files, made.uri);
    await put('vita:v1:journey:weight', [{ id: 'since' }]);
    const repair = breakMultiSet();
    expect(await restoreBackup(files, checked)).toBe('unresolved');
    return repair;
  }

  for (const step of ['operations', 'clearOutgoing', 'clearOwned'] as const) {
    it(`Try Again, held at ${step}`, async () => {
      const repair = await unresolvedRestore();
      const app = await start();
      expect(words(app)).toContain('A restore isn’t finished');
      repair();
      const waiting = hold(step);
      await act(async () => handler(app, 'Try Again')());
      await settle();
      expect(waiting.length).toBeGreaterThan(0);
      expect(mounted(app)).toBe(false);
      await expect(createBackup(files, '1.0.0')).rejects.toThrow();
      await act(async () => release());
      await settle();
      expect(mounted(app)).toBe(true);
      expect(isRestoreUnresolved()).toBe(false);

      // What is made from here on stays, though the old button is pressed again.
      const made = await createBackup(files, '1.0.0');
      expect(files.backups.has(made.uri)).toBe(true);
    });

    it(`at launch, held at ${step}`, async () => {
      const waiting = hold(step);
      const app = await start();
      expect(waiting.length).toBeGreaterThan(0);
      expect(mounted(app)).toBe(false);
      await expect(createBackup(files, '1.0.0')).rejects.toThrow();
      await act(async () => release());
      await settle();
      expect(mounted(app)).toBe(true);
    });
  }

  it('a second press of Try Again cleans up nothing made since', async () => {
    const repair = await unresolvedRestore();
    const app = await start();
    repair();
    const press = handler(app, 'Try Again');
    await act(async () => {
      press();
      press();
    });
    await settle();
    expect(mounted(app)).toBe(true);
    const made = await createBackup(files, '1.0.0');
    await act(async () => press());
    await settle();
    expect(files.backups.has(made.uri)).toBe(true);
    expect(mounted(app)).toBe(true);
  });
});

describe('P5: values that are not VITA’s', () => {
  it('stay, even when written just after the storage was seen to be empty', async () => {
    const mock = AsyncStorage.getAllKeys as jest.Mock;
    const working = mock.getMockImplementation()!;
    // After the first time it is seen to be empty, then after the second, and so on.
    let at = 1;
    for (; ; at += 1) {
      await put('vita:v1:journey:weight', []);
      await AsyncStorage.removeItem('other-project');
      let empty = 0;
      mock.mockImplementation(async () => {
        const keys = await working();
        if (keys.every((key: string) => key === 'vita:installed') && (empty += 1) === at) await AsyncStorage.setItem('other-project', 'theirs');
        return keys;
      });
      const outcome = await deleteEverything(files);
      mock.mockImplementation(working);
      expect(outcome).toBe('deleted');
      if (empty < at) break;
      expect(await stored()).toEqual({ 'other-project': 'theirs' });
    }
    expect(at).toBeGreaterThan(2);
  });
});
