/**
 * Phase 2.2, Codex's D1–D6: what an unfinished change's note may not do.
 *
 * A note, a file name or an id alone never authorizes changing a record or
 * deleting a file. When what is stored does not prove whose it is, everything
 * stays, the note included, and nothing unsafe can be added beside it.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
/** While set, the next ids of that kind. */
const mockNextIds: Record<string, string[]> = {};
jest.mock('../lib/daily/ids', () => {
  const real = jest.requireActual('../lib/daily/ids');
  return { ...real, newId: (prefix: string) => mockNextIds[prefix]?.shift() ?? real.newId(prefix) };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import { checkBackup, createBackup, restoreBackup } from '../lib/backup';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { FileTakenError } from '../lib/journey/photos/fileStore';
import { createPeptideSetup } from '../lib/peptides';
import { memoryFiles, resetRestoreState } from './backupHarness';
import { breakStorage, closeApp, interfere, launch, photoFileStore, put, raw, repairStorage, stored, type App } from './safetyHarness';

const TODAY = todayLogDate();
const EARLIER = shiftLogDate(TODAY, -3);
const NOTES = 'vita:v1:unfinished:';
const LOG = (day: string) => `vita:v1:peptides:log:${day}`;
const ANSWER = (day: string) => `vita:v1:peptides:routine:log:${day}`;
const WEIGHT = 'vita:v1:journey:weight';
const JOURNEYS = 'vita:v1:journey:journeys';
const PHOTOS = 'vita:v1:journey:photos';
const SETUPS = 'vita:v1:peptides:setups';
const DEFINITIONS = 'vita:v1:peptides:customdefs';
const at = (day: string) => new Date(`${day}T00:00:30`).toISOString();
const STAMP = at(EARLIER);

const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');
const other = createPeptideSetup('catalog:tirzepatide', { schedule: { kind: 'daily' } }, new Date(), 'active');
const dose = (id: string, day: string, setupId = setup.id) => ({
  id, setupId, definitionId: 'catalog:semaglutide', logDate: day, loggedAt: at(day),
  amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 }, createdAt: STAMP, updatedAt: STAMP, later: `kept-${id}`,
});
const answer = (day: string, linkedLogId: string, setupId = setup.id) => ({
  id: `rds-${setupId}-${day}`, setupId, logDate: day, state: 'taken', linkedLogId, createdAt: STAMP, updatedAt: STAMP, later: `kept-${day}`,
});
const draft = (day: string) => ({ authoredAmount: 2, authoredUnit: 'mg' as const, loggedAt: at(day) });

/** The image files on the phone, with their contents. */
const images = new Map<string, string>();
const realFiles = { ...photoFileStore };
let source = 'new image';

const run = async <T,>(task: () => Promise<T>): Promise<T> => {
  let result!: T;
  await act(async () => void (result = await task()));
  return result;
};
/** Runs `change`, closing the app just after its `k`th write or file change. */
async function closedAfter(k: number, change: (app: () => App) => Promise<unknown>) {
  const { app } = await launch();
  const trouble = interfere('closes after', k);
  await run(() => change(app));
  trouble.repair();
  expect(trouble.reached()).toBe(true);
  await closeApp();
}
const everything = async () => {
  const keys = [...(await AsyncStorage.getAllKeys())].sort();
  return Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await raw(key)] as const)));
};
const noteKeys = async () => (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(NOTES));
const onlyNote = async () => {
  const keys = await noteKeys();
  expect(keys).toHaveLength(1);
  return keys[0];
};
const holding = async (text: string) => Object.values(await everything()).filter((value) => value === text).length;
/** Everything goes into a backup, the phone is wiped, and the backup is restored. */
async function throughBackup() {
  const files = memoryFiles();
  for (const [file, bytes] of images) {
    const folder = files.folders.get('photos') ?? new Map<string, string>();
    files.folders.set('photos', folder.set(file, Buffer.from(bytes).toString('base64')));
  }
  const { uri } = await createBackup(files, '1.0.0');
  await AsyncStorage.clear();
  expect(await restoreBackup(files, await checkBackup(files, uri))).toBe('restored');
  await closeApp();
}
const HOWEVER = [
  ['directly', async () => undefined],
  ['through a backup', throughBackup],
] as const;

beforeEach(async () => {
  await closeApp();
  await AsyncStorage.clear();
  images.clear();
  source = 'new image';
  Object.keys(mockNextIds).forEach((prefix) => delete mockNextIds[prefix]);
  Object.assign(photoFileStore, {
    exists: async (file: string) => images.has(file),
    copyIn: async (_from: string, file: string) => void images.set(file, source),
    remove: async (file: string) => void images.delete(file),
    fingerprintOf: async (uri: string) => {
      const image = uri.startsWith('file:///tmp/') ? source : images.get(uri.replace('file://', ''));
      if (image === undefined) throw new Error('no such file');
      return `sha-${image}`;
    },
  });
});
afterEach(async () => {
  repairStorage();
  await closeApp();
  resetRestoreState();
});
afterAll(() => void Object.assign(photoFileStore, realFiles));

