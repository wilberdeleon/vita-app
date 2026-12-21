/**
 * Backup and restore, end to end, over invented records of every kind.
 *
 * What is compared is what is stored: every value as text, and every image
 * by its bytes, before and after.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act } from 'react-test-renderer';
import {
  InvalidBackupError,
  checkBackup,
  previousFolder,
  stagedFolder,
  createBackup,
  discardCheckedBackup,
  recoverInterruptedRestore,
  restoreBackup,
  summarizeDevice,
} from '../lib/backup';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { createWaterEntry } from '../lib/water';
import { RefusedError } from '../lib/daily';
import { breakMultiSet, image, memoryFiles, resetRestoreState, restoreLeftovers, type MemoryFiles } from './backupHarness';
import { launch, put, quit, settle } from './safetyHarness';

const TODAY = todayLogDate();
const YESTERDAY = shiftLogDate(TODAY, -1);
const STAMP = new Date(`${TODAY}T00:00:01`).toISOString();
const at = (day: string) => new Date(`${day}T08:00:00`).toISOString();

const setup = {
  id: 'routine-1',
  definitionId: 'catalog:semaglutide',
  routineState: 'active',
  active: true,
  preferredDoseUnit: 'mg',
  preferredEntryMode: 'mass',
  schedule: { kind: 'daily' },
  createdAt: STAMP,
  updatedAt: STAMP,
};
const dose = (id: string, day: string) => ({
  id,
  setupId: setup.id,
  definitionId: setup.definitionId,
  logDate: day,
  loggedAt: at(day),
  amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 },
  site: { key: 'abdomen-left', label: 'Abdomen, left' },
  notes: 'Ça va — fine ✓',
  createdAt: STAMP,
  updatedAt: STAMP,
});
const active = {
  id: 'j-now',
  name: 'Spring chapter',
  startDate: shiftLogDate(TODAY, -10),
  plannedEndDate: shiftLogDate(TODAY, 30),
  status: 'active',
  createdAt: at(shiftLogDate(TODAY, -10)),
  extensions: [{ id: 'x1', extendedAt: STAMP, previousPlannedEndDate: shiftLogDate(TODAY, 20), newPlannedEndDate: shiftLogDate(TODAY, 30) }],
};
const finished = {
  id: 'j-then',
  name: 'Winter chapter',
  startDate: shiftLogDate(TODAY, -90),
  plannedEndDate: shiftLogDate(TODAY, -40),
  status: 'completed',
  createdAt: at(shiftLogDate(TODAY, -90)),
  completedAt: at(shiftLogDate(TODAY, -40)),
};
const photo = (id: string, journeyId: string) => ({ id, journeyId, file: `${journeyId}/${id}.jpg`, takenAt: STAMP, createdAt: STAMP });
const weighIn = (id: string, weightKg: number, journeyId?: string) => ({
  id,
  loggedAt: at(YESTERDAY),
  weightKg,
  enteredUnit: 'kg',
  ...(journeyId ? { journeyId } : {}),
});
const oats = {
  vitaId: 'vita-custom:oats',
  source: 'vita-custom',
  sourceId: 'oats',
  name: 'Oats',
  servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
  defaultServingIndex: 0,
  isCustom: true,
  fetchedAt: STAMP,
};
const meal = (id: string, day: string) => ({
  id,
  logDate: day,
  loggedAt: at(day),
  meal: 'Breakfast',
  foodRef: { source: 'vita-custom', sourceId: 'oats', vitaFoodId: oats.vitaId },
  name: 'Oats',
  serving: { label: '1 cup', quantity: 1, unit: 'cup' },
  nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 },
});

/** One of everything VITA stores, including what it keeps without being able to use. */
const EVERYTHING: Record<string, unknown> = {
  'vita:v1:journey:journeys': [active, finished, { id: 'from-elsewhere', status: 'paused' }],
  'vita:v1:journey:weight': [
    weighIn('w1', 80.5, 'j-now'),
    { ...weighIn('w2', 79.1, 'j-now'), bodyFat: 21 },
    weighIn('w-old', 90, 'j-then'),
    weighIn('legacy', 95),
    // Two different versions under one id, kept and locked.
    weighIn('twin', 70, 'j-now'),
    weighIn('twin', 71, 'j-now'),
  ],
  'vita:v1:journey:photos': [photo('p1', 'j-now'), photo('p2', 'j-then'), photo('lost', 'j-now')],
  'vita:v1:journey:prefs': { unit: 'kg' },
  [`vita:v1:foodlog:${TODAY}`]: [meal('m1', TODAY), meal('m2', TODAY)],
  [`vita:v1:foodlog:${YESTERDAY}`]: [meal('m3', YESTERDAY)],
  'vita:v1:myfoods': [oats],
  'vita:v1:favorites': [{ vitaId: oats.vitaId, source: 'vita-custom', favoritedAt: STAMP, food: oats }],
  'vita:v1:targets': { calories: 2100, protein: 140 },
  [`vita:v1:water:log:${TODAY}`]: [{ ...createWaterEntry({ amount: 16, unit: 'floz' }), id: 'drink', logDate: TODAY }],
  'vita:v1:water:goal': { amount: 82, unit: 'floz' },
  'vita:v1:water:prefs': { unit: 'ml' },
  'vita:v1:peptides:setups': [setup],
  'vita:v1:peptides:customdefs': [{ id: 'custom-1', name: 'My blend', classification: 'custom', origin: 'user' }],
  [`vita:v1:peptides:log:${TODAY}`]: [dose('d1', TODAY)],
  [`vita:v1:peptides:log:${YESTERDAY}`]: [dose('d0', YESTERDAY)],
  [`vita:v1:peptides:routine:log:${TODAY}`]: [
    { id: 'a1', setupId: setup.id, logDate: TODAY, state: 'taken', linkedLogId: 'd1', createdAt: STAMP, updatedAt: STAMP },
  ],
  [`vita:v1:peptides:routine:log:${YESTERDAY}`]: [
    { id: 'a0', setupId: setup.id, logDate: YESTERDAY, state: 'skipped', createdAt: STAMP, updatedAt: STAMP },
  ],
  'vita:v1:settings:prefs': { theme: 'dark' },
  'vita:v1:dashboard:layout': ['water', 'peptides'],
  'vita:v1:fuel:setup': true,
  // Damaged beyond reading: kept as it is.
  [`vita:v1:water:log:${shiftLogDate(TODAY, -3)}`]: '[{"id":"half',
};
const IMAGES = { 'j-now/p1.jpg': image(1), 'j-then/p2.jpg': image(2, 5000), 'j-now/leftover.jpg': image(3) };

