/**
 * Phase 2.2: a change that touches two records, stopped at every point.
 *
 * Each change is run with the app closing before, and just after, every write
 * and photo-file change it makes; with one of them failing; and with one of
 * them happening but reporting failure. Then the app is opened again, with
 * nothing remembered, and may be closed again at every point of putting things
 * right. Afterwards the change must have happened completely or not at all,
 * and everything else must be exactly as it was.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { forgetSession } from '../lib/daily/safeList';
import { onSettled } from '../lib/daily/unfinished';
import { createPeptideSetup } from '../lib/peptides';
import { checkBackup, createBackup, restoreBackup } from '../lib/backup';
import { memoryFiles, resetRestoreState } from './backupHarness';
import { breakStorage, copiedPhotos, launch, photoFileStore, put, quit, raw, repairStorage, type App } from './safetyHarness';

const TODAY = todayLogDate();
const EARLIER = shiftLogDate(TODAY, -3);
const NOTES = 'vita:v1:unfinished:';
const KEYS = {
  setups: 'vita:v1:peptides:setups',
  definitions: 'vita:v1:peptides:customdefs',
  weight: 'vita:v1:journey:weight',
  journeys: 'vita:v1:journey:journeys',
  photos: 'vita:v1:journey:photos',
};
const LOG = (day: string) => `vita:v1:peptides:log:${day}`;
const ANSWER = (day: string) => `vita:v1:peptides:routine:log:${day}`;
const at = (day: string) => new Date(`${day}T00:00:30`).toISOString();
const STAMP = at(EARLIER);

const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');
const other = createPeptideSetup('catalog:tirzepatide', { schedule: { kind: 'daily' } }, new Date(), 'active');
/** Every record here also has a field this version does not know. */
const dose = (id: string, day: string, setupId = setup.id) => ({
  id, setupId, definitionId: 'catalog:semaglutide', logDate: day, loggedAt: at(day),
  amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 }, createdAt: STAMP, updatedAt: STAMP, later: `kept-${id}`,
});
const answer = (day: string, state: 'taken' | 'skipped', linkedLogId?: string, setupId = setup.id) => ({
  id: `rds-${setupId}-${day}`, setupId, logDate: day, state, ...(linkedLogId ? { linkedLogId } : {}), createdAt: STAMP, updatedAt: STAMP,
  later: `kept-${day}`,
});
const journey = {
  id: 'j1', name: 'Chapter', startDate: shiftLogDate(TODAY, -10), plannedEndDate: shiftLogDate(TODAY, 20), status: 'active',
  createdAt: at(shiftLogDate(TODAY, -10)),
};
const photo = (id: string) => ({ id, journeyId: 'j1', file: `j1/${id}.jpg`, takenAt: STAMP, createdAt: STAMP, later: `kept-${id}` });

type Row = Record<string, unknown> & { id: string };
type State = { rows: Record<string, Row[]>; files: string[]; notes: string[] };

async function state(): Promise<State> {
  const keys = [...(await AsyncStorage.getAllKeys())].sort();
  const rows: State['rows'] = {};
  for (const key of keys.filter((name) => !name.startsWith(NOTES))) {
    rows[key] = (JSON.parse((await AsyncStorage.getItem(key))!) as Row[]).sort((a, b) => a.id.localeCompare(b.id));
  }
  return { rows, files: [...copiedPhotos].sort(), notes: keys.filter((name) => name.startsWith(NOTES)) };
}

type Change = {
  arrange(): Promise<void>;
  /** Anything done in the app before the change under test. */
  first?(app: () => App): Promise<unknown>;
  act(app: () => App): Promise<unknown>;
  /** Whether `now` is the change done completely. Not at all is checked for every change. */
  done(now: State, before: State): boolean;
  failure(app: App): string | null;
};

