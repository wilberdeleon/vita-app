/**
 * What VITA must still know after its JavaScript, or the whole app, starts
 * again in the middle of something. Each launch here is a module instance of
 * its own over the same phone: nothing the last one remembered is left, except
 * what it stored and, after a reload, what iOS holds in memory
 * (`nativeStorage.ts`). What is checked is what the disk holds. Made-up
 * records only.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import { memoryFiles, type MemoryFiles } from './backupHarness';
import { installNativeStorage, type NativeStorage } from './nativeStorage';

const mockPhone = jest.requireMock('@react-native-async-storage/async-storage');

type Launched = {
  backup: typeof import('../lib/backup');
  storage: typeof import('../lib/daily/storage');
  safeList: typeof import('../lib/daily/safeList');
  peptides: typeof import('../lib/peptides/state/history');
  repository: typeof import('../lib/peptides/data/asyncStorageRepository');
  setups: typeof import('../lib/peptides/model/setups');
  /** What the launch found: see `RecordsState`. */
  found: string | null;
  deletion: string | null;
  restore: string | null;
};

let native: NativeStorage;
let files: MemoryFiles;
beforeEach(() => {
  native = installNativeStorage();
  files = memoryFiles();
});
afterEach(() => native.uninstall());

const quiet = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Starts VITA as the root layout does, up to where the providers would mount. */
async function launch(how: 'restart' | 'reload' = 'restart'): Promise<Launched> {
  native[how]();
  let app!: Launched;
  jest.isolateModules(() => {
    jest.doMock('@react-native-async-storage/async-storage', () => mockPhone);
    app = {
      backup: require('../lib/backup'),
      storage: require('../lib/daily/storage'),
      safeList: require('../lib/daily/safeList'),
      peptides: require('../lib/peptides/state/history'),
      repository: require('../lib/peptides/data/asyncStorageRepository'),
      setups: require('../lib/peptides/model/setups'),
      found: null,
      deletion: null,
      restore: null,
    };
  });
  app.deletion = await app.backup.resumeDeletion(files);
  if (app.deletion === 'unresolved') return app;
  app.restore = await app.backup.recoverInterruptedRestore(files);
  if (app.restore === 'unresolved' || app.restore === 'untrusted') return app;
  app.found = await app.backup.findRecords(files);
  return app;
}

type Row = { id: string; text: string };
const TODAY = 'vita:v1:water:log:2026-12-28';
const PAST = 'vita:v1:water:log:2026-12-27';
const row = (id: string): Row => ({ id, text: `private ${id} `.repeat(12) });
/** Enough of them that iOS keeps the list in a file of its own. */
const MANY = Array.from({ length: 12 }, (_, i) => row(`w${i}`));
const ids = (rows: Row[]) => rows.map(({ id }) => id);

/** One list, changed the way every provider changes its own. */
function list({ storage, safeList }: Launched, key: string) {
  const rules = { parse: (value: unknown) => value as Row };
  return safeList.createSafeList<Row>(
    safeList.openSession(),
    key,
    (onHeld) => storage.readRecords(key, rules, onHeld),
    (next) => storage.saveRecords(key, next, rules),
  );
}
/** Whether it was saved. */
const save = (app: Launched, key: string, change: (rows: Row[]) => Row[]) =>
  list(app, key).update(change).then(
    () => true,
    () => false,
  );
/** What a launch after a real restart would find in one list. */
const stored = (key: string): Row[] => {
  const index = JSON.parse(native.disk.index ?? '{}') as Record<string, string | null>;
  if (!(key in index)) return [];
  return JSON.parse(index[key] ?? native.disk.files.get(key)!) as Row[];
};
/** Everything of the person's that the phone still holds, named by the index or not. */
const readable = () => [native.disk.index ?? '', ...native.disk.files.values()].join('').match(/private \w+/g) ?? [];
async function used() {
  const app = await launch();
  expect(await save(app, TODAY, () => MANY)).toBe(true);
  expect(await save(app, PAST, () => [row('small')])).toBe(true);
  await quiet();
  expect(native.disk.files.has(TODAY)).toBe(true);
  return app;
}