async function seed(values = EVERYTHING, images: Record<string, string> = IMAGES, files?: MemoryFiles) {
  for (const [key, value] of Object.entries(values)) await put(key, value);
  files?.folders.set('photos', new Map(Object.entries(images)));
}

/** Everything a backup is about, as stored. */
async function everything(files: MemoryFiles) {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('vita:v1:')).sort();
  return {
    values: Object.fromEntries(await AsyncStorage.multiGet(keys)),
    images: Object.fromEntries([...(files.folders.get('photos') ?? new Map())].sort()),
  };
}

async function wipe(files: MemoryFiles) {
  await AsyncStorage.clear();
  files.folders.clear();
}

async function backUp(files: MemoryFiles) {
  return createBackup(files, '1.0.0', new Date(STAMP));
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetRestoreState();
});
afterEach(async () => {
  await quit();
});

describe('a backup and its restore', () => {
  it('returns every stored value and image exactly, and the app shows them', async () => {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    await put('vita:v1:cache:food:abc', { note: 'rebuilt by searching' });
    const before = await everything(files);
    const made = await backUp(files);

    await wipe(files);
    const backup = await checkBackup(files, made.uri);
    expect(files.folders.get('photos')).toBeUndefined();
    expect(await restoreBackup(files, backup)).toBe('restored');

    const after = await everything(files);
    delete (before.values as Record<string, string>)['vita:v1:cache:food:abc'];
    expect(after).toEqual(before);
    expect(files.journal).toBeNull();
    expect(restoreLeftovers(files)).toEqual([]);

    const { app } = await launch();
    expect(app().journeys.active?.id).toBe('j-now');
    expect(app().journeys.past.map((journey) => journey.id)).toEqual(['j-then']);
    expect(app().journeys.someHeld).toBe(true);
    expect(app().journeys.active?.extensions).toHaveLength(1);
    expect(app().weight.entries.map((entry) => entry.id).sort()).toEqual(['legacy', 'twin', 'w-old', 'w1', 'w2']);
    expect(app().photos.photosFor('j-now').map((entry) => entry.id).sort()).toEqual(['lost', 'p1']);
    expect(app().nutrition.entries.map((entry) => entry.id)).toEqual(['m1', 'm2']);
    expect(app().nutrition.targets).toEqual({ calories: 2100, protein: 140 });
    expect(app().water.goal).toEqual({ amount: 82, unit: 'floz' });
    expect(app().peptides.routineStatusFor(setup.id, TODAY)).toMatchObject({ state: 'taken', linkedLogId: 'd1' });
    expect(app().peptides.findLog('d1')?.notes).toBe('Ça va — fine ✓');
    expect(app().peptides.routineStatusFor(setup.id, YESTERDAY)?.state).toBe('skipped');
  });

  it('says what it holds, and what is left out or missing', async () => {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const { summary } = await backUp(files);
    expect(summary).toMatchObject({
      journeys: 3,
      activeJourneys: 1,
      weighIns: 6,
      photos: 3,
      photoFiles: 3,
      missingPhotoFiles: 1,
      foodEntries: 3,
      waterEntries: 1,
      routines: 1,
      customPeptides: 1,
      administrations: 2,
      routineAnswers: 2,
      goals: 2,
      unreadable: 1,
    });
    expect(await summarizeDevice(files)).toEqual(summary);
  });

  it('works for a phone with nothing on it, in both directions', async () => {
    const files = memoryFiles();
    const made = await backUp(files);
    expect(Object.values(made.summary).every((count) => count === 0)).toBe(true);
    await seed(EVERYTHING, IMAGES, files);
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('restored');
    expect(await everything(files)).toEqual({ values: {}, images: {} });
  });

  it('replaces what is there, never adds to it, and gives the same result twice', async () => {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const original = await everything(files);
    const made = await backUp(files);

    // Different records under some of the same ids, and some others.
    await put('vita:v1:journey:weight', [weighIn('w1', 60, 'j-now'), weighIn('new', 61, 'j-now')]);
    await put('vita:v1:peptides:log:2020-01-01', [dose('old', '2020-01-01')]);
    files.folders.set('photos', new Map([['j-now/p1.jpg', image(9)], ['j-x/other.jpg', image(8)]]));
    await put('vita:v1:cache:food:keep', { kept: true });

    for (const _ of [1, 2]) {
      expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('restored');
      const after = await everything(files);
      const { ['vita:v1:cache:food:keep']: cache, ...values } = after.values as Record<string, string>;
      expect({ values, images: after.images }).toEqual(original);
      // The food cache is not part of a backup, and a restore leaves it alone.
      expect(cache).toBe('{"kept":true}');
    }
  });

  it('is seen by providers mounted again afterwards, whatever they held before', async () => {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const made = await backUp(files);
    await wipe(files);
    const before = await launch();
    expect(before.app().journeys.active).toBeNull();
    expect(await restoreBackup(files, await checkBackup(files, made.uri))).toBe('restored');
    await quit();
    const { app } = await launch();
    expect(app().journeys.active?.id).toBe('j-now');
    expect(app().peptides.logs).toHaveLength(2);
  });
});