/* ── D1 ──────────────────────────────────────────────────────────────── */

describe('D1: a damaged note about a dose', () => {
  const routines = () => put(SETUPS, [setup, other]);
  const recorded = async () => {
    await routines();
    await put(LOG(TODAY), [dose('mine', TODAY)]);
    await put(ANSWER(TODAY), [answer(TODAY, 'mine')]);
  };
  const halfway: [string, () => Promise<void>][] = [
    ['Taken', async () => {
      await routines();
      await closedAfter(2, (app) => app().peptides.markTaken(setup.id, draft(TODAY)));
    }],
    ['Clear', async () => {
      await recorded();
      await closedAfter(2, (app) => app().peptides.clearRoutineDay(setup.id, TODAY));
    }],
    ['Undo of a clear', async () => {
      await recorded();
      const { app } = await launch();
      const undo = (await run(() => app().peptides.clearRoutineDay(setup.id, TODAY)))!;
      const trouble = interfere('closes after', 2);
      await run(() => app().peptides.restoreRoutineDay(undo.status, undo.log));
      trouble.repair();
      await closeApp();
    }],
  ];
  const cases = halfway.flatMap(([name, arrange]) => HOWEVER.map(([way, travel]) => [name, way, arrange, travel] as const));

  it.each(cases)('left by %s, reopened %s, never lets the day be recorded twice', async (_name, _way, arrange, travel) => {
    await arrange();
    const key = await onlyNote();
    const damaged = (await raw(key))!.slice(0, 30);
    await put(key, damaged);
    const before = await stored(LOG(TODAY));
    expect(before).toHaveLength(1);
    await travel();
    for (let restart = 0; restart < 3; restart += 1) {
      const { app } = await launch();
      expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).toBeNull();
      expect(app().peptides.lastFailure()).toContain('Nothing was changed');
      expect(app().peptides.isAnswerUnknown(setup.id, TODAY)).toBe(true);
      const { unknown } = await app().peptides.readHistory(TODAY, TODAY);
      expect(unknown.days.get(TODAY)).toEqual(new Set([setup.id]));
      expect(await run(() => app().peptides.markSkipped(setup.id, TODAY))).toBe(false);
      expect(await stored(LOG(TODAY))).toEqual(before);
      expect(await raw(ANSWER(TODAY))).toBeNull();
      expect(await holding(damaged)).toBe(1);
      await closeApp();
    }

    // Another routine, the same day, and this one on another day, are not affected.
    const { app } = await launch();
    expect(app().peptides.isAnswerUnknown(other.id, TODAY)).toBe(false);
    expect(await run(() => app().peptides.markTaken(other.id, draft(TODAY)))).not.toBeNull();
    expect(await run(() => app().peptides.markTaken(setup.id, draft(EARLIER)))).not.toBeNull();

    // Deleting the dose is the person's own answer to what it was.
    expect(await run(() => app().peptides.deleteLog(before[0].id))).toBe(true);
    expect(app().peptides.isAnswerUnknown(setup.id, TODAY)).toBe(false);
    expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).not.toBeNull();
    expect((await stored(LOG(TODAY))).filter((row) => (row as unknown as { setupId: string }).setupId === setup.id)).toHaveLength(1);
    expect(await holding(damaged)).toBe(1);

    // Nor does that make VITA doubt any other dose, then or later.
    await run(() => app().peptides.addLog(setup.id, draft(shiftLogDate(TODAY, -5))));
    for (let restart = 0; restart < 2; restart += 1) {
      await closeApp();
      const next = await launch();
      expect(next.app().peptides.unknownAnswers.days.size).toBe(0);
    }
    expect(await holding(damaged)).toBe(1);
  });

  it('keeps the day restricted when the app closes at any point of finding it', async () => {
    let interruptions = 0;
    for (const how of ['closes before', 'closes after'] as const) {
      for (let k = 1; ; k += 1) {
        await AsyncStorage.clear();
        await halfway[0][1]();
        const key = await onlyNote();
        const damaged = (await raw(key))!.slice(0, 30);
        await put(key, damaged);
        const trouble = interfere(how, k);
        await launch();
        const reached = trouble.reached();
        await closeApp();
        trouble.repair();
        const { app } = await launch();
        expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).toBeNull();
        expect(await stored(LOG(TODAY))).toHaveLength(1);
        expect(await holding(damaged)).toBe(1);
        await closeApp();
        if (!reached) break;
        interruptions += 1;
      }
    }
    expect(interruptions).toBeGreaterThanOrEqual(4);
  });

  it('restricts nothing when the day is complete', async () => {
    await recorded();
    await put(`${NOTES}peptides:mine`, '{"v":1,"kind":"clea');
    const { app } = await launch();
    expect(app().peptides.isAnswerUnknown(setup.id, TODAY)).toBe(false);
    expect(await run(() => app().peptides.clearRoutineDay(setup.id, TODAY))).not.toBeNull();
    expect(await raw(LOG(TODAY))).toBeNull();
  });

  it('never ties a dose logged by hand to the day because it looks the same', async () => {
    await halfway[0][1]();
    const key = await onlyNote();
    await put(key, (await raw(key))!.slice(0, 30));
    await put(LOG(EARLIER), [dose('hand', EARLIER)]);
    const { app } = await launch();
    const entry = await run(() => app().peptides.markTaken(setup.id, draft(EARLIER)));
    expect(entry).not.toBeNull();
    expect(entry!.id).not.toBe('hand');
    expect((await stored(LOG(EARLIER))).find((row) => row.id === 'hand')).toEqual(dose('hand', EARLIER));
  });

  it('that names no stored dose restricts only days with a dose it could mean', async () => {
    await routines();
    await put(LOG(TODAY), [dose('loose', TODAY)]);
    await put(`${NOTES}peptides:nobody`, '{"v":1,');
    for (let restart = 0; restart < 2; restart += 1) {
      const { app } = await launch();
      expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).toBeNull();
      expect(app().peptides.isAnswerUnknown(setup.id, TODAY)).toBe(true);
      expect(await stored(LOG(TODAY))).toHaveLength(1);
      await closeApp();
    }
    const { app } = await launch();
    expect(await run(() => app().peptides.markTaken(other.id, draft(TODAY)))).not.toBeNull();
    expect(await run(() => app().peptides.markTaken(setup.id, draft(EARLIER)))).not.toBeNull();
  });

  it('about a move leaves both copies, and answers neither day', async () => {
    await routines();
    await put(LOG(EARLIER), [dose('mine', EARLIER)]);
    await closedAfter(2, (app) => app().peptides.updateLog('mine', draft(TODAY)));
    await put(await onlyNote(), 'null');
    const before = [await raw(LOG(EARLIER)), await raw(LOG(TODAY))];
    for (let restart = 0; restart < 2; restart += 1) {
      const { app } = await launch();
      for (const day of [EARLIER, TODAY]) expect(await run(() => app().peptides.markTaken(setup.id, draft(day)))).toBeNull();
      expect([await raw(LOG(EARLIER)), await raw(LOG(TODAY))]).toEqual(before);
      await closeApp();
    }
  });

  it('is never written over or deleted while it could not be set aside', async () => {
    await recorded();
    const key = `${NOTES}peptides:mine`;
    await put(key, '{"v":2}');
    const repair = breakStorage('setItem', (name) => name.startsWith('vita:v1:unfinished-damaged:'));
    const { app } = await launch();
    expect(await run(() => app().peptides.clearRoutineDay(setup.id, TODAY))).toBeNull();
    expect(await raw(key)).toBe('{"v":2}');
    expect(await stored(LOG(TODAY))).toHaveLength(1);
    repair();
    await closeApp();
    const next = await launch();
    expect(await run(() => next.app().peptides.clearRoutineDay(setup.id, TODAY))).not.toBeNull();
    expect(await holding('{"v":2}')).toBe(1);
  });

  it('never replaces an earlier damaged one about the same dose', async () => {
    await halfway[0][1]();
    const key = await onlyNote();
    await put(key, '{"first');
    await launch();
    await closeApp();
    await put(key, '{"second');
    const { app } = await launch();
    expect([await holding('{"first'), await holding('{"second')]).toEqual([1, 1]);
    expect(await run(() => app().peptides.markTaken(setup.id, draft(TODAY)))).toBeNull();
  });
});