const rowsOf = (now: State, key: string) => now.rows[key] ?? [];
const without = (now: State, ...keys: string[]) => Object.fromEntries(Object.entries(now.rows).filter(([key]) => !keys.includes(key)));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Records nothing in these changes may touch, on the same days and in the same lists. */
async function bystanders() {
  await put(KEYS.setups, [setup, other]);
  await put(LOG(TODAY), [dose('hand', TODAY)]);
  await put(LOG(EARLIER), [dose('hand-earlier', EARLIER), dose('theirs', EARLIER, other.id)]);
  await put(ANSWER(EARLIER), [answer(EARLIER, 'taken', 'theirs', other.id)]);
  await put(ANSWER(TODAY), [answer(TODAY, 'skipped', undefined, other.id)]);
}
const add = async (key: string, row: object) => put(key, [...(JSON.parse((await AsyncStorage.getItem(key)) ?? '[]') as object[]), row]);
const draft = (day: string) => ({ authoredAmount: 2, authoredUnit: 'mg' as const, loggedAt: at(day) });

const takenDone = (now: State, before: State) => {
  const doses = rowsOf(now, LOG(TODAY)).filter((row) => row.id !== 'hand');
  const answers = rowsOf(now, ANSWER(TODAY)).filter((row) => row.setupId === setup.id);
  return (
    doses.length === 1 && doses[0].loggedAt === at(TODAY) && doses[0].setupId === setup.id &&
    answers.length === 1 && answers[0].state === 'taken' && answers[0].linkedLogId === doses[0].id &&
    rowsOf(now, LOG(TODAY)).some((row) => equal(row, rowsOf(before, LOG(TODAY))[0])) &&
    rowsOf(now, ANSWER(TODAY)).some((row) => row.setupId === other.id && row.later === `kept-${TODAY}`) &&
    equal(without(now, LOG(TODAY), ANSWER(TODAY)), without(before, LOG(TODAY), ANSWER(TODAY)))
  );
};
const answered = async () => {
  await bystanders();
  await add(LOG(EARLIER), dose('mine', EARLIER));
  await add(ANSWER(EARLIER), answer(EARLIER, 'taken', 'mine'));
};
const cleared = (before: State) => ({
  ...before.rows,
  [LOG(EARLIER)]: rowsOf(before, LOG(EARLIER)).filter((row) => row.id !== 'mine'),
  [ANSWER(EARLIER)]: rowsOf(before, ANSWER(EARLIER)).filter((row) => row.setupId !== setup.id),
});
let undo: Awaited<ReturnType<App['peptides']['clearRoutineDay']>> = null;

