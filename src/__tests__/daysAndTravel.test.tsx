/**
 * Midnight while the app stays open, a time zone that changes under the
 * records, and forms left open while the record they edit changes.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  useFocusEffect: () => undefined,
  router: { back: jest.fn(), push: jest.fn(), replace: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn(), canDismiss: () => true },
  Redirect: () => null,
  useLocalSearchParams: () => mockParams,
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { Alert, AppState, Text } from 'react-native';
import { act, type ReactTestRenderer } from 'react-test-renderer';
import JourneyTab from '../app/(vita)/(tabs)/journey';
import EditFood from '../app/(vita)/fuel/entry/[id]';
import FoodLog from '../app/(vita)/fuel/log';
import EditDose from '../app/(vita)/peptides/log/[id]';
import Peptides from '../app/(vita)/peptides/index';
import EditSetup from '../app/(vita)/peptides/setup/[id]';
import EditWater from '../app/(vita)/water/entry/[id]';
import Water from '../app/(vita)/water/index';
import { toLogDate, todayLogDate } from '../lib/daily';
import { createEntry, type VitaFood } from '../lib/nutrition';
import { createPeptideSetup } from '../lib/peptides';
import { createWaterEntry } from '../lib/water';
import { launch, put, quit, raw, repairStorage, settle, landThenReject } from './safetyHarness';

/** The time zone the whole process is in, as when a phone travels. Jest gives tests a copy of `process`. */
const realProcess = require('vm').runInThisContext('process') as NodeJS.Process;
const HOME = realProcess.env.TZ;
const travelTo = (zone: string | undefined) => {
  if (zone === undefined) delete realProcess.env.TZ;
  else realProcess.env.TZ = zone;
};

const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => flat(node.props.children)).join('\n');
async function press(tree: ReactTestRenderer, label: string | RegExp) {
  const is = (name: unknown) => typeof name === 'string' && (typeof label === 'string' ? name === label : label.test(name));
  const [target] = tree.root.findAll(
    (node) => typeof node.props.onPress === 'function' && (is(node.props.accessibilityLabel) || is(node.props.label)),
  );
  await act(async () => target.props.onPress());
  await settle();
}
const type = (tree: ReactTestRenderer, label: RegExp, text: string) =>
  act(async () =>
    tree.root
      .findAll((node) => typeof node.props.onChangeText === 'function' && label.test(node.props.accessibilityLabel ?? ''))[0]
      .props.onChangeText(text),
  );
const json = async (key: string) => JSON.parse((await raw(key)) ?? '[]');

const clock = (now: Date) =>
  jest.useFakeTimers({
    now,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'setInterval', 'clearInterval', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
const pass = async (ms: number) => {
  await act(async () => jest.advanceTimersByTime(ms));
  await settle();
};

/** Whoever is told when the app comes back to the front. */
let active: ((status: 'active') => void)[] = [];
beforeEach(async () => {
  mockParams = {};
  jest.clearAllMocks();
  active = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    active.push(listener as (status: 'active') => void);
    return { remove: () => void (active = active.filter((other) => other !== listener)) } as ReturnType<typeof AppState.addEventListener>;
  });
  await AsyncStorage.clear();
});
afterEach(async () => {
  repairStorage();
  await quit();
  jest.restoreAllMocks();
  jest.useRealTimers();
  travelTo(HOME);
});