describe('H1-A: the evidence is there, and damaged', () => {
  /** A list that cannot be read, that the index no longer names, and only the evidence says so. */
  async function locked() {
    await used();
    native.faults.readFile = (key) => key === TODAY;
    let app = await launch();
    await list(app, TODAY).load().catch(() => undefined);
    app = await launch();
    expect(await save(app, PAST, (rows) => [...rows, row('other')])).toBe(true);
    expect(native.indexed()).not.toContain(TODAY);
    expect(files.installed).toContain(TODAY);
    native.faults.readFile = () => false;
  }
  const damage: Record<string, (text: string) => string> = {
    'cut short': (text) => text.slice(0, -20),
    'cut short at its beginning': (text) => text.slice(0, 1),
    empty: () => '',
    'not VITA’s': () => '{"t":"something"}',
    'of an unknown version': (text) => text.replace('"v":1', '"v":2'),
    'without its names': (text) => text.replace(/"unread":\[[^\]]*\]/, '"unread":null'),
    'with one of its lists missing': (text) => text.replace(/"unread":\[[^\]]*\],/, ''),
    'with a name that is none': (text) => text.replace(/"unread":\[[^\]]*\]/, '"unread":[7]'),
    'with a list of names that is none': (text) => text.replace(/"restoring":\[[^\]]*\]/, '"restoring":"x"'),
  };
  it.each(Object.keys(damage))('%s: nothing opens, nothing is saved, and it stays as it is', async (how) => {
    await locked();
    const whole = files.installed!;
    const original = native.disk.files.get(TODAY);
    files.installed = damage[how](whole);
    const damaged = files.installed;
    expect(damaged).not.toBe(whole);
    for (const start of ['restart', 'reload'] as const) {
      const app = await launch(start);
      // What anything that did open would do.
      if (app.found === 'here') await save(app, TODAY, (rows) => [...rows, ...MANY.map(({ id }) => row(`over${id}`))]);
      expect(native.disk.files.get(TODAY)).toBe(original);
      expect(app.found).toBe('unknown');
      expect(await app.backup.findRecords(files)).toBe('unknown');
      expect(files.installed).toBe(damaged);
    }
    // As it was: the list is known to be there, and stays locked.
    files.installed = whole;
    const app = await launch();
    expect(app.found).toBe('here');
    expect(await save(app, TODAY, (rows) => [...rows, row('over')])).toBe(false);
    expect(native.disk.files.get(TODAY)).toBe(original);
  });

  it('damaged while VITA is open: nothing that depends on it is written', async () => {
    const app = await used();
    files.installed = files.installed!.slice(0, -5);
    const damaged = files.installed;
    const { uri } = await app.backup.createBackup(files, '1.0.0');
    expect(await app.backup.restoreBackup(files, await app.backup.checkBackup(files, uri))).toBe('unchanged');
    expect(files.installed).toBe(damaged);
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
  });

  it('deleting everything still works, reaches what it can still read of the names, and is not called certain', async () => {
    await locked();
    files.installed = files.installed!.slice(0, -20);
    files.deletion = '{"t":"vita-deletion","v":1}';
    const app = await launch();
    expect(app.deletion).toBe('values-unknown');
    expect(readable()).toEqual([]);
    expect(app.found).toBe('here');
    expect((await launch()).found).toBe('here');
  });
});