const CHANGES: Record<string, Change> = {
  Taken: {
    arrange: bystanders,
    act: (app) => app().peptides.markTaken(setup.id, draft(TODAY)),
    done: takenDone,
    failure: (app) => app.peptides.lastFailure(),
  },
  'Taken over Skipped': {
    arrange: async () => {
      await bystanders();
      await add(ANSWER(TODAY), answer(TODAY, 'skipped'));
    },
    act: (app) => app().peptides.markTaken(setup.id, draft(TODAY)),
    done: takenDone,
    failure: (app) => app.peptides.lastFailure(),
  },
  'Clear a day': {
    arrange: answered,
    act: (app) => app().peptides.clearRoutineDay(setup.id, EARLIER),
    done: (now, before) => equal(now.rows, cleared(before)),
    failure: (app) => app.peptides.lastFailure(),
  },
  'Undo a clear': {
    arrange: answered,
    first: async (app) => (undo = await app().peptides.clearRoutineDay(setup.id, EARLIER)),
    act: (app) => app().peptides.restoreRoutineDay(undo!.status, undo!.log),
    done: (now, before) =>
      equal(rowsOf(now, LOG(EARLIER)).find((row) => row.id === 'mine'), dose('mine', EARLIER)) &&
      equal(rowsOf(now, ANSWER(EARLIER)).find((row) => row.setupId === setup.id), answer(EARLIER, 'taken', 'mine')) &&
      equal(cleared(now), before.rows),
    failure: (app) => app.peptides.lastFailure(),
  },
  'Move a dose': {
    arrange: async () => {
      await bystanders();
      await add(LOG(EARLIER), dose('mine', EARLIER));
    },
    act: (app) => app().peptides.updateLog('mine', { ...draft(TODAY), notes: 'moved' }),
    done: (now, before) => {
      const moved = rowsOf(now, LOG(TODAY)).find((row) => row.id === 'mine');
      return (
        !!moved && moved.logDate === TODAY && moved.notes === 'moved' && moved.later === 'kept-mine' &&
        equal(rowsOf(now, LOG(TODAY)).filter((row) => row.id !== 'mine'), rowsOf(before, LOG(TODAY))) &&
        equal(rowsOf(now, LOG(EARLIER)), rowsOf(before, LOG(EARLIER)).filter((row) => row.id !== 'mine')) &&
        equal(without(now, LOG(TODAY), LOG(EARLIER)), without(before, LOG(TODAY), LOG(EARLIER)))
      );
    },
    failure: (app) => app.peptides.lastFailure(),
  },
  'Start a Journey': {
    arrange: async () => {
      await put(KEYS.weight, [{ id: 'old', loggedAt: STAMP, weightKg: 80, enteredUnit: 'kg', later: 'kept' }]);
      await put(KEYS.journeys, [{ ...journey, status: 'completed', completedAt: STAMP, later: 'kept' }]);
    },
    act: (app) =>
      app().journeys.startJourney({ name: 'New', plannedEndDate: shiftLogDate(TODAY, 30), startingWeight: 180, unit: 'lb' }),
    done: (now, before) => {
      const started = rowsOf(now, KEYS.journeys).filter((row) => row.id !== 'j1');
      const first = rowsOf(now, KEYS.weight).filter((row) => row.id !== 'old');
      return (
        started.length === 1 && started[0].name === 'New' && started[0].startDate === TODAY && started[0].status === 'active' &&
        first.length === 1 && first[0].journeyId === started[0].id && Math.abs((first[0].weightKg as number) - 81.6466) < 0.001 &&
        equal(rowsOf(now, KEYS.journeys).filter((row) => row.id === 'j1'), rowsOf(before, KEYS.journeys)) &&
        equal(rowsOf(now, KEYS.weight).filter((row) => row.id === 'old'), rowsOf(before, KEYS.weight))
      );
    },
    failure: (app) => app.journeys.lastFailure(),
  },
  'Add a photo': {
    arrange: async () => {
      await put(KEYS.journeys, [journey]);
      await put(KEYS.photos, [photo('p1')]);
      copiedPhotos.add('j1/p1.jpg');
    },
    act: (app) => app().photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///tmp/x.jpg', takenAt: new Date() }),
    done: (now, before) => {
      const added = rowsOf(now, KEYS.photos).filter((row) => row.id !== 'p1');
      return (
        added.length === 1 && equal(now.files, [...before.files, added[0].file].sort()) &&
        rowsOf(now, KEYS.photos).some((row) => equal(row, photo('p1')))
      );
    },
    failure: (app) => app.photos.lastFailure(),
  },
  'Delete a photo': {
    arrange: async () => {
      await put(KEYS.journeys, [journey]);
      await put(KEYS.photos, [photo('p1'), photo('p2')]);
      copiedPhotos.add('j1/p1.jpg').add('j1/p2.jpg');
    },
    act: (app) => app().photos.removePhoto('p2'),
    done: (now, before) => equal(rowsOf(now, KEYS.photos), [rowsOf(before, KEYS.photos)[0]]) && equal(now.files, ['j1/p1.jpg']),
    failure: (app) => app.photos.lastFailure(),
  },
};

type How = 'closes before' | 'closes after' | 'fails' | 'happens but reports failure';
const HOW: How[] = ['closes before', 'closes after', 'fails', 'happens but reports failure'];