describe('midnight, with the app open the whole time', () => {
  const LATE = new Date(2026, 11, 10, 23, 58, 0);
  const MINUTES = 60_000;

  it('moves on to the new day, and yesterday keeps its records', async () => {
    clock(LATE);
    await put('vita:v1:water:log:2026-12-10', [createWaterEntry({ amount: 8, unit: 'floz' })]);
    const { app } = await launch();
    expect(app().water.entries).toHaveLength(1);
    await pass(3 * MINUTES);
    expect([app().water.logDate, app().nutrition.logDate, app().peptides.today]).toEqual(['2026-12-11', '2026-12-11', '2026-12-11']);
    expect(app().water.entries).toEqual([]);
    expect(await json('vita:v1:water:log:2026-12-10')).toHaveLength(1);
  });

  it('leaves someone who chose an earlier day on that day', async () => {
    clock(LATE);
    const { app } = await launch();
    await act(async () => void (await app().water.selectDate('2026-12-08')));
    await pass(3 * MINUTES);
    expect(app().water.logDate).toBe('2026-12-08');
    expect(app().nutrition.logDate).toBe('2026-12-11');
  });

  it('follows a change of time zone too', async () => {
    travelTo('America/New_York');
    clock(new Date('2026-12-10T20:00:00.000Z'));
    const { app } = await launch();
    expect(app().water.logDate).toBe('2026-12-10');
    travelTo('Asia/Tokyo');
    await pass(2 * MINUTES);
    expect(app().water.logDate).toBe('2026-12-11');
  });

  it('Journey counts the new day', async () => {
    clock(LATE);
    await put('vita:v1:journey:journeys', [
      { id: 'j1', name: 'Chapter', startDate: '2026-12-01', plannedEndDate: '2026-12-31', status: 'active', createdAt: new Date(2026, 11, 1, 9).toISOString() },
    ]);
    const { tree } = await launch(<JourneyTab />);
    expect(words(tree)).toMatch(/Day 10\b/i);
    await pass(3 * MINUTES);
    expect(words(tree)).toMatch(/Day 11\b/i);
  });

  it('a Taken sheet opened before midnight still answers the day it was opened for', async () => {
    clock(LATE);
    const setup = createPeptideSetup(
      'catalog:semaglutide',
      { schedule: { kind: 'daily' }, routineAmount: { authored: { amount: 2, unit: 'mg' }, amountMcg: 2000 } },
      new Date(2026, 11, 1, 9),
      'active',
    );
    await put('vita:v1:peptides:setups', [setup]);
    const { app, tree } = await launch(<Peptides />);
    await press(tree, /^Mark .* as taken$/);
    // The day changes behind it: VITA is left, and opened again four minutes later.
    await pass(4 * MINUTES);
    await act(async () => active.forEach((listener) => listener('active')));
    await settle();
    expect(app().peptides.today).toBe('2026-12-11');
    await press(tree, 'Confirm Taken');
    expect(app().peptides.lastFailure()).toBeNull();
    const [dose] = await json('vita:v1:peptides:log:2026-12-10');
    expect(dose).toMatchObject({ logDate: '2026-12-10', loggedAt: LATE.toISOString() });
    expect(await raw('vita:v1:peptides:log:2026-12-11')).toBeNull();
    expect((await json('vita:v1:peptides:routine:log:2026-12-10'))[0]).toMatchObject({ state: 'taken', logDate: '2026-12-10' });
  });
});