describe('H2-C: deleting everything after a restore', () => {
  /** A backup from before today's list was kept. */
  async function older() {
    const app = await launch();
    expect(await save(app, PAST, () => [row('small')])).toBe(true);
    await quiet();
    const { uri } = await app.backup.createBackup(files, '1.0.0');
    const text = files.backups.get(uri)!;
    expect(await save(app, TODAY, () => MANY)).toBe(true);
    files.backups.set('memory://saved', text);
    // iOS does not say that it could not delete a file.
    native.faults.removeFile = () => true;
    return { app, checked: await app.backup.checkBackup(files, 'memory://saved') };
  }

  it('reaches the files of lists that the restore removed', async () => {
    const { app, checked } = await older();
    expect(await app.backup.restoreBackup(files, checked)).toBe('restored');
    expect(native.indexed()).not.toContain(TODAY);
    expect(await app.backup.deleteEverything(files)).toBe('deleted');
    expect(readable()).toEqual([]);
    expect(files.backups.has('memory://saved')).toBe(true);
  });

  it('also at a later launch, after a second restore', async () => {
    const { app, checked } = await older();
    expect(await app.backup.restoreBackup(files, checked)).toBe('restored');
    const next = await launch();
    expect(await next.backup.restoreBackup(files, await next.backup.checkBackup(files, 'memory://saved'))).toBe('restored');
    expect(await (await launch()).backup.deleteEverything(files)).toBe('deleted');
    expect(readable()).toEqual([]);
  });

  it.each(['writeMarker', 'removeJournal'] as const)('also when the restore was cut off at %s', async (step) => {
    const { app, checked } = await older();
    files.fail(step);
    expect(await app.backup.restoreBackup(files, checked)).not.toBe('restored');
    files.fail(step, Infinity, 0);
    // As left by a version that did not note these names.
    const noted = JSON.parse(files.installed!) as { restoring: string[] };
    if (files.journal) files.installed = JSON.stringify({ ...noted, restoring: [] });
    const next = await launch();
    expect(files.journal).toBeNull();
    expect(await next.backup.deleteEverything(files)).toBe('deleted');
    expect(readable()).toEqual([]);
  });

  it('does not begin when those names cannot be noted', async () => {
    const { app, checked } = await older();
    files.fail('publishInstalled');
    expect(await app.backup.restoreBackup(files, checked)).toBe('unchanged');
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
  });

  it('is not called certain when an unfinished restore’s journal cannot be read', async () => {
    const { app, checked } = await older();
    files.fail('removeJournal');
    await app.backup.restoreBackup(files, checked);
    files.fail('removeJournal', Infinity, 0);
    files.fail('readJournal');
    files.deletion = '{"t":"vita-deletion","v":1}';
    expect((await launch()).deletion).toBe('values-unknown');
    expect(readable()).toEqual([]);
  });

  it('is not finished while such a file cannot be written over, and leaves other storage alone', async () => {
    const { app, checked } = await older();
    await mockPhone.setItem('someone-else', 'x'.repeat(2000));
    expect(await app.backup.restoreBackup(files, checked)).toBe('restored');
    native.faults.writeFile = (key) => key === TODAY;
    expect(await app.backup.deleteEverything(files)).toBe('unresolved');
    native.faults.writeFile = () => false;
    expect((await launch()).deletion).toBe('deleted');
    expect(readable()).toEqual([]);
    expect(native.disk.files.get('someone-else')).toBe('x'.repeat(2000));
  });
});

describe('H2-D: deleting everything after a change that left a long note', () => {
  const DAY = '2026-12-28';
  const taken = (app: Launched) => {
    const history = app.peptides.createPeptideHistory(app.repository.asyncStoragePeptideRepository, app.safeList.openSession());
    const setup = app.setups.createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');
    const notes = 'private dose '.repeat(100);
    return {
      history,
      done: async () => {
        await history.load(60);
        await history.markTaken(setup, { authoredAmount: 2, authoredUnit: 'mg', loggedAt: new Date(`${DAY}T00:00:01`).toISOString(), notes });
      },
    };
  };
  const noteFiles = () => [...native.disk.files.keys()].filter((key) => key.includes(':unfinished:'));

  it('nothing of it is left in the file iOS did not delete', async () => {
    const app = await used();
    native.faults.removeFile = () => true;
    await taken(app).done();
    expect(noteFiles()).toHaveLength(1);
    expect(native.indexed().filter((key) => key.includes(':unfinished:'))).toEqual([]);
    for (const key of noteFiles()) expect(native.disk.files.get(key)).not.toContain('private');
    expect(await app.backup.deleteEverything(files)).toBe('deleted');
    expect(readable()).toEqual([]);
  });

  it.each(['restart', 'reload'] as const)('a note is not lost when a %s comes while it is being cleared', async (how) => {
    const app = await used();
    let clearing = false;
    native.faults.removeFile = () => true;
    // Once the note has been stored, the next change to it is its removal.
    native.faults.unheard = (key) => key.includes(':unfinished:') && clearing;
    const { done } = taken(app);
    native.faults.writeFile = (key) => {
      if (key.startsWith('vita:v1:peptides:log')) clearing = true;
      return false;
    };
    void done();
    await quiet();
    await quiet();
    native.faults.unheard = () => false;
    const next = await launch(how);
    expect(next.found).toBe('here');
    const again = taken(next);
    await again.history.load(60);
    // Settled from the records, not taken for a damaged note.
    expect(native.indexed().filter((key) => key.includes(':unfinished'))).toEqual([]);
    expect(again.history.view().logs).toHaveLength(1);
    expect(await next.backup.deleteEverything(files)).toBe('deleted');
    expect(readable()).toEqual([]);
  });
});