/** Interferes with the `k`th write or file change. Once the app has closed, nothing works, reads included. */
function interfere(how: How, k: number) {
  let n = 0;
  let closed = false;
  const repairs: (() => void)[] = [];
  const wrap = (holder: Record<string, unknown>, name: string, counts: boolean) => {
    const real = holder[name] as jest.Mock & ((...args: unknown[]) => Promise<unknown>);
    const working = real.getMockImplementation?.() ?? real;
    const interfered = async (...args: unknown[]) => {
      const mine = counts && !closed && (n += 1) === k;
      if (mine && how === 'closes before') closed = true;
      if (closed || (mine && how === 'fails')) throw new Error('interrupted');
      const result = await working(...args);
      if (mine && how === 'closes after') closed = true;
      if (closed || mine) throw new Error('interrupted');
      return result;
    };
    if (real.mockImplementation) {
      real.mockImplementation(interfered);
      repairs.push(() => real.mockImplementation(working as never));
    } else {
      holder[name] = interfered;
      repairs.push(() => (holder[name] = real));
    }
  };
  const storage = AsyncStorage as unknown as Record<string, unknown>;
  for (const name of ['setItem', 'removeItem']) wrap(storage, name, true);
  for (const name of ['getItem', 'getAllKeys']) wrap(storage, name, false);
  for (const name of ['copyIn', 'remove']) wrap(photoFileStore, name, true);
  wrap(photoFileStore, 'exists', false);
  return { reached: () => n >= k, repair: () => repairs.forEach((repair) => repair()) };
}

/** Closes the app: everything held in memory is gone. */
async function closeApp() {
  await quit();
  forgetSession();
}
type Saved = { pairs: [string, string][]; files: string[] };
async function save(): Promise<Saved> {
  const keys = await AsyncStorage.getAllKeys();
  return { pairs: await Promise.all(keys.map(async (key) => [key, (await AsyncStorage.getItem(key))!] as [string, string])), files: [...copiedPhotos] };
}
async function load(saved: Saved) {
  await AsyncStorage.clear();
  for (const [key, text] of saved.pairs) await AsyncStorage.setItem(key, text);
  copiedPhotos.clear();
  saved.files.forEach((file) => copiedPhotos.add(file));
}

beforeEach(async () => {
  // Nothing said in an earlier test is left to be said here.
  onSettled(() => undefined)();
  await closeApp();
  await AsyncStorage.clear();
  copiedPhotos.clear();
});
afterEach(closeApp);

describe.each(Object.entries(CHANGES))('%s', (_name, change) => {
  async function begin(how: How, k: number) {
    await closeApp();
    await AsyncStorage.clear();
    copiedPhotos.clear();
    await change.arrange();
    const { app } = await launch();
    if (change.first) await act(async () => void (await change.first!(app)));
    const before = await state();
    const trouble = interfere(how, k);
    let result: unknown = null;
    await act(async () => void (result = await change.act(app)));
    const said = result ? 'done' : (change.failure(app()) ?? '');
    trouble.repair();
    return { before, said, reached: trouble.reached() };
  }
  const outcome = (now: State, before: State) =>
    change.done(now, before) ? 'done' : equal(now.rows, before.rows) && equal(now.files, before.files) ? 'untouched' : 'half-finished';

  it.each(HOW)('is all or nothing after the next launch, when any one step %s', async (how) => {
    const seen = new Set<string>();
    let steps = 0;
    for (let k = 1; ; k += 1) {
      const { before, said, reached } = await begin(how, k);
      if (!reached) break;
      steps += 1;
      await closeApp();
      const left = outcome(await state(), before);
      await launch();
      const now = await state();
      const result = outcome(now, before);
      seen.add(left);
      const story = `step ${k} ${how}; it said "${said}"; left ${left}\n${JSON.stringify(now, null, 1)}`;
      if (result === 'half-finished') throw new Error(`Half-finished after the next launch: ${story}`);
      if (now.notes.length) throw new Error(`Still unfinished: ${story}`);
      if (said === 'done' && result !== 'done') throw new Error(`Said it was saved, and it is not: ${story}`);
      if (!how.startsWith('closes') && said.includes('othing was') && result !== 'untouched') throw new Error(`Said nothing changed: ${story}`);
      // Opening it again changes nothing more.
      await closeApp();
      await launch();
      expect(await state()).toEqual(now);
    }
    expect(steps).toBeGreaterThanOrEqual(2);
    // The interruption really did leave it half done at some point, or this proves nothing.
    if (how.startsWith('closes')) expect([...seen]).toContain('half-finished');
  });

  it('is all or nothing when the app closes again at any point of the next launch', async () => {
    let interruptions = 0;
    for (const how of ['closes before', 'closes after'] as const) {
      for (let k = 1; ; k += 1) {
        const { before, reached } = await begin(how, k);
        if (!reached) break;
        await closeApp();
        const saved = await save();
        for (const again of ['closes before', 'closes after'] as const) {
          for (let j = 1; ; j += 1) {
            await load(saved);
            const trouble = interfere(again, j);
            await launch();
            const second = trouble.reached();
            await closeApp();
            trouble.repair();
            if (!second) break;
            interruptions += 1;
            await launch();
            const now = await state();
            await closeApp();
            const result = outcome(now, before);
            if (result === 'half-finished' || now.notes.length) {
              throw new Error(`${how} step ${k}, then ${again} step ${j} of the next launch: ${result}\n${JSON.stringify(now, null, 1)}`);
            }
          }
        }
      }
    }
    expect(interruptions).toBeGreaterThanOrEqual(4);
  });
});

