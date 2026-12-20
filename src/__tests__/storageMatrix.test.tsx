/**
 * Every stored health collection against every way storage can let it down.
 *
 * One table, so a new collection cannot be added without answering the same
 * questions: what happens to the records already there when a read fails, a
 * value is corrupt, a save fails, or two changes overlap.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import { shiftLogDate, todayLogDate, type LogDate } from '../lib/daily';
import { createWeightEntry, type Journey } from '../lib/journey';
import { createEntry, toFavorite, type VitaFood } from '../lib/nutrition';
import { createPeptideSetup } from '../lib/peptides';
import { createWaterEntry } from '../lib/water';
import { breakStorage, copiedPhotos, launch, put, quit, raw, repairStorage, settle, stored, type App } from './safetyHarness';

const TODAY = todayLogDate();
const YESTERDAY = shiftLogDate(TODAY, -1);
const STAMP = new Date(Date.now() - 60_000).toISOString();

const food = (id: string): VitaFood => ({
  vitaId: `vita-custom:${id}`,
  source: 'vita-custom',
  sourceId: id,
  name: id,
  servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
  defaultServingIndex: 0,
  isCustom: true,
  fetchedAt: STAMP,
});
const meal = () => createEntry({ food: food('oats'), servingIndex: 0, quantity: 1, meal: 'Breakfast' });
const drink = () => createWaterEntry({ amount: 8, unit: 'floz' });
const weighIn = () => createWeightEntry({ weight: 180, unit: 'lb', loggedAt: new Date(2026, 0, 2, 8) });
const active: Journey = {
  id: 'j1',
  name: 'Chapter',
  startDate: shiftLogDate(TODAY, -10),
  plannedEndDate: shiftLogDate(TODAY, 20),
  status: 'active',
  createdAt: STAMP,
};
const photo = (id: string) => ({ id, journeyId: 'j1', file: `j1/${id}.jpg`, takenAt: STAMP, createdAt: STAMP });
const setup = createPeptideSetup('catalog:semaglutide', {}, new Date(), 'active');
const dose = { authoredAmount: 1, authoredUnit: 'mg' as const, loggedAt: STAMP };
const log = (id: string) => ({
  id,
  setupId: setup.id,
  definitionId: setup.definitionId,
  logDate: TODAY,
  loggedAt: STAMP,
  amount: { authoredAmount: 1, authoredUnit: 'mg', amountMcg: 1000 },
  createdAt: STAMP,
  updatedAt: STAMP,
});
const status = (id: string) => ({ id, setupId: `other-${id}`, logDate: TODAY, state: 'skipped', createdAt: STAMP, updatedAt: STAMP });

const JOURNEYS = 'vita:v1:journey:journeys';
const WEIGHT = 'vita:v1:journey:weight';
const SETUPS = 'vita:v1:peptides:setups';

type Collection = {
  key: string;
  /** Two valid stored records. */
  existing: () => unknown[];
  /** Other stored records the change needs. */
  alongside?: Record<string, unknown>;
  /** Adds one more; resolves something falsy when it was refused. */
  add: (app: App) => Promise<unknown>;
  /** How many the app is showing. */
  shown: (app: App) => number;
  loadFailed: (app: App) => boolean;
  reload: (app: App) => Promise<void>;
  /** A record VITA cannot use that is about something else. Defaults to one it knows nothing about. */
  unusable?: object;
};