/** iOS fails the write and keeps the new value in memory; nobody hears of it. */
async function cutOff(change: (rows: Row[]) => Row[], fails = true) {
  const app = await used();
  native.faults.writeFile = (key) => fails && key === TODAY;
  native.faults.unheard = (key) => key === TODAY;
  void save(app, TODAY, change);
  await quiet();
  native.faults.unheard = () => false;
}
const without0 = (rows: Row[]) => rows.filter(({ id }) => id !== 'w0');

describe('H3-A: the JavaScript starts again before it hears that a long value could not be written', () => {
  it.each([
    ['a deletion', without0],
    ['an addition', (rows: Row[]) => [...rows, row('rejected')]],
  ])('%s that was not stored is not made real by what comes next', async (_what, change) => {
    await cutOff(change);
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
    native.faults.writeFile = () => false;
    const app = await launch('reload');
    expect(app.found).toBe('here');
    expect(ids(await list(app, TODAY).load())).toEqual(ids(MANY));
    expect(await save(app, TODAY, (rows) => [...rows, row('new')])).toBe(true);
    expect(ids(stored(TODAY))).toEqual([...ids(MANY), 'new']);
    expect(ids(await list(await launch(), TODAY).load())).toEqual([...ids(MANY), 'new']);
  });

  it('while iOS still cannot write, that list shows what is stored, and only it is refused, through any number of reloads', async () => {
    await cutOff(without0);
    for (let i = 0; i < 3; i += 1) {
      const app = await launch('reload');
      expect(app.found).toBe('here');
      expect(ids(await list(app, TODAY).load())).toEqual(ids(MANY));
      expect(await save(app, TODAY, (rows) => [...rows, row('new')])).toBe(false);
      await expect(app.backup.createBackup(files, '1.0.0')).rejects.toBeInstanceOf(app.backup.BackupNotMadeError);
      expect(await save(app, PAST, (rows) => [...rows, row(`o${i}`)])).toBe(true);
      expect(ids(stored(TODAY))).toEqual(ids(MANY));
    }
    native.faults.writeFile = () => false;
    const app = await launch('reload');
    const { values } = await app.backup.checkBackup(files, (await app.backup.createBackup(files, '1.0.0')).uri);
    expect(ids(JSON.parse(values.get(TODAY)!) as Row[])).toEqual(ids(MANY));
    expect(values.get(TODAY)!.trim()).toBe(native.disk.files.get(TODAY)!.trim());
  });

  it.each(['restart', 'reload'] as const)('a first long list that was cut off before a %s leaves nothing half there', async (how) => {
    const app = await launch();
    native.faults.unheard = (key) => key === TODAY;
    native.faults.writeIndex = true;
    void save(app, TODAY, () => MANY);
    await quiet();
    native.faults.unheard = () => false;
    native.faults.writeIndex = false;
    const next = await launch(how);
    expect(next.found).toBe('here');
    expect(await list(next, TODAY).load()).toEqual([]);
    expect(readable()).toEqual([]);
    expect(await save(next, TODAY, () => [row('new')])).toBe(true);
    expect(ids(stored(TODAY))).toEqual(['new']);
  });

  it('writes nothing when what is there now cannot be kept first, and leaves short lists alone', async () => {
    const app = await used();
    const before = native.disk.files.get(TODAY);
    files.fail('keepWrite');
    expect(await save(app, TODAY, without0)).toBe(false);
    expect(native.disk.files.get(TODAY)).toBe(before);
    expect(await save(app, PAST, (rows) => [...rows, row('short')])).toBe(true);
    files.fail('keepWrite', Infinity, 0);
    expect(await save(app, TODAY, without0)).toBe(true);
    expect(ids(stored(TODAY))).toEqual(ids(MANY.slice(1)));
  });

  it('keeps nothing once a change is confirmed', async () => {
    await used();
    expect(files.writes.size).toBe(0);
  });

  it('does not open while what was kept cannot be read, or is damaged, and leaves it as it is', async () => {
    await cutOff(without0);
    native.faults.writeFile = () => false;
    const [[id, whole]] = [...files.writes];
    files.writes.set(id, whole.slice(0, -4));
    expect((await launch('reload')).found).toBe('unknown');
    expect(files.writes.get(id)).toBe(whole.slice(0, -4));
    const nameless = whole.replace(TODAY, 'someone-else');
    files.writes.set(id, nameless);
    expect((await launch('reload')).found).toBe('unknown');
    expect(files.writes.get(id)).toBe(nameless);
    files.writes.set(id, whole);
    files.fail('readWrite');
    expect((await launch('reload')).found).toBe('unknown');
    files.fail('readWrite', Infinity, 0);
    const app = await launch('reload');
    expect(app.found).toBe('here');
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
    expect(files.writes.size).toBe(0);
  });

  it('deleting everything after a first long list was cut off reaches its file', async () => {
    const app = await launch();
    native.faults.unheard = (key) => key === TODAY;
    native.faults.writeIndex = true;
    void save(app, TODAY, () => MANY);
    await quiet();
    native.faults.unheard = () => false;
    native.faults.writeIndex = false;
    native.faults.removeFile = () => true;
    expect(native.disk.files.get(TODAY)).toContain('private');
    files.deletion = '{"t":"vita-deletion","v":1}';
    expect((await launch()).deletion).toBe('deleted');
    expect(readable()).toEqual([]);
    expect(files.writes.size).toBe(0);
  });

  it('a restore that failed, and was cut off while it was undone, is not taken for finished from memory', async () => {
    const app = await used();
    const { uri } = await app.backup.createBackup(files, '1.0.0');
    // Of exactly what is here, so what iOS answers afterwards looks like its result.
    const checked = await app.backup.checkBackup(files, uri);
    const publish = files.publishJournal;
    files.publishJournal = async (text) => {
      await publish.call(files, text);
      native.faults.writeIndex = true;
    };
    let failed = false;
    native.faults.writeFile = (key) => key === TODAY && (failed = true);
    native.faults.unheard = () => failed;
    void app.backup.restoreBackup(files, checked);
    await quiet();
    expect(failed).toBe(true);
    native.faults.unheard = () => false;
    native.faults.writeIndex = false;
    expect(native.disk.files.has(TODAY)).toBe(false);
    const next = await launch('reload');
    expect(next.restore).toBe('unresolved');
    expect(files.journal).not.toBeNull();
    native.faults.writeFile = () => false;
    expect(['restored', 'unchanged']).toContain((await launch('reload')).restore);
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
  });

  it('a restore that was cut off like that is not taken for finished', async () => {
    const app = await used();
    const { uri } = await app.backup.createBackup(files, '1.0.0');
    files.backups.set('memory://saved', files.backups.get(uri)!);
    expect(await save(app, TODAY, (rows) => [...rows, row('since')])).toBe(true);
    const checked = await app.backup.checkBackup(files, 'memory://saved');
    let failed = false;
    native.faults.writeFile = (key) => key === TODAY && (failed = true);
    native.faults.unheard = () => failed;
    void app.backup.restoreBackup(files, checked);
    await quiet();
    native.faults.unheard = () => false;
    expect(files.journal).not.toBeNull();
    // iOS now answers with the backup's list, and has not stored it.
    const next = await launch('reload');
    expect(next.restore).toBe('unresolved');
    expect(files.journal).not.toBeNull();
    native.faults.writeFile = () => false;
    const last = await launch('reload');
    expect(['restored', 'unchanged']).toContain(last.restore);
    const expected = last.restore === 'restored' ? ids(MANY) : [...ids(MANY), 'since'];
    expect(ids(stored(TODAY))).toEqual(expected);
    expect(ids(await list(await launch(), TODAY).load())).toEqual(expected);
  });
});