describe('a custom peptide', () => {
  const make = async (app: () => App) => {
    const definition = await app().peptides.createCustomDefinition('My blend');
    return definition && app().peptides.addToRoutine(definition.id);
  };
  it.each(HOW)('is added once when it is added again after any one step %s', async (how) => {
    for (let k = 1; ; k += 1) {
      await closeApp();
      await AsyncStorage.clear();
      const { app } = await launch();
      const trouble = interfere(how, k);
      let made: unknown = null;
      await act(async () => void (made = await make(app)));
      trouble.repair();
      if (!trouble.reached()) break;
      await closeApp();
      const next = await launch();
      // Someone who sees it in their routine does not add it again.
      if (!made && next.app().peptides.setups.length === 0) await act(async () => void (await make(next.app)));
      const now = await state();
      const story = `step ${k} ${how}: ${JSON.stringify(now)}`;
      if (rowsOf(now, KEYS.definitions).length !== 1 || rowsOf(now, KEYS.setups).length !== 1) throw new Error(story);
      expect(rowsOf(now, KEYS.setups)[0].definitionId).toBe(rowsOf(now, KEYS.definitions)[0].id);
    }
  });
});

/* ── notes that outlive their change ─────────────────────────────────── */

const run = async <T,>(task: () => Promise<T>): Promise<T> => {
  let result!: T;
  await act(async () => void (result = await task()));
  return result;
};
/** The day has `mine` recorded, and its answer was removed when the app closed. */
async function halfCleared() {
  await answered();
  const { app } = await launch();
  const trouble = interfere('closes after', 2);
  await run(() => app().peptides.clearRoutineDay(setup.id, EARLIER));
  trouble.repair();
  await closeApp();
  expect(rowsOf(await state(), ANSWER(EARLIER)).map((row) => row.setupId)).toEqual([other.id]);
  expect((await state()).notes).toEqual([`${NOTES}peptides:mine`]);
}