const COLLECTIONS: Record<string, Collection> = {
  weight: {
    key: WEIGHT,
    existing: () => [weighIn(), weighIn()],
    add: (app) => app.weight.addEntry(181, 'lb', new Date(2026, 0, 3, 8)),
    shown: (app) => app.weight.entries.length,
    loadFailed: (app) => app.weight.loadFailed,
    reload: (app) => app.weight.reload(),
  },
  photos: {
    key: 'vita:v1:journey:photos',
    existing: () => [photo('a'), photo('b')],
    alongside: { [JOURNEYS]: [active] },
    add: (app) => app.photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///tmp/p.jpg', takenAt: new Date(STAMP) }),
    shown: (app) => app.photos.photosFor('j1').length,
    loadFailed: (app) => app.photos.loadFailed,
    reload: (app) => app.photos.reload(),
  },
  'food log': {
    key: `vita:v1:foodlog:${TODAY}`,
    existing: () => [meal(), meal()],
    add: (app) => app.nutrition.addEntry(meal()),
    shown: (app) => app.nutrition.entries.length,
    loadFailed: (app) => app.nutrition.failed.log,
    reload: (app) => app.nutrition.reload(),
  },
  'my foods': {
    key: 'vita:v1:myfoods',
    existing: () => [food('a'), food('b')],
    add: (app) => app.nutrition.saveCustomFood(food(`new-${Math.random()}`)),
    shown: (app) => app.nutrition.customFoods.length,
    loadFailed: (app) => app.nutrition.failed.foods,
    reload: (app) => app.nutrition.reload(),
  },
  favorites: {
    key: 'vita:v1:favorites',
    existing: () => [toFavorite(food('a')), toFavorite(food('b'))],
    add: (app) => app.nutrition.toggleFavorite(food(`new-${Math.random()}`)),
    shown: (app) => app.nutrition.favorites.length,
    loadFailed: (app) => app.nutrition.failed.favorites,
    reload: (app) => app.nutrition.reload(),
  },
  water: {
    key: `vita:v1:water:log:${TODAY}`,
    existing: () => [drink(), drink()],
    add: (app) => app.water.addEntry(drink()),
    shown: (app) => app.water.entries.length,
    loadFailed: (app) => app.water.loadFailed,
    reload: (app) => app.water.reload(),
  },
  routines: {
    key: SETUPS,
    existing: () => [setup, createPeptideSetup('catalog:tirzepatide', {})],
    add: (app) => app.peptides.addSetup('catalog:liraglutide'),
    shown: (app) => app.peptides.setups.length,
    loadFailed: (app) => app.peptides.loadFailed,
    reload: (app) => app.peptides.reload(),
  },
  'custom peptides': {
    key: 'vita:v1:peptides:customdefs',
    existing: () => ['a', 'b'].map((id) => ({ id, name: id, classification: 'custom', origin: 'user' })),
    add: (app) => app.peptides.createCustomDefinition(`Another ${Math.random()}`),
    shown: (app) => app.peptides.customDefinitions.length,
    loadFailed: (app) => app.peptides.loadFailed,
    reload: (app) => app.peptides.reload(),
  },
  'peptide log': {
    key: `vita:v1:peptides:log:${TODAY}`,
    existing: () => [log('a'), log('b')],
    alongside: { [SETUPS]: [setup] },
    add: (app) => app.peptides.addLog(setup.id, dose),
    shown: (app) => app.peptides.logs.length,
    loadFailed: (app) => app.peptides.error !== null,
    reload: (app) => app.peptides.reload(),
  },
  'routine days': {
    key: `vita:v1:peptides:routine:log:${TODAY}`,
    existing: () => [status('a'), status('b')],
    // Were it not known to be another routine's, the whole day would be unknown and take no answers.
    unusable: { id: 'from-elsewhere', setupId: 'other-c', state: 'partly' },
    alongside: { [SETUPS]: [setup] },
    add: (app) => app.peptides.markSkipped(setup.id, TODAY),
    shown: (app) => app.peptides.routineStatuses.length,
    loadFailed: (app) => app.peptides.error !== null,
    reload: (app) => app.peptides.reload(),
  },
};

beforeEach(async () => {
  await AsyncStorage.clear();
  copiedPhotos.clear();
});
afterEach(async () => {
  repairStorage();
  jest.useRealTimers();
  await quit();
});

async function run<T>(task: () => Promise<T>): Promise<T> {
  let result!: T;
  await act(async () => {
    result = await task();
  });
  return result;
}

