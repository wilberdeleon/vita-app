/**
 * What must stay true of stored records when operations overlap, a second
 * step fails, two records contradict each other, or the app's own idea of a
 * record is out of date. Each group reproduces a loss that really happened in
 * independent review of Phase 1.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { createWeightEntry, type Journey } from '../lib/journey';
import { createEntry, type VitaFood } from '../lib/nutrition';
import { createPeptideSetup } from '../lib/peptides';
import { createWaterEntry } from '../lib/water';
import {
  breakStorage,
  copiedPhotos,
  holdStorage,
  launch,
  photoFiles,
  put,
  quit,
  raw,
  repairStorage,
  settle,
  stored,
  type App,
} from './safetyHarness';

const TODAY = todayLogDate();
const YESTERDAY = shiftLogDate(TODAY, -1);
const BEFORE = shiftLogDate(TODAY, -2);
const at = (day: string) => new Date(`${day}T00:00:01`).toISOString();
const STAMP = at(TODAY);

const JOURNEYS = 'vita:v1:journey:journeys';
const WEIGHT = 'vita:v1:journey:weight';
const PHOTOS = 'vita:v1:journey:photos';
const SETUPS = 'vita:v1:peptides:setups';
const DEFINITIONS = 'vita:v1:peptides:customdefs';
const foodKey = (day: string) => `vita:v1:foodlog:${day}`;
const waterKey = (day: string) => `vita:v1:water:log:${day}`;
const logKey = (day: string) => `vita:v1:peptides:log:${day}`;
const dayKey = (day: string) => `vita:v1:peptides:routine:log:${day}`;

const food = (id: string, name = id): VitaFood => ({
  vitaId: `vita-custom:${id}`,
  source: 'vita-custom',
  sourceId: id,
  name,
  servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
  defaultServingIndex: 0,
  isCustom: true,
  fetchedAt: STAMP,
});
const meal = (day = TODAY) => ({
  ...createEntry({ food: food('oats'), servingIndex: 0, quantity: 1, meal: 'Breakfast' }),
  logDate: day,
});
const drink = (day = TODAY) => ({ ...createWaterEntry({ amount: 8, unit: 'floz' }), logDate: day });
const weighIn = (weight = 180) => createWeightEntry({ weight, unit: 'lb', loggedAt: new Date(2026, 0, 2, 8) });
const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');
const other = createPeptideSetup('catalog:tirzepatide', { schedule: { kind: 'daily' } }, new Date(), 'active');
const dose = (day = TODAY) => ({ authoredAmount: 2, authoredUnit: 'mg' as const, loggedAt: at(day) });
const administration = (id: string, day = TODAY, setupId = setup.id, amount = 2) => ({
  id,
  setupId,
  definitionId: 'catalog:semaglutide',
  logDate: day,
  loggedAt: at(day),
  amount: { authoredAmount: amount, authoredUnit: 'mg', amountMcg: amount * 1000 },
  createdAt: STAMP,
  updatedAt: STAMP,
});
const taken = (linkedLogId: string, day = TODAY, setupId = setup.id) => ({
  id: `rds-${setupId}-${day}`,
  setupId,
  logDate: day,
  state: 'taken',
  linkedLogId,
  createdAt: STAMP,
  updatedAt: STAMP,
});
const active: Journey = {
  id: 'j1',
  name: 'Chapter',
  startDate: shiftLogDate(TODAY, -10),
  plannedEndDate: shiftLogDate(TODAY, 20),
  status: 'active',
  createdAt: at(shiftLogDate(TODAY, -10)),
};
const older: Journey = { ...active, id: 'older', name: 'Older', createdAt: at(shiftLogDate(TODAY, -40)) };
const photo = (id: string, file = id) => ({ id, journeyId: 'j1', file: `j1/${file}.jpg`, takenAt: STAMP, createdAt: STAMP });

const ids = async (key: string) => (await stored(key)).map((record) => record.id);

async function run<T>(task: () => Promise<T>): Promise<T> {
  let result!: T;
  await act(async () => {
    result = await task();
  });
  return result;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  copiedPhotos.clear();
});
afterEach(async () => {
  repairStorage();
  jest.useRealTimers();
  await quit();
});

describe('two copies of the app state over one storage', () => {
  const SHARED: Record<string, { key: string; add: (app: App) => Promise<unknown>; shown: (app: App) => number }> = {
    weight: { key: WEIGHT, add: (app) => app.weight.addEntry(181, 'lb'), shown: (app) => app.weight.entries.length },
    food: { key: foodKey(TODAY), add: (app) => app.nutrition.addEntry(meal()), shown: (app) => app.nutrition.entries.length },
    water: { key: waterKey(TODAY), add: (app) => app.water.addEntry(drink()), shown: (app) => app.water.entries.length },
    foods: {
      key: 'vita:v1:myfoods',
      add: (app) => app.nutrition.saveCustomFood(food(`f${Math.random()}`)),
      shown: (app) => app.nutrition.customFoods.length,
    },
    routines: { key: SETUPS, add: (app) => app.peptides.addSetup('catalog:liraglutide'), shown: (app) => app.peptides.setups.length },
    administrations: {
      key: logKey(TODAY),
      add: (app) => app.peptides.addLog(setup.id, dose()),
      shown: (app) => app.peptides.logs.length,
    },
  };

  it.each(Object.entries(SHARED))('%s: keeps an acknowledged change made while an unmounted copy was still writing', async (name, { key, add, shown }) => {
    const before = name === 'administrations' ? 0 : 0;
    if (name === 'administrations') await put(SETUPS, [setup]);
    const first = await launch();
    const release = holdStorage('setItem', (candidate) => candidate === key);
    const slow = add(first.app());
    await settle();
    await quit();

    const second = await launch();
    const quick = add(second.app());
    await settle();
    release();
    const results = await run(() => Promise.all([slow, quick]));
    await settle();

    expect(results.map(Boolean)).toEqual([true, true]);
    expect(await stored(key)).toHaveLength(before + 2);
    expect(shown(second.app())).toBe(2);
  });

  it.each(Object.entries(SHARED))('%s: never writes an out-of-date copy over a newer one', async (name, { key, add, shown }) => {
    if (name === 'administrations') await put(SETUPS, [setup]);
    const first = await launch();
    const second = await launch();
    expect(await run(() => add(first.app()))).toBeTruthy();
    expect(await run(() => add(second.app()))).toBeTruthy();
    expect(await stored(key)).toHaveLength(2);
    expect(shown(second.app())).toBe(2);
  });

  it('does not bring back a record another copy deleted', async () => {
    const [gone, kept] = [weighIn(180), weighIn(181)];
    await put(WEIGHT, [gone, kept]);
    const first = await launch();
    const second = await launch();
    expect(await run(() => first.app().weight.removeEntry(gone.id))).toBe(true);
    expect(await run(() => second.app().weight.addEntry(182, 'lb'))).toBe(true);
    expect(await ids(WEIGHT)).not.toContain(gone.id);
    expect(await stored(WEIGHT)).toHaveLength(2);
    expect(await run(() => second.app().weight.updateEntry(gone.id, { weight: { value: 190, unit: 'lb' } }))).toBe(false);
  });

  it('goes on saving after another copy’s write failed', async () => {
    const first = await launch();
    const second = await launch();
    breakStorage('setItem', (key) => key === WEIGHT, 1);
    const results = await run(() =>
      Promise.all([first.app().weight.addEntry(180, 'lb'), second.app().weight.addEntry(181, 'lb')]),
    );
    expect(results).toEqual([false, true]);
    expect(await stored(WEIGHT)).toHaveLength(1);
  });
});

describe('moving an administration to another day', () => {
  beforeEach(async () => {
    await put(SETUPS, [setup]);
    await put(logKey(TODAY), [administration('a')]);
  });
  const everywhere = async () => [...(await ids(logKey(TODAY))), ...(await ids(logKey(YESTERDAY))), ...(await ids(logKey(BEFORE)))];

  it('keeps exactly one when the same move is asked for twice at once', async () => {
    const { app } = await launch();
    await run(() => Promise.all([app().peptides.updateLog('a', dose(YESTERDAY)), app().peptides.updateLog('a', dose(YESTERDAY))]));
    expect(await ids(logKey(YESTERDAY))).toEqual(['a']);
    expect(await everywhere()).toEqual(['a']);
    expect(app().peptides.logs.map((entry) => entry.logDate)).toEqual([YESTERDAY]);
  });

  it('keeps exactly one when two different moves overlap', async () => {
    const { app } = await launch();
    await run(() => Promise.all([app().peptides.updateLog('a', dose(YESTERDAY)), app().peptides.updateLog('a', dose(BEFORE))]));
    expect(await everywhere()).toEqual(['a']);
  });

  it('keeps exactly one when two copies of the app move it', async () => {
    const first = await launch();
    const second = await launch();
    await run(() =>
      Promise.all([first.app().peptides.updateLog('a', dose(YESTERDAY)), second.app().peptides.updateLog('a', dose(YESTERDAY))]),
    );
    expect(await everywhere()).toEqual(['a']);
  });

  it('puts it back when the old day cannot be cleared', async () => {
    const { app } = await launch();
    breakStorage('removeItem', (key) => key === logKey(TODAY), 1);
    expect(await run(() => app().peptides.updateLog('a', dose(YESTERDAY)))).toBe(false);
    expect(await ids(logKey(TODAY))).toEqual(['a']);
    expect(await raw(logKey(YESTERDAY))).toBeNull();
    expect(app().peptides.error).toContain('Nothing was changed');
  });

  it('says so when it could not be put back, and a retry leaves exactly one', async () => {
    const { app } = await launch();
    const repair = breakStorage('removeItem', () => true);
    expect(await run(() => app().peptides.updateLog('a', dose(YESTERDAY)))).toBe(false);
    expect(app().peptides.error).not.toContain('Nothing was changed');
    expect(await everywhere()).toEqual(['a', 'a']);
    // Which copy a delete would mean is not clear, so neither goes.
    expect(await run(() => app().peptides.deleteLog('a'))).toBe(false);
    expect(await everywhere()).toEqual(['a', 'a']);
    repair();
    expect(await run(() => app().peptides.updateLog('a', dose(YESTERDAY)))).toBe(true);
    expect(await everywhere()).toEqual(['a']);
    expect(await ids(logKey(YESTERDAY))).toEqual(['a']);
  });

  it('will not move the dose that answers a planned day, so no answer can point at another date', async () => {
    await put(dayKey(TODAY), [taken('a')]);
    const { app } = await launch();
    expect(await run(() => app().peptides.updateLog('a', dose(YESTERDAY)))).toBe(false);
    expect(app().peptides.error).toMatch(/planned day/);
    expect(await ids(logKey(TODAY))).toEqual(['a']);
    expect(await raw(logKey(YESTERDAY))).toBeNull();
    // Correcting it on the same day is still fine.
    expect(await run(() => app().peptides.updateLog('a', { ...dose(), authoredAmount: 3 }))).toBe(true);
  });

  it('will not move it while the day’s answers cannot be read', async () => {
    await put(dayKey(TODAY), '[{');
    const { app } = await launch();
    expect(await run(() => app().peptides.updateLog('a', dose(YESTERDAY)))).toBe(false);
    expect(await everywhere()).toEqual(['a']);
  });
});

describe('a routine’s answer and its administration', () => {
  beforeEach(() => put(SETUPS, [setup, other]));

  it('never deletes an administration belonging to another routine', async () => {
    await put(logKey(TODAY), [administration('foreign', TODAY, other.id)]);
    await put(dayKey(TODAY), [taken('foreign')]);
    const { app } = await launch();
    const cleared = await run(() => app().peptides.clearRoutineDay(setup.id, TODAY));
    expect(cleared?.log).toBeUndefined();
    expect(await ids(logKey(TODAY))).toEqual(['foreign']);
  });

  it('never deletes an administration recorded on another date', async () => {
    await put(logKey(YESTERDAY), [administration('a', YESTERDAY)]);
    await put(dayKey(TODAY), [taken('a')]);
    const { app } = await launch();
    const cleared = await run(() => app().peptides.clearRoutineDay(setup.id, TODAY));
    expect(cleared?.log).toBeUndefined();
    expect(await ids(logKey(YESTERDAY))).toEqual(['a']);
  });

  it('records one administration when Taken is confirmed twice at once', async () => {
    const { app } = await launch();
    await run(() => Promise.all([app().peptides.markTaken(setup.id, dose()), app().peptides.markTaken(setup.id, dose())]));
    const logs = await stored(logKey(TODAY));
    expect(logs).toHaveLength(1);
    expect(await stored(dayKey(TODAY))).toEqual([expect.objectContaining({ setupId: setup.id, state: 'taken', linkedLogId: logs[0].id })]);
  });

  it('records one administration when two copies of the app confirm it', async () => {
    const first = await launch();
    const second = await launch();
    await run(() => Promise.all([first.app().peptides.markTaken(setup.id, dose()), second.app().peptides.markTaken(setup.id, dose())]));
    expect(await stored(logKey(TODAY))).toHaveLength(1);
  });

  it('does not drop a different amount silently when the day is already answered', async () => {
    const { app } = await launch();
    expect(await run(() => app().peptides.markTaken(setup.id, dose()))).not.toBeNull();
    expect(await run(() => app().peptides.markTaken(setup.id, { ...dose(), authoredAmount: 5 }))).toBeNull();
    expect(app().peptides.error).toMatch(/already/);
    expect(await run(() => app().peptides.markSkipped(setup.id, TODAY))).toBe(false);
    expect(await stored(logKey(TODAY))).toHaveLength(1);
  });

  it('still records as many separate administrations as the person logs by hand', async () => {
    const { app } = await launch();
    await run(() => Promise.all([app().peptides.addLog(setup.id, dose()), app().peptides.addLog(setup.id, dose())]));
    await run(() => app().peptides.markTaken(setup.id, dose()));
    expect(await stored(logKey(TODAY))).toHaveLength(3);
    await run(() => app().peptides.clearRoutineDay(setup.id, TODAY));
    expect(await stored(logKey(TODAY))).toHaveLength(2);
  });

  it('does not record or clear anything on a day whose answers cannot be read', async () => {
    await put(dayKey(TODAY), '[{');
    const { app } = await launch();
    expect(await run(() => app().peptides.markTaken(setup.id, dose()))).toBeNull();
    expect(await run(() => app().peptides.markSkipped(setup.id, TODAY))).toBe(false);
    expect(await raw(logKey(TODAY))).toBeNull();
    expect(await raw(dayKey(TODAY))).toBe('[{');
  });

  it('does not let an old Undo replace a newer answer', async () => {
    const { app } = await launch();
    await run(() => app().peptides.markTaken(setup.id, dose()));
    const cleared = (await run(() => app().peptides.clearRoutineDay(setup.id, TODAY)))!;
    await run(() => app().peptides.markSkipped(setup.id, TODAY));
    expect(await run(() => app().peptides.restoreRoutineDay(cleared.status, cleared.log))).toBe(false);
    expect(await raw(logKey(TODAY))).toBeNull();
    expect(await stored(dayKey(TODAY))).toEqual([expect.objectContaining({ state: 'skipped' })]);
  });

  it('will not restore an administration that does not belong to the answer', async () => {
    const { app } = await launch();
    const status = taken('mine') as never;
    expect(await run(() => app().peptides.restoreRoutineDay(status, administration('not-mine') as never))).toBe(false);
    expect(await raw(logKey(TODAY))).toBeNull();
  });
});

describe('when undoing a half-finished change fails too', () => {
  const NOTHING = 'Nothing was changed';

  it('Start Journey says so, and starting again leaves one weigh-in', async () => {
    await put(WEIGHT, [weighIn()]);
    const { app } = await launch();
    const start = () =>
      app().journeys.startJourney({ name: 'New', plannedEndDate: shiftLogDate(TODAY, 30), startingWeight: 180, unit: 'lb' });
    let writes = 0;
    const repair = breakStorage('setItem', (key) => key === JOURNEYS || (key === WEIGHT && ++writes > 1));
    expect(await run(start)).toBeNull();
    expect(app().journeys.error).not.toContain(NOTHING);
    expect(app().journeys.error).toMatch(/some of it/i);
    expect(await stored(WEIGHT)).toHaveLength(2);
    repair();
    const journey = await run(start);
    const weights = (await stored(WEIGHT)) as { journeyId?: string }[];
    expect(weights).toHaveLength(2);
    expect(weights.filter((entry) => entry.journeyId)).toEqual([expect.objectContaining({ journeyId: journey!.id })]);
    expect(await ids(JOURNEYS)).toEqual([journey!.id]);
  });

  it('Taken says so, and confirming again leaves one administration', async () => {
    await put(SETUPS, [setup]);
    const { app } = await launch();
    const repairAnswer = breakStorage('setItem', (key) => key === dayKey(TODAY));
    const repairLog = breakStorage('removeItem', (key) => key === logKey(TODAY));
    expect(await run(() => app().peptides.markTaken(setup.id, dose()))).toBeNull();
    expect(app().peptides.error).not.toContain(NOTHING);
    expect(await stored(logKey(TODAY))).toHaveLength(1);
    repairLog();
    repairAnswer();
    expect(await run(() => app().peptides.markTaken(setup.id, { ...dose(), authoredAmount: 3 }))).not.toBeNull();
    expect(await stored(logKey(TODAY))).toEqual([expect.objectContaining({ amount: expect.objectContaining({ authoredAmount: 3 }) })]);
    expect(await stored(dayKey(TODAY))).toHaveLength(1);
  });

  it('clearing a day says so, and clearing again finishes it', async () => {
    await put(SETUPS, [setup]);
    await put(logKey(TODAY), [administration('a')]);
    await put(dayKey(TODAY), [taken('a')]);
    const { app } = await launch();
    const repairLog = breakStorage('removeItem', (key) => key === logKey(TODAY));
    const repairAnswer = breakStorage('setItem', (key) => key === dayKey(TODAY));
    expect(await run(() => app().peptides.clearRoutineDay(setup.id, TODAY))).toBeNull();
    expect(app().peptides.error).not.toContain(NOTHING);
    expect(await ids(logKey(TODAY))).toEqual(['a']);
    repairAnswer();
    repairLog();
    expect((await run(() => app().peptides.clearRoutineDay(setup.id, TODAY)))?.log?.id).toBe('a');
    expect(await raw(logKey(TODAY))).toBeNull();
  });

  it('Undo says so, and trying it again leaves one administration', async () => {
    await put(SETUPS, [setup]);
    const { app } = await launch();
    await run(() => app().peptides.markTaken(setup.id, dose()));
    const cleared = (await run(() => app().peptides.clearRoutineDay(setup.id, TODAY)))!;
    const repairAnswer = breakStorage('setItem', (key) => key === dayKey(TODAY));
    const repairLog = breakStorage('removeItem', (key) => key === logKey(TODAY));
    expect(await run(() => app().peptides.restoreRoutineDay(cleared.status, cleared.log))).toBe(false);
    expect(app().peptides.error).not.toContain(NOTHING);
    repairLog();
    repairAnswer();
    expect(await run(() => app().peptides.restoreRoutineDay(cleared.status, cleared.log))).toBe(true);
    expect(await stored(logKey(TODAY))).toHaveLength(1);
    expect(await stored(dayKey(TODAY))).toHaveLength(1);
  });

  it('retrying a custom peptide reuses the one already saved', async () => {
    const { app } = await launch();
    const attempt = async () => {
      const definition = await app().peptides.createCustomDefinition('My blend');
      return definition ? app().peptides.addToRoutine(definition.id) : null;
    };
    const repair = breakStorage('setItem', (key) => key === SETUPS);
    expect(await run(attempt)).toBeNull();
    repair();
    const routine = await run(attempt);
    expect(await ids(DEFINITIONS)).toEqual([routine!.definitionId]);
    expect(await stored(SETUPS)).toHaveLength(1);
  });
});

describe('two different records under one id', () => {
  const CASES: Record<string, { key: string; records: unknown[]; also?: Record<string, unknown>; change: ((app: App) => Promise<unknown>)[]; add: (app: App) => Promise<unknown> }> = (() => {
    const twice = <T,>(record: T, changes: Partial<T>) => [record, { ...record, ...changes }];
    const w = weighIn(180);
    const m = meal();
    const d = drink();
    return {
      weight: {
        key: WEIGHT,
        records: twice(w, { weightKg: 70 }),
        change: [(app) => app.weight.removeEntry(w.id), (app) => app.weight.updateEntry(w.id, { weight: { value: 1, unit: 'kg' } })],
        add: (app) => app.weight.addEntry(150, 'lb'),
      },
      'food log': {
        key: foodKey(TODAY),
        records: twice(m, { name: 'Something else' }),
        change: [(app) => app.nutrition.removeEntry(m.id), (app) => app.nutrition.updateEntry(m.id, { meal: 'Dinner' })],
        add: (app) => app.nutrition.addEntry(meal()),
      },
      water: {
        key: waterKey(TODAY),
        records: twice(d, { amountMl: 1 }),
        change: [(app) => app.water.removeEntry(d.id), (app) => app.water.updateEntry(d.id, { enteredAmount: 4 })],
        add: (app) => app.water.addEntry(drink()),
      },
      photos: {
        key: PHOTOS,
        records: [photo('p', 'one'), photo('p', 'two')],
        also: { [JOURNEYS]: [active] },
        change: [(app) => app.photos.removePhoto('p'), (app) => app.photos.updateTakenAt('p', new Date(at(YESTERDAY)))],
        add: (app) => app.photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///p.jpg', takenAt: new Date(STAMP) }),
      },
      'my foods': {
        key: 'vita:v1:myfoods',
        records: [food('a', 'One'), food('a', 'Two')],
        change: [(app) => app.nutrition.removeCustomFood('vita-custom:a'), (app) => app.nutrition.saveCustomFood(food('a', 'Three'))],
        add: (app) => app.nutrition.saveCustomFood(food('new')),
      },
      routines: {
        key: SETUPS,
        records: twice(setup, { notes: 'different' }),
        change: [(app) => app.peptides.removeRoutine(setup.id), (app) => app.peptides.setSetupActive(setup.id, false)],
        add: (app) => app.peptides.addSetup('catalog:liraglutide'),
      },
      administrations: {
        key: logKey(TODAY),
        records: [administration('a'), administration('a', TODAY, setup.id, 9)],
        also: { [SETUPS]: [setup] },
        change: [(app) => app.peptides.deleteLog('a'), (app) => app.peptides.updateLog('a', dose(YESTERDAY))],
        add: (app) => app.peptides.addLog(setup.id, dose()),
      },
      'routine days': {
        key: dayKey(TODAY),
        records: [taken('a'), { ...taken('a'), id: 'second', state: 'skipped' }],
        also: { [SETUPS]: [setup, other], [logKey(TODAY)]: [administration('a')] },
        change: [(app) => app.peptides.clearRoutineDay(setup.id, TODAY), (app) => app.peptides.markSkipped(setup.id, TODAY)],
        add: (app) => app.peptides.markSkipped(other.id, TODAY),
      },
    };
  })();

  it.each(Object.entries(CASES))('%s: keeps both, refuses to change either, and still takes new ones', async (_name, { key, records, also = {}, change, add }) => {
    for (const [otherKey, value] of Object.entries(also)) await put(otherKey, value);
    await put(key, records);
    copiedPhotos.add('j1/one.jpg').add('j1/two.jpg');
    const before = await raw(key);
    const { app } = await launch();
    for (const attempt of change) expect(await run(() => attempt(app()))).toBeFalsy();
    expect(await raw(key)).toBe(before);
    expect(copiedPhotos.has('j1/one.jpg') && copiedPhotos.has('j1/two.jpg')).toBe(true);
    expect(await run(() => add(app()))).toBeTruthy();
    const after = await stored(key);
    expect(after).toHaveLength(3);
    for (const record of records) expect(after).toContainEqual(JSON.parse(JSON.stringify(record)));
  });

  it('refuses too when the other record is one VITA cannot read', async () => {
    const w = weighIn();
    await put(WEIGHT, [w, { id: w.id, from: 'elsewhere' }]);
    const { app } = await launch();
    expect(await run(() => app().weight.removeEntry(w.id))).toBe(false);
    expect(await stored(WEIGHT)).toHaveLength(2);
  });

  it('treats exact copies as one record, which can be deleted for good', async () => {
    const w = weighIn();
    await put(WEIGHT, [w, w]);
    const first = await launch();
    expect(first.app().weight.entries).toHaveLength(1);
    expect(await run(() => first.app().weight.removeEntry(w.id))).toBe(true);
    await quit();
    expect((await launch()).app().weight.entries).toEqual([]);
  });
});

describe('what VITA does not understand inside a record it does', () => {
  it('survives changes to other records, and to that one', async () => {
    const w = { ...weighIn(), bodyFat: 21 };
    await put(WEIGHT, [w]);
    const { app } = await launch();
    await run(() => app().weight.addEntry(190, 'lb'));
    expect(await stored(WEIGHT)).toContainEqual(w);
    await run(() => app().weight.updateEntry(w.id, { loggedAt: new Date(2026, 0, 5) }));
    expect((await stored(WEIGHT)).find((entry) => entry.id === w.id)).toMatchObject({ bodyFat: 21 });
  });

  it('survives extending a Journey', async () => {
    const strange = { id: 'x1', reason: 'a later version wrote this' };
    const good = { id: 'x0', extendedAt: STAMP, previousPlannedEndDate: TODAY, newPlannedEndDate: active.plannedEndDate, why: 'holiday' };
    await put(JOURNEYS, [{ ...active, extensions: [good, strange], mood: 'calm' }]);
    const { app } = await launch();
    expect(await run(() => app().journeys.extendJourney('j1', shiftLogDate(TODAY, 40)))).toBe(true);
    const [journey] = (await stored(JOURNEYS)) as unknown as { mood: string; extensions: unknown[] }[];
    expect(journey.mood).toBe('calm');
    expect(journey.extensions).toHaveLength(3);
    expect(journey.extensions).toEqual(expect.arrayContaining([good, strange]));
  });

  it('does not bring back an optional field the person cleared', async () => {
    await put(SETUPS, [{ ...setup, notes: 'old note', later: 1 }]);
    const { app } = await launch();
    expect(await run(() => app().peptides.updateSetup(setup.id, { notes: undefined } as never))).toBe(true);
    const [saved] = (await stored(SETUPS)) as unknown as Record<string, unknown>[];
    expect(saved.later).toBe(1);
    expect(saved.notes).toBeUndefined();
  });

  it('still drops a favorite’s stored definition once its source may not be kept', async () => {
    const usda = { ...food('z'), vitaId: 'nutritionix:z', source: 'fatsecret' } as unknown as VitaFood;
    await put('vita:v1:favorites', [{ vitaId: usda.vitaId, source: 'fatsecret', favoritedAt: STAMP, food: usda }]);
    const { app } = await launch();
    await run(() => app().nutrition.toggleFavorite(food('b')));
    const kept = (await AsyncStorage.getItem('vita:v1:favorites'))!;
    expect(JSON.parse(kept).find((favorite: { vitaId: string }) => favorite.vitaId === usda.vitaId).food).toBeUndefined();
  });
});

describe('the life of a Journey', () => {
  const start = (app: App) =>
    app.journeys.startJourney({ name: 'New', plannedEndDate: shiftLogDate(TODAY, 30), startingWeight: 180, unit: 'lb' });

  it('never makes an older unfinished Journey active again, and starts none over it', async () => {
    await put(JOURNEYS, [older, active]);
    const first = await launch();
    expect(first.app().journeys.active?.id).toBe('j1');
    expect(await run(() => first.app().journeys.finishJourney('j1'))).toBe(true);
    expect(first.app().journeys.active).toBeNull();
    await quit();

    const second = await launch();
    expect(second.app().journeys.active).toBeNull();
    expect(second.app().journeys.past.map((journey) => journey.id)).toEqual(['j1']);
    expect(await run(() => start(second.app()))).toBeNull();
    expect(second.app().journeys.error).toMatch(/can't be shown/);
    expect(await raw(WEIGHT)).toBeNull();
    expect(await stored(JOURNEYS)).toContainEqual(older);
  });

  it('picks neither of two that began at the same moment', async () => {
    await put(JOURNEYS, [active, { ...active, id: 'twin' }]);
    const { app } = await launch();
    expect(app().journeys.active).toBeNull();
    expect(await run(() => start(app()))).toBeNull();
    expect(await stored(JOURNEYS)).toHaveLength(2);
  });

  it('is not reopened, or its extensions lost, by a copy that has not heard it finished', async () => {
    await put(JOURNEYS, [active]);
    const first = await launch();
    const second = await launch();
    const end = shiftLogDate(TODAY, 40);
    expect(await run(() => first.app().journeys.extendJourney('j1', end))).toBe(true);
    expect(await run(() => first.app().journeys.finishJourney('j1'))).toBe(true);

    expect(second.app().journeys.active?.id).toBe('j1');
    expect(await run(() => second.app().journeys.extendJourney('j1', shiftLogDate(TODAY, 60)))).toBe(false);
    expect(await run(() => second.app().journeys.finishJourney('j1'))).toBe(false);
    expect(second.app().journeys.active).toBeNull();

    const [journey] = (await stored(JOURNEYS)) as unknown as Journey[];
    expect(journey).toMatchObject({ status: 'completed', plannedEndDate: end });
    expect(journey.extensions).toHaveLength(1);
  });

  it('starts one when two copies of the app start at once', async () => {
    const first = await launch();
    const second = await launch();
    const results = await run(() => Promise.all([start(first.app()), start(second.app())]));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await stored(JOURNEYS)).toHaveLength(1);
    expect(await stored(WEIGHT)).toHaveLength(1);
  });

  it('starts none beside a stored Journey it cannot read', async () => {
    await put(JOURNEYS, [{ id: 'unknown', name: 'From somewhere', status: 'paused' }]);
    const { app } = await launch();
    expect(await run(() => start(app()))).toBeNull();
    expect(await raw(WEIGHT)).toBeNull();
    expect(await stored(JOURNEYS)).toHaveLength(1);
  });

  it('can be started after the phone’s clock was set back', async () => {
    const future: Journey = { ...active, id: 'done', status: 'completed', createdAt: at(shiftLogDate(TODAY, 3)), completedAt: at(shiftLogDate(TODAY, 4)) };
    await put(JOURNEYS, [future]);
    const first = await launch();
    const journey = await run(() => start(first.app()));
    await quit();
    expect((await launch()).app().journeys.active?.id).toBe(journey!.id);
  });
});

describe('which weigh-ins a Journey accepts', () => {
  const finished: Journey = { ...active, id: 'done', status: 'completed', completedAt: STAMP, createdAt: at(shiftLogDate(TODAY, -20)), startDate: shiftLogDate(TODAY, -20) };
  const now = () => new Date();

  it('refuses one for a Journey it does not know, or one that is finished', async () => {
    await put(JOURNEYS, [active, finished]);
    const { app } = await launch();
    expect(await run(() => app().weight.addEntry(180, 'lb', now(), 'nobody'))).toBe(false);
    expect(await run(() => app().weight.addEntry(180, 'lb', now(), 'done'))).toBe(false);
    expect(await raw(WEIGHT)).toBeNull();
    expect(await run(() => app().weight.addEntry(180, 'lb', now(), 'j1'))).toBe(true);
  });

  it('leaves a finished Journey’s weigh-ins exactly as they are', async () => {
    const owned = { ...weighIn(), journeyId: 'done' };
    await put(JOURNEYS, [finished]);
    await put(WEIGHT, [owned]);
    const { app } = await launch();
    expect(await run(() => app().weight.updateEntry(owned.id, { weight: { value: 1, unit: 'kg' } }))).toBe(false);
    expect(await run(() => app().weight.removeEntry(owned.id))).toBe(false);
    expect(await stored(WEIGHT)).toEqual([owned]);
  });

  it('checks the start day while Journeys are still being read, and refuses when they cannot be', async () => {
    await put(JOURNEYS, [active]);
    const { app } = await launch();
    const early = new Date(at(shiftLogDate(TODAY, -15)));
    const release = holdStorage('getItem', (key) => key === JOURNEYS);
    const reloading = app().journeys.reload();
    const adding = app().weight.addEntry(180, 'lb', early, 'j1');
    await settle();
    release();
    expect((await run(() => Promise.all([reloading, adding])))[1]).toBe(false);
    expect(await raw(WEIGHT)).toBeNull();

    breakStorage('getItem', (key) => key === JOURNEYS);
    expect(await run(() => app().weight.addEntry(180, 'lb', now(), 'j1'))).toBe(false);
    expect(await raw(WEIGHT)).toBeNull();
  });

  it('keeps taking weigh-ins that belong to no Journey, and never adopts them', async () => {
    const legacy = weighIn();
    await put(JOURNEYS, [active]);
    await put(WEIGHT, [legacy]);
    const { app } = await launch();
    expect(await run(() => app().weight.updateEntry(legacy.id, { weight: { value: 70, unit: 'kg' } }))).toBe(true);
    expect((await stored(WEIGHT))[0]).not.toHaveProperty('journeyId');
  });
});

describe('progress photos and their files', () => {
  beforeEach(async () => {
    await put(JOURNEYS, [active]);
    await put(PHOTOS, [photo('a'), photo('b')]);
    copiedPhotos.add('j1/a.jpg').add('j1/b.jpg');
  });

  it('does not report a photo deleted while its file remains', async () => {
    photoFiles.removalFails = true;
    const { app } = await launch();
    expect(await run(() => app().photos.removePhoto('a'))).toBe(false);
    expect(copiedPhotos.has('j1/a.jpg')).toBe(true);
    // Still listed, so it can still be found and deleted.
    expect(await ids(PHOTOS)).toEqual(['a', 'b']);
    expect(app().photos.error).not.toBeNull();
    photoFiles.removalFails = false;
    expect(await run(() => app().photos.removePhoto('a'))).toBe(true);
    expect([...copiedPhotos]).toEqual(['j1/b.jpg']);
    expect(await ids(PHOTOS)).toEqual(['b']);
  });

  it('says what is left when the image is gone but its entry is not, and a retry finishes', async () => {
    const { app } = await launch();
    const repair = breakStorage('setItem', (key) => key === PHOTOS);
    expect(await run(() => app().photos.removePhoto('a'))).toBe(false);
    expect(copiedPhotos.has('j1/a.jpg')).toBe(false);
    expect(app().photos.error).toMatch(/image was deleted/i);
    repair();
    expect(await run(() => app().photos.removePhoto('a'))).toBe(true);
    expect(await ids(PHOTOS)).toEqual(['b']);
  });

  it('never deletes a file another record uses', async () => {
    await put(PHOTOS, [photo('a', 'shared'), photo('b', 'shared')]);
    copiedPhotos.add('j1/shared.jpg');
    const { app } = await launch();
    expect(await run(() => app().photos.removePhoto('a'))).toBe(false);
    expect(copiedPhotos.has('j1/shared.jpg')).toBe(true);
  });

  it('admits it when a failed save leaves a copy behind, and clears it later', async () => {
    const { app } = await launch();
    const repair = breakStorage('setItem', (key) => key === PHOTOS);
    photoFiles.removalFails = true;
    const add = () => app().photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///p.jpg', takenAt: new Date(STAMP) });
    expect(await run(add)).toBeNull();
    expect(copiedPhotos.size).toBe(3);
    expect(app().photos.error).toMatch(/copy/);
    repair();
    photoFiles.removalFails = false;
    expect(await run(add)).not.toBeNull();
    expect(copiedPhotos.size).toBe(3);
    expect(await stored(PHOTOS)).toHaveLength(3);
  });
});

describe('a change to an entry from an earlier day', () => {
  it.each([
    ['food', foodKey, meal, (app: App) => app.nutrition, { meal: 'Dinner' }],
    ['water', waterKey, drink, (app: App) => app.water, { enteredAmount: 4 }],
  ] as const)('%s: reaches that day after the app has moved on, and never the one on screen', async (_name, key, make, of, change) => {
    const [old, current] = [make(YESTERDAY), make(TODAY)];
    await put(key(YESTERDAY), [old]);
    await put(key(TODAY), [current]);
    const { app } = await launch();
    await act(async () => of(app()).selectDate(YESTERDAY));
    await settle();
    await act(async () => of(app()).selectDate(TODAY));
    await settle();

    expect(await run(() => of(app()).updateEntry(old.id, change as never))).toBe(true);
    expect(await stored(key(YESTERDAY))).toEqual([expect.objectContaining({ ...change, id: old.id, logDate: YESTERDAY })]);
    expect(await run(() => of(app()).removeEntry(old.id))).toBe(true);
    expect(await raw(key(YESTERDAY))).toBeNull();
    expect(await stored(key(TODAY))).toEqual([current]);
    expect(of(app()).entries).toHaveLength(1);

    expect(await run(() => of(app()).removeEntry('never-existed'))).toBe(false);
    expect(of(app()).error).not.toBeNull();
  });
});

describe('goals', () => {
  const TARGETS = 'vita:v1:targets';
  const GOAL = 'vita:v1:water:goal';

  it.each([
    ['nutrition', TARGETS, (app: App) => app.nutrition.updateTargets({ calories: 2000 })],
    ['water', GOAL, (app: App) => app.water.setGoal({ amount: 64, unit: 'floz' })],
  ])('%s: never writes over a stored goal it cannot read', async (_name, key, save) => {
    for (const damaged of ['{"calories"', 'null', '[]', '"x"', '{"calories":"many","amount":-1}']) {
      await AsyncStorage.clear();
      await put(key, damaged);
      const { app } = await launch();
      expect(app().nutrition.failed.targets || app().water.goalLoadFailed).toBe(true);
      expect(await run(() => save(app()))).toBe(false);
      expect(await raw(key)).toBe(damaged);
      await quit();
    }
  });

  it('does not show an old goal after a newer one was saved during a slow load', async () => {
    await put(TARGETS, { calories: 1300 });
    const release = holdStorage('getItem', (key) => key === TARGETS);
    const { app } = await launch();
    const saving = app().nutrition.updateTargets({ calories: 2000 });
    await settle();
    release();
    expect(await run(() => saving)).toBe(true);
    await settle();
    expect(JSON.parse((await raw(TARGETS))!)).toEqual({ calories: 2000 });
    expect(app().nutrition.targets).toEqual({ calories: 2000 });
  });
});