describe('a file that cannot be restored', () => {
  async function made() {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const backup = await backUp(files);
    const lines = files.backups.get(backup.uri)!.trimEnd().split('\n');
    // What is on the phone now is different from the backup, so any change would show.
    await put('vita:v1:journey:weight', [weighIn('here', 66, 'j-now')]);
    files.folders.set('photos', new Map([['j-now/here.jpg', image(5)]]));
    return { files, lines, before: await everything(files) };
  }
  const edit = (line: string, change: (item: Record<string, unknown>) => void) => {
    const item = JSON.parse(line);
    change(item);
    return JSON.stringify(item);
  };
  const keyLine = (lines: string[]) => lines.findIndex((line) => line.includes('"t":"key"'));
  const photoLine = (lines: string[]) => lines.findIndex((line) => line.includes('"t":"photo"'));

  const CASES: [string, (lines: string[]) => string, RegExp][] = [
    ['an empty file', () => '', /isn't a VITA backup/],
    ['some other file', () => 'Dear diary,\nnot a backup', /isn't a VITA backup/],
    ['a JSON file', () => '{"journeys":[]}', /isn't a VITA backup/],
    ['a newer version', (lines) => [edit(lines[0], (item) => (item.v = 3)), ...lines.slice(1)].join('\n'), /newer version/],
    ['a version 1 file from a test build', (lines) => [edit(lines[0], (item) => (item.v = 1)), ...lines.slice(1)].join('\n'), /test version/],
    ['one cut short before its end', (lines) => lines.slice(0, -1).join('\n'), /isn't complete/],
    ['one cut short in a line', (lines) => lines.join('\n').slice(0, -900), /damaged|isn't complete/],
    [
      'a changed record',
      (lines) => lines.map((line, i) => (i === keyLine(lines) ? edit(line, (item) => (item.v = `${item.v} `)) : line)).join('\n'),
      /damaged/,
    ],
    [
      'a changed image',
      (lines) => lines.map((line, i) => (i === photoLine(lines) ? edit(line, (item) => (item.d = image(7))) : line)).join('\n'),
      /damaged/,
    ],
    ['a record twice', (lines) => [...lines.slice(0, 2), lines[keyLine(lines)], ...lines.slice(2)].join('\n'), /damaged/],
    ['a line removed', (lines) => lines.filter((_, i) => i !== keyLine(lines)).join('\n'), /damaged/],
    [
      'a key VITA does not own',
      (lines) => lines.map((line, i) => (i === keyLine(lines) ? edit(line, (item) => (item.k = 'other:app')) : line)).join('\n'),
      /damaged/,
    ],
    [
      'an image outside the photo folder',
      (lines) => lines.map((line, i) => (i === photoLine(lines) ? edit(line, (item) => (item.f = '../escape.jpg')) : line)).join('\n'),
      /damaged/,
    ],
    ['something after its end', (lines) => [...lines, lines[keyLine(lines)]].join('\n'), /damaged/],
  ];

  it.each(CASES)('refuses %s, and changes nothing', async (_what, damage, reason) => {
    const { files, lines, before } = await made();
    files.backups.set('memory://bad', damage(lines));
    await expect(checkBackup(files, 'memory://bad')).rejects.toThrow(reason);
    await expect(checkBackup(files, 'memory://bad')).rejects.toBeInstanceOf(InvalidBackupError);
    expect(await everything(files)).toEqual(before);
    expect(restoreLeftovers(files)).toEqual([]);
    expect(files.journal).toBeNull();
  });

  it('refuses a file it cannot read at all', async () => {
    const { files, before } = await made();
    await expect(checkBackup(files, 'memory://missing')).rejects.toThrow("couldn't read this file");
    expect(await everything(files)).toEqual(before);
  });

  it('can be abandoned once checked, leaving nothing behind', async () => {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const backup = await backUp(files);
    const before = await everything(files);
    const checked = await checkBackup(files, backup.uri);
    expect(files.folders.get(stagedFolder(checked.id))?.size).toBe(3);
    await discardCheckedBackup(files, checked);
    expect(restoreLeftovers(files)).toEqual([]);
    expect(await everything(files)).toEqual(before);
  });
});

describe('a restore that fails partway', () => {
  async function ready() {
    const files = memoryFiles();
    await seed(EVERYTHING, IMAGES, files);
    const backup = await checkBackup(files, (await backUp(files)).uri);
    await AsyncStorage.clear();
    await put('vita:v1:journey:weight', [weighIn('here', 66, 'j-now')]);
    await put('vita:v1:water:goal', { amount: 2, unit: 'l' });
    files.folders.set('photos', new Map([['j-now/here.jpg', image(5)]]));
    return { files, backup, before: await everything(files) };
  }

  const CASES: [string, (files: MemoryFiles, backup: { id: string }) => (() => void) | void][] = [
    ['the journal cannot be published', (files) => files.fail('publishJournal', 1, 1)],
    ['the stored values cannot be replaced', () => breakMultiSet(1)],
    ['the images cannot be moved in', (files) => files.fail('move', 2, 1)],
    [
      'the result is not what the backup holds',
      (files, backup) => {
        const real = files.digest;
        // Once the images are swapped, one of them reads back wrong.
        files.digest = async (folder, path) =>
          folder === 'photos' && files.folders.has(previousFolder(backup.id)) ? '0'.repeat(64) : real(folder, path);
      },
    ],
    ['it cannot be marked final', (files) => files.fail('writeMarker', 1, 1)],
  ];

  it.each(CASES)('puts everything back when %s', async (_why, breakIt) => {
    const { files, backup, before } = await ready();
    const repair = breakIt(files, backup);
    const outcome = await restoreBackup(files, backup);
    repair?.();
    expect(outcome).toBe('unchanged');
    expect(await everything(files)).toEqual(before);
    expect(files.journal).toBeNull();
    expect(restoreLeftovers(files)).toEqual([]);
  });

  it('stays restored when only tidying up afterwards fails, and is tidied at the next launch', async () => {
    const { files, backup } = await ready();
    files.fail('removeJournal', 1, 1);
    expect(await restoreBackup(files, backup)).toBe('restored');
    const restored = await everything(files);
    expect(files.journal).not.toBeNull();
    // Changes are allowed: the restore is final.
    await put('vita:v1:water:goal', { amount: 3, unit: 'l' });
    const after = await everything(files);
    expect(after).not.toEqual(restored);

    expect(await recoverInterruptedRestore(files)).toBe('restored');
    expect(await everything(files)).toEqual(after);
    expect(files.journal).toBeNull();
    expect(restoreLeftovers(files)).toEqual([]);
  });

  it('says it is unresolved, keeps the journal, and the next launch puts everything back', async () => {
    const { files, backup, before } = await ready();
    const repair = breakMultiSet();
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    expect(files.journal).not.toBeNull();
    // Nothing more may be restored over it meanwhile.
    await expect(restoreBackup(files, backup)).rejects.toBeInstanceOf(RefusedError);
    repair();

    expect(await recoverInterruptedRestore(files)).toBe('unchanged');
    expect(await everything(files)).toEqual(before);
    expect(files.journal).toBeNull();
    expect(await recoverInterruptedRestore(files)).toBeNull();
  });

  it('touches nothing when it finds a journal it cannot read', async () => {
    const { files, before } = await ready();
    files.journal = '{"phase":';
    expect(await recoverInterruptedRestore(files)).toBe('untrusted');
    expect(await everything(files)).toEqual(before);
    expect(files.journal).toBe('{"phase":');
  });

  it('refuses other changes while it runs, and they do not reach the restored records', async () => {
    const { files, backup } = await ready();
    const { app } = await launch();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realPublish = files.publishJournal;
    files.publishJournal = async (text) => {
      await held;
      return realPublish(text);
    };
    const restoring = restoreBackup(files, backup);
    await settle();
    let added = true;
    await act(async () => {
      added = await app().water.addEntry({ ...createWaterEntry({ amount: 8, unit: 'floz' }), id: 'late', logDate: TODAY });
    });
    expect(added).toBe(false);
    expect(app().water.lastFailure()).toMatch(/restoring a backup/);
    release();
    expect(await restoring).toBe('restored');
    expect(await AsyncStorage.getItem(`vita:v1:water:log:${TODAY}`)).not.toContain('late');
  });
});