describe.each(Object.entries(COLLECTIONS))('%s', (_name, collection) => {
  const { key, existing, alongside = {}, add, shown, loadFailed, reload } = collection;
  const { unusable = { id: 'from-elsewhere', note: 'not a shape VITA knows' } } = collection;
  const only = (candidate: string) => candidate === key;
  const seed = async (value: unknown) => {
    for (const [other, records] of Object.entries(alongside)) await put(other, records);
    if (value !== undefined) await put(key, value);
    return raw(key);
  };

  it('starts from nothing, and what is added survives a restart', async () => {
    await seed(undefined);
    const first = await launch();
    expect(loadFailed(first.app())).toBe(false);
    expect(await run(() => add(first.app()))).toBeTruthy();
    await quit();

    const second = await launch();
    expect(shown(second.app())).toBe(1);
  });

  it('treats a stored empty list as empty', async () => {
    await seed([]);
    const { app } = await launch();
    expect(loadFailed(app())).toBe(false);
    expect(await run(() => add(app()))).toBeTruthy();
    expect(await stored(key)).toHaveLength(1);
  });

  it('adds to what is there', async () => {
    await seed(existing());
    const { app } = await launch();
    expect(await run(() => add(app()))).toBeTruthy();
    expect(await stored(key)).toHaveLength(3);
    expect(shown(app())).toBe(3);
  });

  it('refuses to write over records it could not read, and recovers on retry', async () => {
    const before = await seed(existing());
    const repair = breakStorage('getItem', only);
    const { app } = await launch();

    expect(loadFailed(app())).toBe(true);
    expect(await run(() => add(app()))).toBeFalsy();
    repair();
    expect(await raw(key)).toBe(before);
    expect(copiedPhotos.size).toBe(0);

    await run(() => reload(app()));
    expect(loadFailed(app())).toBe(false);
    expect(shown(app())).toBe(2);
    expect(await run(() => add(app()))).toBeTruthy();
    expect(await stored(key)).toHaveLength(3);
  });

  it.each([
    ['unparseable data', (value: unknown[]) => JSON.stringify(value).slice(0, -2)],
    ['an object', (value: unknown[]) => JSON.stringify({ records: value })],
    ['a stored null', () => 'null'],
    ['a string', () => '"records"'],
    ['a number', () => '7'],
  ])('leaves %s exactly as it is', async (_kind, damage) => {
    const before = await seed(damage(existing()));
    const { app } = await launch();
    expect(loadFailed(app())).toBe(true);
    expect(await run(() => add(app()))).toBeFalsy();
    expect(await raw(key)).toBe(before);
  });

  it('keeps a record it cannot use when the others change', async () => {
    await seed([...existing(), unusable]);
    const { app } = await launch();
    expect(shown(app())).toBe(2);
    expect(await run(() => add(app()))).toBeTruthy();
    const after = await stored(key);
    expect(after).toHaveLength(4);
    expect(after).toContainEqual(unusable);
    expect(shown(app())).toBe(3);
  });

  it('shows and stores nothing new when the save fails, then saves on retry', async () => {
    const before = await seed(existing());
    const { app } = await launch();
    const repair = breakStorage('setItem', only);
    expect(await run(() => add(app()))).toBeFalsy();
    repair();
    expect(await raw(key)).toBe(before);
    expect(shown(app())).toBe(2);
    expect(copiedPhotos.size).toBe(0);

    expect(await run(() => add(app()))).toBeTruthy();
    expect(await stored(key)).toHaveLength(3);
  });

  it('keeps both of two overlapping changes, and neither loses to a failed one', async () => {
    await seed(existing());
    const { app } = await launch();
    const repair = breakStorage('setItem', only, 1);
    const results = await run(() => Promise.all([add(app()), add(app()), add(app())]));
    repair();
    expect(results.map(Boolean)).toEqual([false, true, true]);
    // A routine has one answer a day, so its second replaces its first.
    const expected = key.includes('routine:log') ? 3 : 4;
    expect(await stored(key)).toHaveLength(expected);
    expect(shown(app())).toBe(expected);
  });
});