/* ── D2 ──────────────────────────────────────────────────────────────── */

describe('D2: a note about starting a Journey that does not fit', () => {
  const legacy = { id: 'legacy', loggedAt: STAMP, weightKg: 80, enteredUnit: 'kg', later: 'kept' };
  const start = (app: () => App, name = 'Next') =>
    app().journeys.startJourney({ name, plannedEndDate: shiftLogDate(TODAY, 30), startingWeight: 180, unit: 'lb' });
  type Weigh = { id: string; weightKg: number; journeyId?: string };
  const conflicts: [string, () => Promise<void>][] = [
    ['names a weigh-in from before Journeys', async () => {
      const key = await onlyNote();
      const note = JSON.parse((await raw(key))!);
      await put(key, { ...note, first: { ...note.first, id: 'legacy' } });
    }],
    ['has a weigh-in that was changed since', async () => {
      const rows = (await stored(WEIGHT)) as Weigh[];
      await put(WEIGHT, rows.map((row) => (row.journeyId ? { ...row, weightKg: 70 } : row)));
    }],
    ['has a weigh-in with a newer unknown field', async () => {
      const rows = (await stored(WEIGHT)) as Weigh[];
      await put(WEIGHT, rows.map((row) => (row.journeyId ? { ...row, later: 'newer' } : row)));
    }],
    ['names a weigh-in that is not there', async () => {
      const key = await onlyNote();
      const note = JSON.parse((await raw(key))!);
      await put(key, { ...note, first: { ...note.first, id: 'nowhere' } });
    }],
  ];
  const cases = conflicts.flatMap(([name, change]) => HOWEVER.map(([way, travel]) => [name, way, change, travel] as const));

  it.each(cases)('and %s, reopened %s, removes no weigh-in and is kept', async (_name, _way, change, travel) => {
    await put(WEIGHT, [legacy]);
    await closedAfter(2, start);
    await change();
    const key = await onlyNote();
    const note = await raw(key);
    const before = await stored(WEIGHT);
    expect(before).toHaveLength(2);
    await travel();
    const { app } = await launch();
    expect(await run(() => start(app))).not.toBeNull();
    const after = await stored(WEIGHT);
    expect(after).toHaveLength(3);
    for (const row of before) expect(after).toContainEqual(row);
    expect(await stored(JOURNEYS)).toHaveLength(1);
    expect(await raw(key)).toBe(note);
    await closeApp();
    await launch();
    expect(await stored(WEIGHT)).toEqual(after);
  });

  it('is checked again when the weigh-in is replaced, not only at launch', async () => {
    await put(WEIGHT, [legacy]);
    await closedAfter(2, start);
    // Settling fails, so the weigh-in stays as something to replace.
    const repair = breakStorage('setItem', (key) => key === JOURNEYS);
    const { app } = await launch();
    repair();
    const rows = (await stored(WEIGHT)) as Weigh[];
    const changed = rows.map((row) => (row.journeyId ? { ...row, weightKg: 70 } : row));
    await put(WEIGHT, changed);
    await run(() => start(app));
    for (const row of changed) expect(await stored(WEIGHT)).toContainEqual(row);
  });
});