describe('after flying', () => {
  /** 11:30 PM on the 10th in New York is 1:30 PM on the 11th in Tokyo. */
  const AT = '2026-12-11T04:30:20.000Z';
  const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date('2026-12-01T12:00:00.000Z'), 'active');
  const dose = {
    id: 'd', setupId: setup.id, definitionId: setup.definitionId, logDate: '2026-12-10', loggedAt: AT,
    amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 }, createdAt: AT, updatedAt: AT,
  };
  const DAY = 'vita:v1:peptides:log:2026-12-10';
  /** What the form hands over when only the amount was changed: the minute, as the clock here shows it. */
  const sameMinute = () => {
    const at = new Date(AT);
    at.setSeconds(0, 0);
    return at.toISOString();
  };

  beforeEach(async () => {
    travelTo('Asia/Tokyo');
    clock(new Date('2026-12-12T04:00:00.000Z'));
    await put('vita:v1:peptides:setups', [setup]);
    await put(DAY, [dose]);
  });

  it('correcting only the amount of a dose leaves it on the day it was recorded', async () => {
    const { app } = await launch();
    let saved!: boolean;
    await act(async () => void (saved = await app().peptides.updateLog('d', { authoredAmount: 3, authoredUnit: 'mg', loggedAt: sameMinute() })));
    expect(saved).toBe(true);
    expect(await json(DAY)).toEqual([{ ...dose, amount: { authoredAmount: 3, authoredUnit: 'mg', amountMcg: 3000 }, updatedAt: expect.any(String) }]);
    expect(await raw('vita:v1:peptides:log:2026-12-11')).toBeNull();
  });

  it('nor is that refused for a dose that answers a planned day', async () => {
    await put('vita:v1:peptides:routine:log:2026-12-10', [
      { id: 'a', setupId: setup.id, logDate: '2026-12-10', state: 'taken', linkedLogId: 'd', createdAt: AT, updatedAt: AT },
    ]);
    const { app } = await launch();
    await act(async () => void (await app().peptides.updateLog('d', { authoredAmount: 3, authoredUnit: 'mg', loggedAt: sameMinute() })));
    expect(app().peptides.lastFailure()).toBeNull();
    expect((await json(DAY))[0].amount.authoredAmount).toBe(3);
  });

  it('choosing another date still moves it', async () => {
    const { app } = await launch();
    await act(async () => void (await app().peptides.updateLog('d', { authoredAmount: 2, authoredUnit: 'mg', loggedAt: '2026-12-09T04:30:00.000Z' })));
    expect(await raw(DAY)).toBeNull();
    expect((await json('vita:v1:peptides:log:2026-12-09'))[0]).toMatchObject({ id: 'd', logDate: '2026-12-09' });
  });

  describe('west, across the date a Journey began', () => {
    const BEGAN = '2026-12-09T21:00:00.000Z'; // 6 AM on the 10th in Tokyo; 1 PM on the 9th in Los Angeles.
    const first = { id: 'w', journeyId: 'j1', weightKg: 80, enteredUnit: 'kg', loggedAt: BEGAN };
    const WEIGHT = 'vita:v1:journey:weight';
    beforeEach(async () => {
      await put('vita:v1:journey:journeys', [
        { id: 'j1', name: 'Chapter', startDate: '2026-12-10', plannedEndDate: '2026-12-31', status: 'active', createdAt: BEGAN },
      ]);
      await put(WEIGHT, [first]);
      travelTo('America/Los_Angeles');
      jest.setSystemTime(new Date('2026-12-09T23:00:00.000Z'));
      expect(toLogDate(new Date(BEGAN))).toBe('2026-12-09');
    });

    it('the first weigh-in can be corrected, deleted and put back', async () => {
      const { app } = await launch();
      const done: boolean[] = [];
      await act(async () => void done.push(await app().weight.updateEntry('w', { weight: { value: 81, unit: 'kg' } })));
      const now = app().weight.entries[0];
      await act(async () => void done.push(await app().weight.removeEntry('w')));
      await act(async () => void done.push(await app().weight.restoreEntry(now)));
      expect(done).toEqual([true, true, true]);
      expect(await json(WEIGHT)).toEqual([{ ...first, weightKg: 81 }]);
    });

    it('a new weigh-in and a new photo belong to the Journey they are made in', async () => {
      const { app } = await launch();
      const now = new Date();
      let weighed!: boolean;
      let photo: unknown;
      await act(async () => void (weighed = await app().weight.addEntry(79, 'kg', now, 'j1')));
      await act(async () => void (photo = await app().photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///new.jpg', takenAt: now })));
      expect([weighed, photo !== null]).toEqual([true, true]);
    });

    it('a date before it began is still refused', async () => {
      const { app } = await launch();
      let weighed!: boolean;
      await act(async () => void (weighed = await app().weight.addEntry(79, 'kg', new Date('2026-12-08T20:00:00.000Z'), 'j1')));
      expect(weighed).toBe(false);
      expect(app().weight.lastFailure()).toMatch(/before this Journey began/);
      await act(async () => void (weighed = await app().weight.updateEntry('w', { loggedAt: new Date('2026-12-08T20:00:00.000Z') })));
      expect(weighed).toBe(false);
      expect(await json(WEIGHT)).toEqual([first]);
    });
  });
});

describe('a form left open while what it edits was changed elsewhere', () => {
  const TODAY = todayLogDate();
  const STAMP = new Date(`${TODAY}T00:00:01`).toISOString();
  const oats: VitaFood = {
    vitaId: 'vita-custom:oats', source: 'vita-custom', sourceId: 'oats', name: 'Oats',
    servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
    defaultServingIndex: 0, isCustom: true, fetchedAt: STAMP,
  };

  it('water: does not save its older amount over the newer one', async () => {
    const entry = createWaterEntry({ amount: 8, unit: 'floz' });
    const key = `vita:v1:water:log:${TODAY}`;
    await put(key, [entry]);
    mockParams = { id: entry.id };
    const { app, tree } = await launch(<EditWater />);
    await act(async () => void (await app().water.updateEntry(entry.id, { enteredAmount: 20, amountMl: 591 })));
    const newer = await raw(key);
    await press(tree, 'Save changes');
    expect(await raw(key)).toBe(newer);
    expect(words(tree)).toMatch(/has changed since you opened it/);
    expect(router.back).not.toHaveBeenCalled();
  });

  it('food: nor its older serving and meal', async () => {
    const entry = createEntry({ food: oats, servingIndex: 0, quantity: 1, meal: 'Breakfast' });
    const key = `vita:v1:foodlog:${TODAY}`;
    await put(key, [entry]);
    mockParams = { id: entry.id };
    const { app, tree } = await launch(<EditFood />);
    await act(async () => void (await app().nutrition.updateEntry(entry.id, { meal: 'Dinner' })));
    const newer = await raw(key);
    await press(tree, /^Save/);
    expect(await raw(key)).toBe(newer);
    expect(words(tree)).toMatch(/has changed since you opened it/);
  });

  it('a routine: nor its older vial, schedule or notes', async () => {
    const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(STAMP), 'active');
    const key = 'vita:v1:peptides:setups';
    await put(key, [setup]);
    mockParams = { id: setup.id };
    const { app, tree } = await launch(<EditSetup />);
    await type(tree, /amount/i, '4');
    await act(async () => void (await app().peptides.updateSetup(setup.id, { schedule: { kind: 'everyNDays', n: 3 } })));
    const newer = await raw(key);
    await press(tree, 'Save Changes');
    expect(await raw(key)).toBe(newer);
    expect(words(tree)).toMatch(/has changed since you opened it/);
  });

  it('a save that happened but reported failure can simply be repeated', async () => {
    const entry = createWaterEntry({ amount: 8, unit: 'floz' });
    const key = `vita:v1:water:log:${TODAY}`;
    await put(key, [entry]);
    mockParams = { id: entry.id };
    const { tree } = await launch(<EditWater />);
    await type(tree, /amount/i, '12');
    const repair = landThenReject('setItem', (name) => name === key);
    await press(tree, 'Save changes');
    repair();
    await press(tree, 'Save changes');
    expect(router.back).toHaveBeenCalled();
    expect((await json(key))[0].enteredAmount).toBe(12);
  });
});