describe('Journeys', () => {
  const start = (app: App) =>
    app.journeys.startJourney({ name: 'New', plannedEndDate: shiftLogDate(TODAY, 30), startingWeight: 180, unit: 'lb' });
  const done: Journey = { ...active, id: 'j0', status: 'completed', completedAt: STAMP };

  it.each([
    ['could not be read', async () => void breakStorage('getItem', (key) => key === JOURNEYS)],
    ['is corrupt', async () => void (await put(JOURNEYS, '[{"id":"j1"'))],
  ])('starts nothing, and writes no weigh-in, when the list %s', async (_why, damage) => {
    await put(JOURNEYS, [active]);
    await put(WEIGHT, [weighIn()]);
    await damage();
    const { app } = await launch();

    expect(app().journeys.loadFailed).toBe(true);
    expect(await run(() => start(app()))).toBeNull();
    expect(await stored(WEIGHT)).toHaveLength(1);
  });

  it('starts one Journey from two quick taps, with one starting weigh-in', async () => {
    const { app } = await launch();
    const results = await run(() => Promise.all([start(app()), start(app())]));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await stored(JOURNEYS)).toHaveLength(1);
    expect(await stored(WEIGHT)).toHaveLength(1);
  });

  it('takes the starting weigh-in back when the Journey cannot be saved', async () => {
    await put(JOURNEYS, [done]);
    const { app } = await launch();
    const repair = breakStorage('setItem', (key) => key === JOURNEYS);
    expect(await run(() => start(app()))).toBeNull();
    repair();
    expect(await raw(WEIGHT)).toBeNull();
    expect(await stored(JOURNEYS)).toEqual([done]);
  });

  it('keeps completed Journeys, extension history, other weigh-ins and legacy ones', async () => {
    const extended: Journey = {
      ...done,
      extensions: [{ id: 'x', extendedAt: STAMP, previousPlannedEndDate: TODAY, newPlannedEndDate: shiftLogDate(TODAY, 20) }],
    };
    const legacy = weighIn();
    const owned = { ...weighIn(), journeyId: 'j0' };
    await put(JOURNEYS, [extended]);
    await put(WEIGHT, [legacy, owned]);
    const { app } = await launch();
    expect(await run(() => start(app()))).not.toBeNull();
    expect(await stored(JOURNEYS)).toContainEqual(extended);
    expect(await stored(WEIGHT)).toEqual(expect.arrayContaining([legacy, owned]));
    expect(await stored(WEIGHT)).toHaveLength(3);
  });

  it('keeps a second active Journey it does not show, and starts none while it is unresolved', async () => {
    const older: Journey = { ...active, id: 'older', createdAt: '2026-01-01T00:00:00.000Z' };
    await put(JOURNEYS, [active, older]);
    const { app } = await launch();
    expect(app().journeys.active?.id).toBe('j1');
    expect(await run(() => app().journeys.finishJourney('j1'))).toBe(true);
    expect(app().journeys.active).toBeNull();
    expect(await run(() => start(app()))).toBeNull();
    expect((await stored(JOURNEYS)).map((journey) => journey.id)).toEqual(['j1', 'older']);
  });
});