/* ── D3 ──────────────────────────────────────────────────────────────── */

describe('D3: a photo whose file name is taken', () => {
  const journey = {
    id: 'j1', name: 'Chapter', startDate: shiftLogDate(TODAY, -10), plannedEndDate: shiftLogDate(TODAY, 20), status: 'active',
    createdAt: at(shiftLogDate(TODAY, -10)),
  };
  const photo = (id: string, file = `j1/${id}.jpg`) => ({ id, journeyId: 'j1', file, takenAt: STAMP, createdAt: STAMP, later: 'kept' });
  const add = (app: () => App) => app().photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///tmp/x.jpg', takenAt: new Date() });
  const existing: [string, object[]][] = [
    ['its own photo', [photo('p1')]],
    ['another photo', [photo('p9', 'j1/p1.jpg')]],
    ['no photo', []],
    ['a photo VITA cannot read', [{ file: 'j1/p1.jpg' }]],
  ];
  const copies: [string, (file: string) => Promise<void>][] = [
    ['refuses', async () => { throw new Error('destination exists'); }],
    ['overwrites', async (file) => void images.set(file, source)],
    ['overwrites and reports failure', async (file) => { images.set(file, source); throw new Error('unknown'); }],
  ];
  const cases = existing.flatMap(([whose, rows]) => copies.map(([what, copy]) => [whose, what, rows, copy] as const));

  it.each(cases)('by %s, on a phone that %s, keeps that image exactly', async (_whose, _what, rows, copy) => {
    await put(JOURNEYS, [journey]);
    await put(PHOTOS, rows);
    images.set('j1/p1.jpg', 'original image');
    photoFileStore.copyIn = async (_from: string, file: string) => void (await copy(file));
    mockNextIds.photo = ['p1'];
    const { app } = await launch();
    expect(await run(() => add(app))).toBeNull();
    expect([...images]).toEqual([['j1/p1.jpg', 'original image']]);
    expect(await stored(PHOTOS)).toEqual(rows);
    expect(await noteKeys()).toEqual([]);
    await closeApp();
    await launch();
    expect([...images]).toEqual([['j1/p1.jpg', 'original image']]);
    // And the next one, with a name of its own, is added.
    photoFileStore.copyIn = async (_from, file) => void images.set(file, source);
    await closeApp();
    const next = await launch();
    expect(await run(() => add(next.app))).not.toBeNull();
    expect(images.get('j1/p1.jpg')).toBe('original image');
    expect(images.size).toBe(2);
  });

  it('is kept when it appears only as the copy begins', async () => {
    await put(JOURNEYS, [journey]);
    photoFileStore.copyIn = async (_from, file) => {
      images.set(file, 'someone else’s');
      throw new FileTakenError();
    };
    const { app } = await launch();
    expect(await run(() => add(app))).toBeNull();
    expect([...images.values()]).toEqual(['someone else’s']);
    expect(await noteKeys()).toEqual([]);
  });

  it('is refused when whether it is taken cannot be told', async () => {
    await put(JOURNEYS, [journey]);
    images.set('j1/p1.jpg', 'original image');
    mockNextIds.photo = ['p1'];
    const { app } = await launch();
    photoFileStore.exists = async () => { throw new Error('unknown'); };
    expect(await run(() => add(app))).toBeNull();
    expect(images.get('j1/p1.jpg')).toBe('original image');
  });

  it('is still cleaned up when the copy it made itself reported failure', async () => {
    await put(JOURNEYS, [journey]);
    photoFileStore.copyIn = async (_from, file) => { images.set(file, source); throw new Error('unknown'); };
    const { app } = await launch();
    expect(await run(() => add(app))).toBeNull();
    expect(images.size).toBe(0);
    expect(await noteKeys()).toEqual([]);
  });

  it.each([['says nothing about the place', {}], ['says only that the place was free', { placeWasFree: true }]])(
    'is not deleted at launch by an earlier version’s note that %s',
    async (_what, more) => {
      await put(JOURNEYS, [journey]);
      images.set('j1/p1.jpg', 'original image');
      await put(`${NOTES}photos:p1`, { v: 1, kind: 'adding', photo: photo('p1'), ...more });
      const before = await everything();
      for (let restart = 0; restart < 3; restart += 1) {
        await launch();
        expect([...images]).toEqual([['j1/p1.jpg', 'original image']]);
        expect(await everything()).toEqual(before);
        await closeApp();
      }
    },
  );

  /* ── D3-A ── */

  describe('D3-A: a copy whose cleanup reported failure', () => {
    const addType = (app: () => App, mimeType: string) =>
      app().photos.addPhoto({ journeyId: 'j1', sourceUri: 'file:///tmp/x', mimeType, takenAt: new Date() });
    /** Copying p1.jpg works but reports failure, and so does deleting it again. */
    async function leaveCleanup(goes: boolean) {
      await put(JOURNEYS, [journey]);
      const { copyIn, remove } = photoFileStore;
      photoFileStore.copyIn = async (_from, file) => { images.set(file, source); throw new Error('unknown'); };
      photoFileStore.remove = async (file) => { if (goes) images.delete(file); throw new Error('unknown'); };
      mockNextIds.photo = ['p1'];
      const { app } = await launch();
      expect(await run(() => add(app))).toBeNull();
      expect(app().photos.lastFailure()).toContain('keep trying to delete');
      expect(images.size).toBe(goes ? 0 : 1);
      expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
      Object.assign(photoFileStore, { copyIn, remove });
      return app;
    }
    /** Everything that gives a deferred cleanup its chance, then two restarts. */
    async function staysExactly(app: () => App, saved: NonNullable<Awaited<ReturnType<typeof add>>>, bytes: string) {
      const rows = await stored(PHOTOS);
      expect(rows).toEqual([saved]);
      const kept = async () => {
        expect([...images]).toEqual([[saved.file, bytes]]);
        expect(await stored(PHOTOS)).toEqual(rows);
        expect(await noteKeys()).toEqual([]);
      };
      await kept();
      await run(() => app().photos.reload());
      await kept();
      await run(() => app().photos.updateTakenAt(saved.id, new Date(saved.takenAt)));
      await kept();
      for (let restart = 0; restart < 2; restart += 1) {
        await closeApp();
        await launch();
        await kept();
      }
    }
    const goes: [string, boolean][] = [['went', true], ['stayed', false]];
    const next: [string, string, string][] = [
      ['the same file name', 'p1', 'image/jpeg'],
      ['the same id and another type', 'p1', 'image/png'],
      ['another file name', 'p2', 'image/jpeg'],
    ];
    const bytes: [string, string][] = [['another image', 'second image'], ['the same image again', 'new image']];
    const cases = goes.flatMap(([what, gone]) => next.flatMap(([name, id, type]) => bytes.map(([which, image]) => [what, name, which, gone, id, type, image] as const)));

    it.each(cases)('that %s never touches a photo added next under %s: %s', async (_a, _b, _c, gone, id, type, image) => {
      const app = await leaveCleanup(gone);
      source = image;
      mockNextIds.photo = [id];
      const saved = (await run(() => addType(app, type)))!;
      expect(saved.file).toBe(`j1/${id}.${type === 'image/png' ? 'png' : 'jpg'}`);
      await staysExactly(app, saved, image);
    });

    it.each(next)('keeps its responsibility, and its name, while VITA cannot check: %s', async (_name, id, type) => {
      const app = await leaveCleanup(false);
      const note = await raw(`${NOTES}photos:p1`);
      const { exists } = photoFileStore;
      photoFileStore.exists = async (file) => { if (file === 'j1/p1.jpg') throw new Error('unknown'); return images.has(file); };
      source = 'second image';
      mockNextIds.photo = [id];
      const saved = await run(() => addType(app, type));
      expect(saved === null).toBe(id === 'p1');
      expect(await raw(`${NOTES}photos:p1`)).toBe(note);
      expect(images.get('j1/p1.jpg')).toBe('new image');
      photoFileStore.exists = exists;
      await run(() => app().photos.reload());
      expect([...images]).toEqual(saved ? [['j1/p2.jpg', 'second image']] : []);
      expect(await noteKeys()).toEqual([]);
    });

    it('leaves an image alone that took its place, on this and every later launch', async () => {
      const app = await leaveCleanup(true);
      images.set('j1/p1.jpg', 'someone else’s');
      await run(() => app().photos.reload());
      for (let restart = 0; restart < 3; restart += 1) {
        expect([...images]).toEqual([['j1/p1.jpg', 'someone else’s']]);
        expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
        await closeApp();
        await launch();
      }
    });

    it.each([
      ['a photo', photo('p9', 'j1/p1.jpg')],
      ['a photo with its id and another image', photo('p1', 'j1/p1.png')],
      ['a record VITA cannot read', { file: 'j1/p1.jpg' }],
    ])(
      'leaves its own image alone, and remembers it, once %s may mean it',
      async (_who, row) => {
        const app = await leaveCleanup(false);
        await put(PHOTOS, [row]);
        await run(() => app().photos.reload());
        await closeApp();
        await launch();
        expect([...images]).toEqual([['j1/p1.jpg', 'new image']]);
        expect(await stored(PHOTOS)).toEqual([row]);
        expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
      },
    );
  });

  /* ── D3-B ── */

  describe('D3-B: an image that appears just before the copy, and a note that cannot be deleted', () => {
    const collisions: [string, () => Error][] = [
      ['is refused', () => new FileTakenError()],
      ['fails without saying why', () => new Error('unknown')],
    ];
    const broken: [string, ('removeItem' | 'setItem')[]][] = [['deleted', ['removeItem']], ['deleted or changed', ['removeItem', 'setItem']]];
    const cases = collisions.flatMap(([how, error]) =>
      broken.flatMap(([what, methods]) => HOWEVER.map(([way, travel]) => [how, what, way, error, methods, travel] as const)),
    );

    it.each(cases)('is kept when the copy %s and the note cannot be %s, reopened %s', async (_a, _b, _c, error, methods, travel) => {
      await put(JOURNEYS, [journey]);
      await put(PHOTOS, [photo('p0')]);
      images.set('j1/p0.jpg', 'earlier photo');
      mockNextIds.photo = ['p1'];
      const { copyIn } = photoFileStore;
      photoFileStore.copyIn = async (_from, file) => {
        images.set(file, 'someone else’s');
        for (const method of methods) breakStorage(method, (key) => key.startsWith(NOTES));
        throw error();
      };
      const { app } = await launch();
      expect(await run(() => add(app))).toBeNull();
      const kept = [['j1/p0.jpg', 'earlier photo'], ['j1/p1.jpg', 'someone else’s']];
      expect([...images]).toEqual(kept);
      expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
      await closeApp();
      repairStorage();
      photoFileStore.copyIn = copyIn;
      await travel();
      for (let restart = 0; restart < 3; restart += 1) {
        await launch();
        expect([...images]).toEqual(kept);
        expect(await stored(PHOTOS)).toEqual([photo('p0')]);
        // What VITA cannot decide, it remembers.
        expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
        await closeApp();
      }
      // Nor does it stop the next photo.
      const last = await launch();
      expect(await run(() => add(last.app))).not.toBeNull();
      expect(images.get('j1/p1.jpg')).toBe('someone else’s');
      expect(images.size).toBe(3);
    });

    it('is kept even if it is the very same image, when the copy was refused', async () => {
      await put(JOURNEYS, [journey]);
      photoFileStore.copyIn = async (_from, file) => {
        images.set(file, source);
        breakStorage('removeItem', (key) => key.startsWith(NOTES));
        throw new FileTakenError();
      };
      const { app } = await launch();
      expect(await run(() => add(app))).toBeNull();
      await closeApp();
      repairStorage();
      await launch();
      expect([...images.values()]).toEqual(['new image']);
    });
  });

  it.each(HOWEVER)('left by the app closing after its own copy is still cleaned up, reopened %s', async (_way, travel) => {
    await put(JOURNEYS, [journey]);
    await closedAfter(2, add);
    expect([...images.values()]).toEqual(['new image']);
    await travel();
    await launch();
    expect(images.size).toBe(0);
    expect(await noteKeys()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['only part of the copy', () => images.set('j1/p1.jpg', 'new im')],
    ['contents VITA cannot read', () => { photoFileStore.fingerprintOf = async () => { throw new Error('unreadable'); }; }],
  ])('is kept, and remembered, when what is there is %s', async (_what, change) => {
    await put(JOURNEYS, [journey]);
    mockNextIds.photo = ['p1'];
    await closedAfter(2, add);
    change();
    const before = [...images];
    for (let restart = 0; restart < 3; restart += 1) {
      await launch();
      expect([...images]).toEqual(before);
      expect(await onlyNote()).toBe(`${NOTES}photos:p1`);
      await closeApp();
    }
  });

  it('can still be added when the picked image cannot be read twice', async () => {
    await put(JOURNEYS, [journey]);
    photoFileStore.fingerprintOf = async () => { throw new Error('unreadable'); };
    const { app } = await launch();
    expect(await run(() => add(app))).not.toBeNull();
    expect(images.size).toBe(1);
    expect(await noteKeys()).toEqual([]);
  });

  /* ── D6 ── */

  describe('D6: a deletion whose outcome cannot be told', () => {
    const remove = (app: () => App) => app().photos.removePhoto('p1');
    beforeEach(async () => {
      await put(JOURNEYS, [journey]);
      await put(PHOTOS, [photo('p1'), photo('p2')]);
      images.set('j1/p1.jpg', 'one').set('j1/p2.jpg', 'two');
    });

    it.each([['did', true], ['did not', false]])('keeps its note and says so, when the image %s go', async (_what, goes) => {
      const { exists } = photoFileStore;
      const working = photoFileStore.remove;
      photoFileStore.remove = async (file) => {
        if (goes) images.delete(file);
        throw new Error('unknown');
      };
      photoFileStore.exists = async () => { throw new Error('unknown'); };
      const { app } = await launch();
      expect(await run(() => remove(app))).toBe(false);
      expect(app().photos.lastFailure()).toContain("can't tell");
      expect(app().photos.lastFailure()).not.toContain('nothing was removed');
      expect(await stored(PHOTOS)).toEqual([photo('p1'), photo('p2')]);
      await onlyNote();

      // Still unknown at the next launch: still kept.
      await closeApp();
      await launch();
      expect(await stored(PHOTOS)).toHaveLength(2);
      await onlyNote();
      await closeApp();

      photoFileStore.exists = exists;
      photoFileStore.remove = working;
      const last = await launch();
      expect(await noteKeys()).toEqual([]);
      expect(await stored(PHOTOS)).toEqual(goes ? [photo('p2')] : [photo('p1'), photo('p2')]);
      expect([...images]).toEqual(goes ? [['j1/p2.jpg', 'two']] : [['j1/p1.jpg', 'one'], ['j1/p2.jpg', 'two']]);
      if (!goes) expect(await run(() => remove(last.app))).toBe(true);
      expect(images.get('j1/p2.jpg')).toBe('two');
    });

    it('can be tried again without restarting', async () => {
      const { exists, remove: working } = photoFileStore;
      photoFileStore.remove = async (file) => { images.delete(file); throw new Error('unknown'); };
      photoFileStore.exists = async () => { throw new Error('unknown'); };
      const { app } = await launch();
      expect(await run(() => remove(app))).toBe(false);
      Object.assign(photoFileStore, { exists, remove: working });
      expect(await run(() => remove(app))).toBe(true);
      expect(await stored(PHOTOS)).toEqual([photo('p2')]);
      expect(await noteKeys()).toEqual([]);
    });

    it('says nothing was removed only when the image is seen to be there', async () => {
      photoFileStore.remove = async () => { throw new Error('locked'); };
      const { app } = await launch();
      expect(await run(() => remove(app))).toBe(false);
      expect(app().photos.lastFailure()).toContain('nothing was removed');
      expect(await noteKeys()).toEqual([]);
    });

    it('never removes a record changed since, unknown fields included', async () => {
      await closedAfter(2, remove);
      const changed = [{ ...photo('p1'), later: 'newer' }, photo('p2')];
      await put(PHOTOS, changed);
      await launch();
      expect(await stored(PHOTOS)).toEqual(changed);
      await onlyNote();
    });
  });
});

/* ── D4 ──────────────────────────────────────────────────────────────── */

describe('D4: a custom peptide left without its routine', () => {
  const define = (app: () => App, name = 'My blend') => app().peptides.createCustomDefinition(name);
  const make = async (app: () => App, name = 'My blend') => {
    const definition = await define(app, name);
    return definition && app().peptides.addToRoutine(definition.id);
  };
  const left = async () => {
    const { app } = await launch();
    await run(() => define(app));
    await closeApp();
    return (await stored(DEFINITIONS))[0];
  };
  const reusedOnce = async (original: { id: string }) => {
    expect((await stored(DEFINITIONS)).filter((row) => (row as unknown as { name: string }).name === 'My blend')).toEqual([original]);
    const setups = (await stored(SETUPS)) as unknown as { definitionId: string }[];
    expect(setups.filter((row) => row.definitionId === original.id)).toHaveLength(1);
  };

  it.each([
    ['definitions', DEFINITIONS],
    ['routines', SETUPS],
    ['note', `${NOTES}custom-peptide:`],
  ])('is used again after its %s could not be read at launch', async (_what, key) => {
    const original = await left();
    breakStorage('getItem', (name) => name.startsWith(key), 1);
    const { app } = await launch();
    expect(await run(() => make(app))).not.toBeNull();
    await reusedOnce(original);
    expect(await noteKeys()).toEqual([]);
  });

  it('is not added again while that still cannot be read', async () => {
    const original = await left();
    const repair = breakStorage('getItem', (name) => name === SETUPS);
    const { app } = await launch();
    expect(await run(() => define(app))).toBeNull();
    expect(await stored(DEFINITIONS)).toEqual([original]);
    repair();
    expect(await run(() => make(app))).not.toBeNull();
    await reusedOnce(original);
  });

  it.each([['fails', true], ['works', false]])('is used again after adding a different one %s', async (_what, fails) => {
    const original = await left();
    const { app } = await launch();
    const repair = fails ? breakStorage('setItem', (key) => key === DEFINITIONS) : () => undefined;
    await run(() => make(app, 'Another'));
    repair();
    await closeApp();
    const next = await launch();
    expect(await run(() => make(next.app))).not.toBeNull();
    await reusedOnce(original);
    expect(await stored(DEFINITIONS)).toHaveLength(fails ? 1 : 2);
    expect(await noteKeys()).toEqual([]);
  });

  it('is kept apart from others left at the same time', async () => {
    const { app } = await launch();
    await run(() => Promise.all([define(app, 'One'), define(app, 'Two'), define(app, 'One')]));
    await closeApp();
    const before = await stored(DEFINITIONS);
    expect(before).toHaveLength(2);
    const next = await launch();
    for (const name of ['Two', 'One']) expect(await run(() => make(next.app, name))).not.toBeNull();
    expect(await stored(DEFINITIONS)).toEqual(before);
    expect(await stored(SETUPS)).toHaveLength(2);
  });

  it('is used again when its note is damaged', async () => {
    const original = await left();
    await put(await onlyNote(), '{"v":1,');
    const { app } = await launch();
    expect(await run(() => make(app))).not.toBeNull();
    await reusedOnce(original);
  });

  it('does not stop a second one with the same name once the first is in the routine', async () => {
    const { app } = await launch();
    await run(() => make(app));
    await run(() => make(app));
    expect(await stored(DEFINITIONS)).toHaveLength(2);
    expect(await stored(SETUPS)).toHaveLength(2);
  });
});

/* ── D5 ──────────────────────────────────────────────────────────────── */

describe('D5: a half-finished move with a copy changed in a field VITA does not know', () => {
  const cases = ([['new', TODAY], ['old', EARLIER]] as const).flatMap(([which, day]) =>
    HOWEVER.map(([way, travel]) => [which, way, day, travel] as const),
  );
  it.each(cases)('on the %s day, reopened %s, keeps both', async (_which, _way, day, travel) => {
    await put(SETUPS, [setup]);
    await put(LOG(EARLIER), [dose('mine', EARLIER)]);
    await closedAfter(2, (app) => app().peptides.updateLog('mine', draft(TODAY)));
    await put(LOG(day), (await stored(LOG(day))).map((row) => ({ ...row, later: 'newer' })));
    await travel();
    const before = [await raw(LOG(EARLIER)), await raw(LOG(TODAY))];
    const key = await onlyNote();
    for (let restart = 0; restart < 2; restart += 1) {
      const { app } = await launch();
      expect([await raw(LOG(EARLIER)), await raw(LOG(TODAY))]).toEqual(before);
      // Nor does changing it again choose between them.
      expect(await run(() => app().peptides.updateLog('mine', { ...draft(TODAY), notes: 'again' }))).toBe(false);
      expect([await raw(LOG(EARLIER)), await raw(LOG(TODAY))]).toEqual(before);
      expect(await onlyNote()).toBe(key);
      await closeApp();
    }
  });

  it('is the same for a dose left without its answer: an answer changed since is not replaced', async () => {
    await put(SETUPS, [setup]);
    const skipped = { id: 'old', setupId: setup.id, logDate: TODAY, state: 'skipped', createdAt: STAMP, updatedAt: STAMP };
    await put(ANSWER(TODAY), [skipped]);
    await closedAfter(2, (app) => app().peptides.markTaken(setup.id, draft(TODAY)));
    await put(ANSWER(TODAY), [{ ...skipped, later: 'newer' }]);
    await launch();
    expect(await stored(ANSWER(TODAY))).toEqual([{ ...skipped, later: 'newer' }]);
    await onlyNote();
  });
});