describe('H3-B: what was kept before a change is itself damaged', () => {
  /** iOS stored the change, and nobody heard of it: writing back what was kept would change what is stored. */
  const interrupted = async () => {
    await cutOff(without0, false);
    expect(ids(stored(TODAY))).toEqual(ids(MANY.slice(1)));
    return [...files.writes][0];
  };
  const disk = () => JSON.stringify([native.disk.index, [...native.disk.files]]);
  /** Nothing opens, and neither the records nor what was kept is touched, however often it is tried. */
  async function refuses() {
    const [before, kept] = [disk(), [...files.writes]];
    for (const start of ['reload', 'restart'] as const) {
      const app = await launch(start);
      expect(disk()).toBe(before);
      expect(app.found).toBe('unknown');
      expect(await app.backup.findRecords(files)).toBe('unknown');
      expect(disk()).toBe(before);
      expect([...files.writes]).toEqual(kept);
    }
  }
  /** As the reviewed development version wrote it, with nothing to check it by. */
  const older = (key: string, before: string | null) => JSON.stringify({ t: 'vita-write', v: 1, key, before });
  const json = (rows: Row[]) => JSON.stringify(rows);
  const edit = (text: string, change: Record<string, unknown>) => JSON.stringify({ ...(JSON.parse(text) as object), ...change });

  const damage: Record<string, (text: string) => string> = {
    'one letter of a record is different': (text) => text.replace('private w1 ', 'private w9 '),
    'some records are gone from it': (text) => edit(text, { before: json(MANY.slice(3)) }),
    'it says that nothing was there': (text) => edit(text, { before: null }),
    'it names another list': (text) => text.replace(TODAY, PAST),
    'it names a list that never was': (text) => text.replace(TODAY, 'vita:v1:water:log:2026-12-29'),
    'it is another operation’s': (text) => edit(text, { id: 'aaaaaaaaaaaaaaaaaaaa' }),
    'it has no operation': (text) => edit(text, { id: undefined }),
    'its version is a later one': (text) => edit(text, { v: 3 }),
    'its version is no number': (text) => edit(text, { v: '2' }),
    'it says it is from before there was a checksum': (text) => edit(text, { v: 1 }),
    'its checksum is different': (text) => text.replace(/"h":"./, '"h":"x'),
    'its checksum is missing': (text) => edit(text, { h: undefined }),
    'it says something more': (text) => edit(text, { more: true }),
    'it is cut short': (text) => text.slice(0, -4),
    'it is empty': () => '',
  };
  it.each(Object.keys(damage))('%s: it is not used, and nothing is changed', async (how) => {
    const [id, whole] = await interrupted();
    const damaged = damage[how](whole);
    expect(damaged).not.toBe(whole);
    files.writes.set(id, damaged);
    await refuses();
    // Whole again, it still does what it is for.
    files.writes.set(id, whole);
    expect((await launch()).found).toBe('here');
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
    expect(ids(stored(PAST))).toEqual(['small']);
    expect(files.writes.size).toBe(0);
  });

  it.each(['bbbbbbbbbbbbbbbbbbbb', 'not an operation'])('in a file named “%s” it is not used', async (name) => {
    const [id, whole] = await interrupted();
    files.writes.delete(id);
    files.writes.set(name, whole);
    await refuses();
  });

  it('the checksum covers the version, the operation, the name of the list and what it held', async () => {
    const [id, whole] = await interrupted();
    const { asciiJson, sha256 } = jest.requireActual('../lib/backup/format') as typeof import('../lib/backup/format');
    const before = json(MANY);
    const signed = (own: string, covered: unknown[]) =>
      JSON.stringify({ t: 'vita-write', v: 2, id: own, key: TODAY, before, h: sha256(asciiJson(covered)) });
    expect(whole).toBe(signed(id, ['vita-write', 2, id, TODAY, before]));
    for (const less of [[2, id, TODAY, before], ['vita-write', id, TODAY, before], ['vita-write', 2, TODAY, before], ['vita-write', 2, id, before], ['vita-write', 2, id, TODAY]]) {
      files.writes = new Map([[id, signed(id, less)]]);
      await refuses();
    }
    // Consistent in itself, under a name VITA never gives one.
    files.writes = new Map([['Not One', signed('Not One', ['vita-write', 2, 'Not One', TODAY, before])]]);
    await refuses();
  });

  /** A copy VITA itself makes, of any list. */
  async function copyOf(key: string, rows: Row[], change: (rows: Row[]) => Row[]) {
    const mine = [native, files] as const;
    native.uninstall();
    native = installNativeStorage();
    files = memoryFiles();
    const app = await launch();
    await save(app, key, () => rows);
    native.faults.unheard = (each) => each === key;
    void save(app, key, change);
    await quiet();
    const copy = [...files.writes][0];
    native.uninstall();
    [native, files] = mine;
    return copy;
  }

  it.each([true, false])('all of them are checked before any is used (the damaged one last: %s)', async (after) => {
    // `copyOf` leaves another phone's storage installed, so it goes first.
    const [other, text] = await copyOf(PAST, MANY, without0);
    native = installNativeStorage();
    const [id, whole] = await interrupted();
    const damaged = [other, text.replace('private w1 ', 'private w9 ')] as const;
    files.writes = new Map(after ? [[id, whole], damaged] : [damaged, [id, whole]]);
    await refuses();
  });

  it('two that say different things about one list are both refused, and both kept', async () => {
    const [other, text] = await copyOf(TODAY, MANY.slice(4), without0);
    native = installNativeStorage();
    const [id, whole] = await interrupted();
    files.writes = new Map([[id, whole], [other, text]]);
    await refuses();
  });

  it('two that say the same are used, and neither is left', async () => {
    const [other, text] = await copyOf(TODAY, MANY, without0);
    native = installNativeStorage();
    const [id, whole] = await interrupted();
    files.writes = new Map([[id, whole], [other, text]]);
    const app = await launch('reload');
    expect(app.found).toBe('here');
    expect(ids(stored(TODAY))).toEqual(ids(MANY));
    expect(files.writes.size).toBe(0);
    expect(await save(app, TODAY, (rows) => [...rows, row('new')])).toBe(true);
    expect(files.writes.size).toBe(0);
  });

  it('a whole one is used exactly as it was, whatever characters are in it', async () => {
    const app = await launch();
    const odd = [...MANY, { id: 'odd', text: 'café 水 💧 "\\\n\u2028 \ud83d end' }];
    await save(app, TODAY, () => odd);
    const before = native.disk.files.get(TODAY);
    native.faults.unheard = (key) => key === TODAY;
    void save(app, TODAY, without0);
    await quiet();
    native.faults.unheard = () => false;
    expect((await launch('reload')).found).toBe('here');
    expect(native.disk.files.get(TODAY)).toBe(before);
    expect(files.writes.size).toBe(0);
  });

  describe('left by an earlier development version, which could not be checked', () => {
    it('it is not used where the phone says something else, and is kept', async () => {
      const [id] = await interrupted();
      files.writes.set(id, older(TODAY, json(MANY)));
      await refuses();
    });

    it.each(['damaged so that it still looks whole', 'about a list that is not there'])('nor when it is %s', async (how) => {
      const [id] = await interrupted();
      files.writes.set(id, how.startsWith('damaged') ? older(PAST, json(MANY)) : older('vita:v1:water:log:2026-12-29', json(MANY)));
      await refuses();
    });

    it('where the phone says the same, VITA opens and nothing is different', async () => {
      await cutOff(without0);
      native.faults.writeFile = () => false;
      files.writes = new Map([[[...files.writes.keys()][0], older(TODAY, json(MANY))]]);
      // iOS still answers with what it could not store, so that is not yet so.
      expect((await launch('reload')).found).toBe('unknown');
      expect(ids(stored(TODAY))).toEqual(ids(MANY));
      expect(files.writes.size).toBe(1);
      expect((await launch('restart')).found).toBe('here');
      expect(ids(stored(TODAY))).toEqual(ids(MANY));
      expect(files.writes.size).toBe(0);
    });
  });

  it.each(['damaged', 'older', 'unreadable'])('deleting everything takes one that is %s too, and does not call that certain', async (how) => {
    const [id, whole] = await interrupted();
    if (how === 'damaged') files.writes.set(id, whole.replace('private w1 ', 'private w9 '));
    if (how === 'older') files.writes.set(id, older(TODAY, json(MANY)));
    if (how === 'unreadable') files.fail('readWrite');
    native.faults.removeFile = () => true;
    files.deletion = '{"t":"vita-deletion","v":1}';
    const app = await launch();
    expect(app.deletion).toBe('values-unknown');
    expect(readable()).toEqual([]);
    expect(files.writes.size).toBe(0);
    expect(app.found).toBe('here');
  });
});