describe('Delete and Undo, when what is stored is not what the screen shows', () => {
  const TODAY = todayLogDate();
  const STAMP = new Date(`${TODAY}T00:00:01`).toISOString();
  const drink = { ...createWaterEntry({ amount: 8, unit: 'floz' }), later: 'kept' };
  const food: VitaFood = {
    vitaId: 'vita-custom:oats', source: 'vita-custom', sourceId: 'oats', name: 'Oats',
    servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
    defaultServingIndex: 0, isCustom: true, fetchedAt: STAMP,
  };
  const meal = { ...createEntry({ food, servingIndex: 0, quantity: 1, meal: 'Breakfast' }), later: 'kept' };
  const weighed = { id: 'w', journeyId: 'j1', weightKg: 80, enteredUnit: 'kg', loggedAt: STAMP, later: 'kept' };
  const routine = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(STAMP), 'active');
  const dose = {
    id: 'd', setupId: routine.id, definitionId: routine.definitionId, logDate: TODAY, loggedAt: STAMP,
    amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 }, createdAt: STAMP, updatedAt: STAMP, later: 'kept',
  };
  const journey = { id: 'j1', name: 'Chapter', startDate: TODAY, plannedEndDate: '2099-12-31', status: 'active', createdAt: STAMP };

  type Case = {
    key: string;
    stored: { id: string };
    /** What someone changed since, seen on screen or not. */
    newer: object;
    screen: React.ReactElement;
    remove: (tree: ReactTestRenderer) => Promise<void>;
    /** Changes it in the app itself, while the screen stays open. */
    edit?: (app: Awaited<ReturnType<typeof launch>>['app']) => Promise<boolean>;
  };
  const confirmed = async (tree: ReactTestRenderer, label: string | RegExp) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await press(tree, label);
    const choices = alert.mock.calls[alert.mock.calls.length - 1][2]!;
    await act(async () => choices.find(({ text }) => text === 'Delete')!.onPress!());
    await settle();
  };
  const CASES: Record<string, Case> = {
    'Water, from its editor': {
      key: `vita:v1:water:log:${TODAY}`, stored: drink, newer: { enteredAmount: 20, amountMl: 591 }, screen: <EditWater />,
      remove: (tree) => press(tree, 'Remove entry'),
      edit: (app) => app().water.updateEntry(drink.id, { enteredAmount: 20, amountMl: 591 }),
    },
    'Water, from the list': {
      key: `vita:v1:water:log:${TODAY}`, stored: drink, newer: { enteredAmount: 20, amountMl: 591 }, screen: <Water />,
      remove: async (tree) => {
        await press(tree, /entries|entry|drink/i);
        await press(tree, /^Remove /);
      },
    },
    'Fuel, from its editor': {
      key: `vita:v1:foodlog:${TODAY}`, stored: meal, newer: { meal: 'Dinner' }, screen: <EditFood />,
      remove: (tree) => press(tree, /^Remove Oats from log/),
      edit: (app) => app().nutrition.updateEntry(meal.id, { meal: 'Dinner' }),
    },
    'Fuel, from the list': {
      key: `vita:v1:foodlog:${TODAY}`, stored: meal, newer: { meal: 'Dinner' }, screen: <FoodLog />,
      remove: (tree) => press(tree, /^Remove Oats/),
    },
    'Weight, from its editor': {
      key: 'vita:v1:journey:weight', stored: weighed, newer: { weightKg: 90 }, screen: <JourneyTab />,
      remove: async (tree) => {
        await confirmed(tree, 'Delete this weight entry');
      },
      edit: (app) => app().weight.updateEntry('w', { weight: { value: 90, unit: 'kg' } }),
    },
    'A dose, from its editor': {
      key: `vita:v1:peptides:log:${TODAY}`, stored: dose, newer: { notes: 'after breakfast' }, screen: <EditDose />,
      remove: (tree) => confirmed(tree, 'Delete log'),
    },
  };
  const undo = async (tree: ReactTestRenderer) => {
    const [button] = tree.root.findAll(
      (node) => typeof node.props.onPress === 'function' && node.findAllByType(Text).some((text) => text.props.children === 'Undo'),
    ).slice(-1);
    await act(async () => button.props.onPress());
    await settle();
  };

  for (const [name, { key, stored: entry, newer, screen, remove, edit }] of Object.entries(CASES)) {
    describe(name, () => {
      const open = async () => {
        await put('vita:v1:journey:journeys', [journey]);
        await put('vita:v1:peptides:setups', [routine]);
        await put(key, [entry]);
        mockParams = { id: entry.id };
        const app = await launch(screen);
        // The weight editor is a sheet, opened from the history.
        if (name.startsWith('Weight')) {
          await press(app.tree, 'Journey, Weight');
          await act(async () => app.tree.root.findAll((node) => node.props.accessibilityHint === 'Opens this entry to edit or delete it')[0].props.onPress());
          await settle();
        }
        return app;
      };

      it('does not delete a newer version than the one on screen, so no Undo can bring the older one back', async () => {
        const { tree } = await open();
        const changed = JSON.stringify([{ ...entry, ...newer }]);
        await put(key, changed);
        await remove(tree);
        expect(await raw(key)).toBe(changed);
        expect(words(tree)).toMatch(/changed since/);
        expect(words(tree)).not.toMatch(/Undo/);
      });

      if (edit) {
        it('nor one that was changed in VITA while it was open', async () => {
          const { app, tree } = await open();
          await act(async () => void (await edit(app)));
          const changed = await raw(key);
          expect(changed).not.toBe(JSON.stringify([entry]));
          await remove(tree);
          expect(await raw(key)).toBe(changed);
          expect(words(tree)).toMatch(/changed since/);
        });
      }

      it('Undo brings back exactly what was deleted, with what VITA does not know in it', async () => {
        const { tree } = await open();
        // Nothing the person could see, so it may be deleted.
        const stored = JSON.stringify([{ ...entry, later: 'and changed', added: { since: [1, 2] } }]);
        await put(key, stored);
        await remove(tree);
        expect(await raw(key)).toBeNull();
        await undo(tree);
        expect(await json(key)).toEqual(JSON.parse(stored));
      });

      it('Undo does not replace one that was recorded again since', async () => {
        const { tree } = await open();
        await remove(tree);
        const again = JSON.stringify([{ ...entry, ...newer }]);
        await put(key, again);
        await undo(tree);
        expect(await raw(key)).toBe(again);
        expect(words(tree)).toMatch(/couldn't undo that/);
      });
    });
  }

  it('an older Undo does not bring back an older version once a newer one was deleted', async () => {
    const key = `vita:v1:water:log:${TODAY}`;
    await put(key, [drink]);
    const { app } = await launch();
    const [first] = app().water.entries;
    await act(async () => void (await app().water.removeEntry(drink.id, first)));
    await act(async () => void (await app().water.restoreEntry(first, 0)));
    await act(async () => void (await app().water.updateEntry(drink.id, { enteredAmount: 20, amountMl: 591 })));
    const newer = await json(key);
    await act(async () => void (await app().water.removeEntry(drink.id)));
    await act(async () => void (await app().water.restoreEntry(first, 0)));
    expect(await json(key)).toEqual(newer);
  });

  it('Undo of adding a food does not delete it once it was changed', async () => {
    const key = `vita:v1:foodlog:${TODAY}`;
    const { app } = await launch();
    const added = createEntry({ food, servingIndex: 0, quantity: 1, meal: 'Breakfast' });
    await act(async () => void (await app().nutrition.addEntry(added)));
    await act(async () => void (await app().nutrition.updateEntry(added.id, { meal: 'Dinner' })));
    let undone!: boolean;
    await act(async () => void (undone = await app().nutrition.removeEntry(added.id, added)));
    expect(undone).toBe(false);
    expect(await json(key)).toHaveLength(1);
  });
});