describe('a note that is still there', () => {
  afterEach(() => {
    repairStorage();
    resetRestoreState();
  });

  it('of a finished change stops further changes until it can be deleted, so it never outlives newer records', async () => {
    await bystanders();
    const { app } = await launch();
    const repair = breakStorage('removeItem', (key) => key.startsWith(NOTES));
    const entry = await run(() => app().peptides.markTaken(setup.id, draft(TODAY)));
    // It is saved, and says so.
    expect(entry).not.toBeNull();
    const now = await state();
    expect(now.notes).toHaveLength(1);
    expect(await run(() => app().peptides.clearRoutineDay(setup.id, TODAY))).toBeNull();
    expect(app().peptides.lastFailure()).toContain('Nothing was changed');
    expect(await state()).toEqual(now);

    // The same after the app closes, while it still cannot be deleted.
    await closeApp();
    const second = await launch();
    expect(await run(() => second.app().peptides.clearRoutineDay(setup.id, TODAY))).toBeNull();
    expect(await state()).toEqual(now);

    repair();
    expect(await run(() => second.app().peptides.clearRoutineDay(setup.id, TODAY))).not.toBeNull();
    await closeApp();
    await launch();
    const after = await state();
    expect(after.notes).toEqual([]);
    expect(rowsOf(after, LOG(TODAY)).map((row) => row.id)).toEqual(['hand']);
    expect(rowsOf(after, ANSWER(TODAY)).map((row) => row.setupId)).toEqual([other.id]);
  });

  it('never replaces an answer given since', async () => {
    await halfCleared();
    await add(ANSWER(EARLIER), { ...answer(EARLIER, 'skipped'), id: 'newer' });
    const now = await state();
    await launch();
    expect(await state()).toEqual(now);
  });

  it('never replaces an answer whose deleted dose was put back since', async () => {
    await bystanders();
    await add(ANSWER(EARLIER), answer(EARLIER, 'taken', 'mine'));
    const { app } = await launch();
    const trouble = interfere('closes after', 2);
    await run(() => app().peptides.markTaken(setup.id, draft(EARLIER)));
    trouble.repair();
    await closeApp();
    await add(LOG(EARLIER), dose('mine', EARLIER));
    const now = await state();
    expect(now.notes).toHaveLength(1);
    await launch();
    expect(await state()).toEqual(now);
  });

  it('keeps a correction made to the dose since', async () => {
    await halfCleared();
    const corrected = { ...dose('mine', EARLIER), notes: 'corrected', updatedAt: at(TODAY) };
    await put(LOG(EARLIER), [...rowsOf(await state(), LOG(EARLIER)).filter((row) => row.id !== 'mine'), corrected]);
    await launch();
    expect(rowsOf(await state(), LOG(EARLIER)).find((row) => row.id === 'mine')).toEqual(corrected);
  });

  it('does not bring back a dose deleted since', async () => {
    await halfCleared();
    await put(LOG(EARLIER), rowsOf(await state(), LOG(EARLIER)).filter((row) => row.id !== 'mine'));
    const { rows } = await state();
    await launch();
    expect(await state()).toEqual({ rows, files: [], notes: [] });
  });

  it('of a half-finished move removes neither copy once one has been edited', async () => {
    await CHANGES['Move a dose'].arrange();
    const { app } = await launch();
    const trouble = interfere('closes after', 2);
    await run(() => CHANGES['Move a dose'].act(app));
    trouble.repair();
    await closeApp();
    const doses = rowsOf(await state(), LOG(TODAY));
    expect(doses.map((row) => row.id)).toEqual(['hand', 'mine']);
    await put(LOG(TODAY), doses.map((row) => (row.id === 'mine' ? { ...row, notes: 'edited since' } : row)));
    const now = await state();
    await launch();
    expect(await state()).toEqual(now);
  });

  it('does not start a second Journey beside one that is active now', async () => {
    const change = CHANGES['Start a Journey'];
    await change.arrange();
    const { app } = await launch();
    const trouble = interfere('closes after', 2);
    await run(() => change.act(app));
    trouble.repair();
    await closeApp();
    await put(KEYS.journeys, [{ ...journey, id: 'newer', createdAt: new Date(Date.now() + 1000).toISOString() }]);
    const now = await state();
    expect(now.notes).toHaveLength(1);
    await launch();
    expect(await state()).toEqual(now);
  });

  it('never deletes an image that a photo VITA cannot read may use', async () => {
    const change = CHANGES['Add a photo'];
    await change.arrange();
    const { app } = await launch();
    const trouble = interfere('closes after', 2);
    await run(() => change.act(app));
    trouble.repair();
    await closeApp();
    const file = [...copiedPhotos].find((name) => name !== 'j1/p1.jpg')!;
    await add(KEYS.photos, { file });
    await launch();
    expect(copiedPhotos).toContain(file);
  });
});