describe('days', () => {
  it('stores an entry on its own day, even after the app has moved to the next', async () => {
    const late = { ...meal(), logDate: YESTERDAY as LogDate };
    const sip = { ...drink(), logDate: YESTERDAY as LogDate };
    await put(`vita:v1:foodlog:${YESTERDAY}`, [{ ...meal(), logDate: YESTERDAY }]);
    const { app } = await launch();

    expect(await run(() => app().nutrition.addEntry(late))).toBe(true);
    expect(await run(() => app().water.addEntry(sip))).toBe(true);

    expect(await stored(`vita:v1:foodlog:${YESTERDAY}`)).toHaveLength(2);
    expect(await stored(`vita:v1:water:log:${YESTERDAY}`)).toHaveLength(1);
    expect(await raw(`vita:v1:foodlog:${TODAY}`)).toBeNull();
    expect(app().nutrition.entries).toHaveLength(0);
    expect(app().water.entries).toHaveLength(0);
  });

  it('never mixes two days when the date changes while one is still loading', async () => {
    const old = { ...meal(), logDate: YESTERDAY };
    const current = meal();
    await put(`vita:v1:foodlog:${YESTERDAY}`, [old]);
    await put(`vita:v1:foodlog:${TODAY}`, [current]);
    const { app } = await launch();
    const added = meal();
    await run(async () => {
      app().nutrition.selectDate(YESTERDAY);
      app().nutrition.selectDate(TODAY);
      await app().nutrition.addEntry(added);
    });
    await settle();
    expect(app().nutrition.logDate).toBe(TODAY);
    expect(app().nutrition.entries.map((entry) => entry.id)).toEqual([current.id, added.id]);
    expect(await stored(`vita:v1:foodlog:${YESTERDAY}`)).toEqual([old]);
  });

  it('still opens water and peptides when one earlier day is damaged, and says so', async () => {
    await put(`vita:v1:water:log:${YESTERDAY}`, '[{');
    await put(`vita:v1:peptides:log:${YESTERDAY}`, '[{');
    await put(SETUPS, [setup]);
    const { app } = await launch();
    expect(app().water.loadFailed).toBe(false);
    expect(app().water.error).toBe("Some earlier days couldn't be loaded.");
    expect(app().peptides.setups).toHaveLength(1);
    expect(app().peptides.error).toBe("Some of your peptide history couldn't be loaded.");
    expect(await run(() => app().water.addEntry(drink()))).toBe(true);
    expect(await raw(`vita:v1:water:log:${YESTERDAY}`)).toBe('[{');
  });
});

describe('peptide changes that touch two records', () => {
  const LOG = `vita:v1:peptides:log:${TODAY}`;
  const DAYS = `vita:v1:peptides:routine:log:${TODAY}`;

  it('records neither the administration nor the answer when only one can be saved', async () => {
    await put(SETUPS, [setup]);
    const { app } = await launch();
    const repair = breakStorage('setItem', (key) => key === DAYS);
    expect(await run(() => app().peptides.markTaken(setup.id, dose))).toBeNull();
    repair();
    expect(await raw(LOG)).toBeNull();
    expect(await raw(DAYS)).toBeNull();
    expect(app().peptides.logs).toHaveLength(0);
    expect(app().peptides.error).not.toBeNull();
  });

  it('keeps an administration when moving it to another day fails', async () => {
    await put(SETUPS, [setup]);
    await put(LOG, [log('a')]);
    const { app } = await launch();
    const moved = { ...dose, loggedAt: new Date(Date.now() - 86_400_000).toISOString() };
    const repair = breakStorage('setItem', (key) => key === `vita:v1:peptides:log:${YESTERDAY}`);
    expect(await run(() => app().peptides.updateLog('a', moved))).toBe(false);
    repair();
    expect(await stored(LOG)).toHaveLength(1);

    expect(await run(() => app().peptides.updateLog('a', moved))).toBe(true);
    expect(await raw(LOG)).toBeNull();
    expect(await stored(`vita:v1:peptides:log:${YESTERDAY}`)).toHaveLength(1);
  });

  it('puts the answer back when its administration cannot be removed', async () => {
    await put(SETUPS, [setup]);
    const { app } = await launch();
    await run(() => app().peptides.markTaken(setup.id, dose));
    const repair = breakStorage('removeItem', (key) => key === LOG);
    expect(await run(() => app().peptides.clearRoutineDay(setup.id, TODAY))).toBeNull();
    repair();
    expect(await stored(LOG)).toHaveLength(1);
    expect(await stored(DAYS)).toHaveLength(1);
  });
});