describe('a damaged note', () => {
  const damage: [string, (text: string) => string][] = [
    ['cut short', (text) => text.slice(0, 40)],
    ['empty', () => 'null'],
    ['from a newer version', (text) => JSON.stringify({ ...JSON.parse(text), v: 2 })],
    ['of an unknown kind', (text) => JSON.stringify({ ...JSON.parse(text), kind: 'erasing' })],
    ['naming another dose', (text) => text.replace('"id":"mine"', '"id":"hand-earlier"')],
    ['whose answer is another routine’s', (text) => text.replace(`"id":"rds-${setup.id}-${EARLIER}","setupId":"${setup.id}"`, `"id":"x","setupId":"${other.id}"`)],
  ];
  it.each(damage)('%s changes nothing, is kept, is mentioned once, and stops nothing', async (_what, change) => {
    await halfCleared();
    const key = `${NOTES}peptides:mine`;
    const text = change((await raw(key))!);
    expect(text).not.toBe(await raw(key));
    await AsyncStorage.setItem(key, text);
    const { rows } = await state();
    const said: string[] = [];
    const stop = onSettled((message) => said.push(message));
    const { app } = await launch();
    const aside = 'vita:v1:unfinished-damaged:peptides:mine';
    const now = Object.fromEntries((await save()).pairs);
    expect(now[aside]).toBe(text);
    expect(now[key]).toBeUndefined();
    for (const [name, list] of Object.entries(rows)) expect(JSON.parse(now[name]).map((row: Row) => row.id).sort()).toEqual(list.map((row) => row.id));
    expect(said).toEqual([expect.stringContaining('left your records as they are')]);
    expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).not.toBeNull();
    await closeApp();
    await launch();
    expect(said).toHaveLength(1);
    stop();
  });
});

describe('with Backup & Restore', () => {
  const device = async (files: ReturnType<typeof memoryFiles>, uri: string) => {
    expect(await restoreBackup(files, await checkBackup(files, uri))).toBe('restored');
  };
  afterEach(resetRestoreState);

  it('a backup made while a change is half finished restores as a whole and is then put right', async () => {
    await halfCleared();
    const files = memoryFiles();
    const made = await createBackup(files, '1.0.0');
    expect(made.summary.settings).toBe(0);
    await AsyncStorage.clear();
    await device(files, made.uri);
    await launch();
    const now = await state();
    expect(now.notes).toEqual([]);
    expect(rowsOf(now, ANSWER(EARLIER)).find((row) => row.setupId === setup.id)).toEqual(answer(EARLIER, 'taken', 'mine'));
    expect(rowsOf(now, LOG(EARLIER)).find((row) => row.id === 'mine')).toEqual(dose('mine', EARLIER));
  });

  it('a note never acts on records a restore has replaced, even in the same session', async () => {
    await answered();
    const files = memoryFiles();
    const made = await createBackup(files, '1.0.0');
    const inBackup = await state();
    const { app } = await launch();
    const trouble = interfere('closes after', 2);
    await run(() => app().peptides.clearRoutineDay(setup.id, EARLIER));
    trouble.repair();
    // What it remembers is not forgotten here: only the restore may do that.
    expect((await state()).notes).toHaveLength(1);
    await quit();
    await device(files, made.uri);
    await launch();
    expect(await state()).toEqual(inBackup);
  });
});

it('says what was put right, once', async () => {
  await halfCleared();
  const said: string[] = [];
  await launch();
  // It waits until something can show it.
  const stop = onSettled((message) => said.push(message));
  await closeApp();
  await launch();
  expect(said).toEqual([expect.stringMatching(/^Clearing .* didn't finish last time\. Nothing was removed/)]);
  stop();
});
