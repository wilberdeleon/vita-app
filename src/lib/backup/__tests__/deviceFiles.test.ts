/**
 * The phone's side of a backup, over a stand-in for `expo-file-system` that
 * behaves as its iOS source does: moving onto a folder that exists puts one
 * inside the other, writes can append, and reads come in pieces.
 */

const mockDisk = new Map<string, Uint8Array | 'dir'>();
/** What the system picker hands over, and whether VITA can then take it. */
const mockPick: { uri: string | null; fails: boolean } = { uri: null, fails: false };
/** What a file's `move` waits for, or fails with, around the moment it lands. */
const mockMove = { before: async () => {}, after: async () => {} };

jest.mock('expo-file-system', () => {
  const join = (...parts: (string | { uri: string })[]) =>
    parts
      .map((part) => (typeof part === 'string' ? part : part.uri))
      .join('/')
      .replace(/^file:\/+/, 'file:///')
      .replace(/([^:/])\/+/g, '$1/')
      .replace(/\/$/, '');
  const under = (root: string) => [...mockDisk.keys()].filter((path) => path.startsWith(`${root}/`));
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(...parts);
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return mockDisk.get(this.uri) === 'dir';
    }
    get parentDirectory() {
      return new Directory(this.uri.split('/').slice(0, -1).join('/'));
    }
    create() {
      const parts = this.uri.split('/');
      for (let i = 3; i <= parts.length; i += 1) mockDisk.set(parts.slice(0, i).join('/'), 'dir');
    }
    delete() {
      for (const path of [this.uri, ...under(this.uri)]) mockDisk.delete(path);
    }
    list() {
      return under(this.uri)
        .filter((path) => !path.slice(this.uri.length + 1).includes('/'))
        .map((path) => (mockDisk.get(path) === 'dir' ? new Directory(path) : new File(path)));
    }
    async move(destination: Directory) {
      const target = destination.exists ? `${destination.uri}/${this.name}` : destination.uri;
      for (const path of [this.uri, ...under(this.uri)]) {
        mockDisk.set(target + path.slice(this.uri.length), mockDisk.get(path)!);
        mockDisk.delete(path);
      }
    }
  }
  class File {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(...parts);
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return mockDisk.get(this.uri) instanceof Uint8Array;
    }
    get parentDirectory() {
      return new Directory(this.uri.split('/').slice(0, -1).join('/'));
    }
    create() {
      mockDisk.set(this.uri, new Uint8Array());
    }
    delete() {
      mockDisk.delete(this.uri);
    }
    get size() {
      return (mockDisk.get(this.uri) as Uint8Array | undefined)?.length ?? null;
    }
    // An AsyncFunction in Expo's iOS source: nothing has moved when it returns.
    async move(destination: File) {
      if (mockPick.fails) throw new Error('move failed');
      await mockMove.before();
      // As on iOS: a file is never moved onto one that exists.
      if (mockDisk.has(destination.uri)) throw new Error('destination exists');
      mockDisk.set(destination.uri, mockDisk.get(this.uri)!);
      mockDisk.delete(this.uri);
      this.uri = destination.uri;
      await mockMove.after();
    }
    async copy(destination: File) {
      if (mockPick.fails) throw new Error('copy failed');
      mockDisk.set(destination.uri, mockDisk.get(this.uri)!);
    }
    static async pickFileAsync() {
      return mockPick.uri === null ? { canceled: true, result: null } : { canceled: false, result: new File(mockPick.uri) };
    }
    async write(content: string, options: { encoding?: string; append?: boolean } = {}) {
      const bytes = options.encoding === 'base64' ? Uint8Array.from(Buffer.from(content, 'base64')) : Uint8Array.from(Buffer.from(content, 'utf8'));
      const before = options.append ? (mockDisk.get(this.uri) as Uint8Array) : new Uint8Array();
      mockDisk.set(this.uri, Uint8Array.from([...before, ...bytes]));
    }
    async text() {
      return Buffer.from(mockDisk.get(this.uri) as Uint8Array).toString('utf8');
    }
    async base64() {
      return Buffer.from(mockDisk.get(this.uri) as Uint8Array).toString('base64');
    }
    async digest() {
      return require('crypto').createHash('sha256').update(mockDisk.get(this.uri)).digest('hex').toUpperCase();
    }
    open() {
      const bytes = mockDisk.get(this.uri) as Uint8Array;
      let offset = 0;
      return {
        readBytes: async (length: number) => bytes.slice(offset, (offset += length)),
        close: () => undefined,
      };
    }
  }
  return {
    Directory,
    File,
    Paths: { document: new Directory('file:///app/Documents'), cache: new Directory('file:///app/Library/Caches'), availableDiskSpace: 1e12 },
  };
});

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { checkBackup, createBackup, restoreBackup } from '../backup';
import { deleteEverything, resumeDeletion } from '../deletion';
import { deviceBackupFiles as files, discardPickedBackup, pickBackupFile, previousFolder, stagedFolder } from '../files';
import { MAX_LINE_CHARS } from '../format';

const photo = (seed: number, size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 13 + seed) % 256);

beforeEach(async () => {
  mockDisk.clear();
  mockMove.before = async () => {};
  mockMove.after = async () => {};
  await AsyncStorage.clear();
});

it('round-trips records and images larger than one read, through the real file code', async () => {
  const big = photo(1, 3_000_000);
  mockDisk.set('file:///app/Documents/journey-photos', 'dir');
  mockDisk.set('file:///app/Documents/journey-photos/j1', 'dir');
  mockDisk.set('file:///app/Documents/journey-photos/j1/a.jpg', big);
  mockDisk.set('file:///app/Documents/journey-photos/j1/b.png', photo(2, 10));
  await AsyncStorage.setItem('vita:v1:journey:weight', JSON.stringify([{ id: 'w', note: 'Ça — ✓ 体重' }]));

  const made = await createBackup(files, '1.0.0');
  expect(made.uri).toMatch(/^file:\/\/\/app\/Library\/Caches\/vita-backup\/[a-z0-9]{12,40}\/VITA backup .*\.vitabackup$/);
  // Plain ASCII, whatever the records say.
  expect([...(mockDisk.get(made.uri) as Uint8Array)].every((byte) => byte < 128)).toBe(true);

  await AsyncStorage.clear();
  mockDisk.set('file:///app/Documents/journey-photos/j1/a.jpg', photo(9, 5));
  const backup = await checkBackup(files, made.uri);
  expect(await restoreBackup(files, backup)).toBe('restored');

  expect(mockDisk.get('file:///app/Documents/journey-photos/j1/a.jpg')).toEqual(big);
  expect(mockDisk.get('file:///app/Documents/journey-photos/j1/b.png')).toEqual(photo(2, 10));
  expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toBe(JSON.stringify([{ id: 'w', note: 'Ça — ✓ 体重' }]));
  // Nothing set aside or staged is left.
  expect([...mockDisk.keys()].filter((path) => path.includes('vita-restore/'))).toEqual([]);

  await files.discardBackup(made.uri);
  expect(mockDisk.has(made.uri)).toBe(false);
});

it('starts each backup in an empty folder, so no earlier one lingers', async () => {
  const first = await createBackup(files, '1.0.0', new Date(2026, 0, 1));
  const second = await createBackup(files, '1.0.0', new Date(2026, 0, 2));
  expect(mockDisk.has(first.uri)).toBe(false);
  expect(mockDisk.has(second.uri)).toBe(true);
});

const ID = 'abcdefghijkl0123';

it('never moves a folder into one that already exists', async () => {
  mockDisk.set('file:///app/Documents/journey-photos', 'dir');
  mockDisk.set('file:///app/Documents/vita-restore', 'dir');
  mockDisk.set(`file:///app/Documents/vita-restore/${ID}`, 'dir');
  mockDisk.set(`file:///app/Documents/vita-restore/${ID}/previous`, 'dir');
  await expect(files.move('photos', previousFolder(ID))).rejects.toThrow('already there');
  expect(mockDisk.get('file:///app/Documents/journey-photos')).toBe('dir');
});

it('keeps each restore in its own folder, and refuses an id that could be a path', async () => {
  await files.writeBase64(stagedFolder(ID), 'j1/a.jpg', Buffer.from([1, 2, 3]).toString('base64'));
  expect(mockDisk.has(`file:///app/Documents/vita-restore/${ID}/staged/j1/a.jpg`)).toBe(true);
  expect(await files.operations()).toEqual([ID]);
  await files.writeMarker(ID, 'done');
  expect(await files.readMarker(ID)).toBe('done');
  await files.removeOperation(ID);
  expect([...mockDisk.keys()].filter((path) => path.includes(ID))).toEqual([]);
  await expect(files.writeBase64(stagedFolder('../../x'), 'j1/a.jpg', 'AA==')).rejects.toThrow();
  await expect(files.removeOperation('..')).rejects.toThrow();
});

it('publishes a journal only where none is, by renaming it into place', async () => {
  await files.publishJournal('{"one":1}');
  expect(await files.readJournal()).toBe('{"one":1}');
  expect(mockDisk.has('file:///app/Documents/vita-restore/journal.next')).toBe(false);
  await expect(files.publishJournal('{"two":2}')).rejects.toThrow();
  expect(await files.readJournal()).toBe('{"one":1}');
  await files.removeJournal();
  expect(await files.readJournal()).toBeNull();
});

it('deletes only backups it wrote itself', async () => {
  const made = await createBackup(files, '1.0.0');
  mockDisk.set('file:///app/Library/Caches/other.vitabackup', Uint8Array.from([1]));
  await files.discardBackup('file:///app/Library/Caches/other.vitabackup');
  expect(mockDisk.has('file:///app/Library/Caches/other.vitabackup')).toBe(true);
  await files.clearOutgoing();
  expect(mockDisk.has(made.uri)).toBe(false);
  expect(mockDisk.has('file:///app/Library/Caches/other.vitabackup')).toBe(true);
});

it('stops reading a file with a line longer than any of VITA’s', async () => {
  mockDisk.set('file:///app/tmp/huge', Uint8Array.from(Buffer.from(`${'x'.repeat(MAX_LINE_CHARS + 2)}`)));
  const reader = await files.openBackup('file:///app/tmp/huge');
  await expect(reader.next()).rejects.toThrow(/larger than VITA can check/);
}, 30_000);

describe('R3: publishing the journal', () => {
  const JOURNAL = 'file:///app/Documents/vita-restore/journal.json';
  const ASIDE = 'file:///app/Documents/vita-restore/journal.next';

  it('waits for a slow move before saying it is published', async () => {
    let land!: () => void;
    const landing = new Promise<void>((resolve) => (land = resolve));
    mockMove.before = () => landing;
    let settled = false;
    const publishing = files.publishJournal('{"one":1}').finally(() => (settled = true));
    publishing.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    land();
    await publishing;
    expect(await files.readJournal()).toBe('{"one":1}');
    expect(mockDisk.has(ASIDE)).toBe(false);
  });

  it.each(['before', 'after'] as const)('leaves no journal when the move fails %s it lands', async (when) => {
    mockMove[when] = async () => {
      throw new Error('move failed');
    };
    await expect(files.publishJournal('{"one":1}')).rejects.toThrow('move failed');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mockDisk.has(JOURNAL)).toBe(false);
    expect(mockDisk.has(ASIDE)).toBe(false);
  });

  it.each(['before', 'after'] as const)('changes nothing when a restore’s journal move fails %s it lands', async (when) => {
    const [mine, theirs] = [photo(1, 50), photo(2, 50)];
    const image = 'file:///app/Documents/journey-photos/j1/a.jpg';
    mockDisk.set('file:///app/Documents/journey-photos', 'dir');
    mockDisk.set('file:///app/Documents/journey-photos/j1', 'dir');
    mockDisk.set(image, theirs);
    await AsyncStorage.setItem('vita:v1:journey:weight', '["backup"]');
    const backup = await checkBackup(files, (await createBackup(files, '1.0.0')).uri);
    mockDisk.set(image, mine);
    await AsyncStorage.setItem('vita:v1:journey:weight', '["here"]');
    mockMove[when] = async () => {
      throw new Error('move failed');
    };
    expect(await restoreBackup(files, backup)).toBe('unchanged');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mockDisk.get(image)).toEqual(mine);
    expect(await AsyncStorage.getItem('vita:v1:journey:weight')).toBe('["here"]');
    expect(mockDisk.has(JOURNAL)).toBe(false);
  });
});

describe('deleting everything', () => {
  const REQUEST = 'file:///app/Documents/vita-deletion.json';
  const folder = (path: string) => {
    const parts = path.split('/');
    for (let i = 3; i <= parts.length; i += 1) mockDisk.set(parts.slice(0, i).join('/'), 'dir');
  };
  const file = (path: string) => {
    folder(path.split('/').slice(0, -1).join('/'));
    mockDisk.set(path, photo(3, 20));
  };
  const OWN = [
    'file:///app/Documents/journey-photos/j1/a.jpg',
    'file:///app/Documents/journey-photos/stray.jpg',
    'file:///app/Documents/journey-photos/j1/deeper/still/b.jpg',
    'file:///app/Documents/vita-restore/journal.json',
    'file:///app/Documents/vita-restore/journal.next',
    `file:///app/Documents/vita-restore/${ID}/previous/j1/a.jpg`,
    'file:///app/Documents/vita-restore/Not An Operation/x.jpg',
    'file:///app/Library/Caches/vita-backup/VITA backup 2026-01-01 0000.vitabackup',
    'file:///app/Library/Caches/ImagePicker/9F.jpg',
    'file:///app/Library/Caches/vita-chosen/abc/chosen',
    'file:///app/Library/Caches/vita-chosen/abc/renamed to anything.zip',
  ];
  const OTHERS = [
    'file:///app/Documents/mine.pdf',
    'file:///app/Documents/journey-photos-of-another-app/a.jpg',
    'file:///app/Documents/My backup.vitabackup',
    'file:///app/Library/Caches/com.apple.something/data',
    'file:///app/tmp/com.vita-Inbox/holiday.jpg',
    'file:///app/tmp/host.exp.Exponent-Inbox/another project.vitabackup',
    'file:///app/Library/Caches/another-project/theirs.vitabackup',
    'file:///app/tmp/elsewhere/VITA backup.vitabackup',
    'file:///private/iCloud/VITA backup.vitabackup',
  ];
  const paths = () => [...mockDisk].filter(([, value]) => value !== 'dir').map(([path]) => path).sort();

  it('deletes every file in VITA’s own folders, known to it or not, and no other', async () => {
    [...OWN, ...OTHERS].forEach(file);
    await AsyncStorage.setItem('vita:v1:journey:weight', '[]');
    expect(await deleteEverything(files)).toBe('deleted');
    expect(paths()).toEqual([...OTHERS].sort());
    for (const path of OTHERS) expect(mockDisk.get(path)).toEqual(photo(3, 20));
    for (const name of ['Documents/journey-photos', 'Documents/vita-restore', 'Library/Caches/vita-backup', 'Library/Caches/ImagePicker']) {
      expect(mockDisk.has(`file:///app/${name}`)).toBe(false);
    }
  });

  it('works on a phone where none of the folders was ever made', async () => {
    folder('file:///app/tmp');
    expect(await deleteEverything(files)).toBe('deleted');
    expect(paths()).toEqual([]);
  });

  it('stores the request whole before deleting, waiting for iOS to move it into place', async () => {
    OWN.forEach(file);
    let land!: () => void;
    mockMove.before = () => new Promise<void>((resolve) => (land = resolve));
    const deleting = deleteEverything(files);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(paths()).toEqual([...OWN, `${REQUEST}.next`].sort());
    land();
    await deleting;
    expect(paths()).toEqual([]);
  });

  it.each(['before', 'after'] as const)('when the request’s move fails %s it lands, does only what the phone then says', async (when) => {
    OWN.forEach(file);
    mockMove[when] = async () => {
      throw new Error('move failed');
    };
    const outcome = await deleteEverything(files);
    // Landed: it is there, whole, so it counts. Not landed: nothing may be deleted.
    expect(outcome).toBe(when === 'after' ? 'deleted' : 'unchanged');
    expect(paths()).toEqual(when === 'after' ? [] : [...OWN].sort());
    mockMove[when] = async () => {};
    expect(await resumeDeletion(files)).toBeNull();
  });

  it('does not say it is done when a folder is still listed', async () => {
    OWN.forEach(file);
    const remove = mockDisk.delete.bind(mockDisk);
    mockDisk.delete = (path) => (path.includes('ImagePicker') ? false : remove(path));
    expect(await deleteEverything(files)).toBe('unresolved');
    expect(mockDisk.has(REQUEST)).toBe(true);
    mockDisk.delete = remove;
    expect(await resumeDeletion(files)).toBe('deleted');
    expect(paths()).toEqual([]);
  });
});

describe('the file that says records were kept here', () => {
  const NOTE = 'file:///app/Documents/vita-installed.json';

  it.each(['before', 'after'] as const)('is never taken for missing, or lost, when replacing it stops %s the new one is moved', async (when) => {
    await files.publishInstalled('first');
    mockMove[when] = async () => {
      throw new Error('VITA closed');
    };
    await expect(files.publishInstalled('second')).rejects.toThrow();
    mockMove[when] = async () => {};
    expect(await files.readInstalled()).toBe('second');
    await files.publishInstalled('third');
    expect(await files.readInstalled()).toBe('third');
    expect(mockDisk.has(`${NOTE}.next`)).toBe(false);
    await files.removeInstalled();
    expect(await files.readInstalled()).toBeNull();
  });

  it('keeps the only copy when the next one cannot be written', async () => {
    await files.publishInstalled('first');
    mockDisk.set(`${NOTE}.next`, mockDisk.get(NOTE)!);
    mockDisk.delete(NOTE);
    mockMove.before = async () => {
      throw new Error('move failed');
    };
    await expect(files.publishInstalled('second')).rejects.toThrow();
    mockMove.before = async () => {};
    expect(await files.readInstalled()).toBe('first');
  });
});

describe('what a value held, until a change to it is confirmed', () => {
  const FOLDER = 'file:///app/Documents/vita-writes';

  it('is kept whole, found again, and seen to be gone', async () => {
    expect(await files.keptWrites()).toEqual([]);
    await files.keepWrite('one', 'held before');
    await files.keepWrite('two', 'also held');
    expect((await files.keptWrites()).sort()).toEqual(['one', 'two']);
    expect(await files.readWrite('one')).toBe('held before');
    await files.dropWrite('one');
    expect(await files.keptWrites()).toEqual(['two']);
    await files.clearOwned('writes');
    expect(await files.ownedLeft('writes')).toBe(false);
    expect(await files.keptWrites()).toEqual([]);
  });

  it('is not taken for kept when VITA closed before it was moved into place', async () => {
    let moving = false;
    mockMove.before = () => {
      moving = true;
      return new Promise(() => undefined);
    };
    void files.keepWrite('one', 'held before');
    while (!moving) await new Promise((resolve) => setTimeout(resolve, 0));
    mockMove.before = async () => {};
    expect(mockDisk.has(`${FOLDER}/one.new`)).toBe(true);
    expect(await files.keptWrites()).toEqual([]);
  });

  it('says so when it could not be put in place', async () => {
    mockMove.before = async () => {
      throw new Error('move failed');
    };
    await expect(files.keepWrite('one', 'held before')).rejects.toThrow();
    mockMove.before = async () => {};
    expect(await files.keptWrites()).toEqual([]);
  });

  it('a first evidence file that was cut short is not taken for damaged evidence', async () => {
    let moving = false;
    mockMove.before = () => {
      moving = true;
      return new Promise(() => undefined);
    };
    void files.publishInstalled('cut short');
    while (!moving) await new Promise((resolve) => setTimeout(resolve, 0));
    mockMove.before = async () => {};
    expect(await files.readInstalled()).toBeNull();
    await files.publishInstalled('first');
    expect(await files.readInstalled()).toBe('first');
  });
});

describe('copies of a backup that iOS makes', () => {
  const INBOX = 'file:///app/tmp/host.exp.Exponent-Inbox';
  const CHOSEN = 'file:///app/Library/Caches/vita-chosen/';
  const bytes = (text: string) => Uint8Array.from(Buffer.from(text, 'utf8'));
  const BACKUP = bytes('{"t":"vita-backup","v":2,"createdAt":"2026-12-01T00:00:00.000Z","app":"1.0.0"}\n');
  const filesNow = () => [...mockDisk].filter(([, value]) => value !== 'dir').map(([path]) => path).sort();
  beforeEach(() => {
    for (const path of ['file:///app/tmp', INBOX]) mockDisk.set(path, 'dir');
    mockPick.fails = false;
  });
  afterEach(() => {
    mockPick.fails = false;
  });

  it('is VITA’s own from the moment it is chosen, whatever it is called, and goes with everything else', async () => {
    mockDisk.set(`${INBOX}/theirs.vitabackup`, bytes('another project’s'));
    for (const name of ['VITA backup.vitabackup', 'renamed.txt', 'no extension']) {
      mockDisk.set(`${INBOX}/${name}`, BACKUP);
      mockPick.uri = `${INBOX}/${name}`;
      const chosen = (await pickBackupFile())!;
      expect(chosen.startsWith(CHOSEN)).toBe(true);
      expect(mockDisk.get(chosen)).toEqual(BACKUP);
      expect(mockDisk.has(mockPick.uri)).toBe(false);
    }
    expect(await deleteEverything(files)).toBe('deleted');
    expect(filesNow()).toEqual([`${INBOX}/theirs.vitabackup`]);
    expect(mockDisk.get(`${INBOX}/theirs.vitabackup`)).toEqual(bytes('another project’s'));
  });

  it.each(['mine.vitabackup', 'renamed.zip'])('one found there is reported, not deleted: %s', async (name) => {
    mockDisk.set(`${INBOX}/${name}`, BACKUP);
    expect(await deleteEverything(files)).toBe('copies-left');
    expect(mockDisk.get(`${INBOX}/${name}`)).toEqual(BACKUP);
  });

  it('says it cannot tell when one there cannot be read', async () => {
    mockDisk.set(`${INBOX}/locked`, null as never);
    const get = mockDisk.get.bind(mockDisk);
    mockDisk.get = (path) => {
      if (path === `${INBOX}/locked`) return undefined;
      return get(path);
    };
    expect(await deleteEverything(files)).toBe('copies-unknown');
    mockDisk.get = get;
  });

  it('leaves nothing behind when it cannot be taken, and never touches an original', async () => {
    mockDisk.set(`${INBOX}/a.vitabackup`, BACKUP);
    mockPick.uri = `${INBOX}/a.vitabackup`;
    mockPick.fails = true;
    await expect(pickBackupFile()).rejects.toThrow();
    expect(filesNow()).toEqual([]);
    const original = 'file:///private/iCloud/a.vitabackup';
    mockDisk.set(original, BACKUP);
    mockPick.uri = original;
    await expect(pickBackupFile()).rejects.toThrow();
    mockPick.fails = false;
    await discardPickedBackup((await pickBackupFile())!);
    await discardPickedBackup(original);
    expect(filesNow()).toEqual([original]);
  });

  it('one chosen before everything was deleted, but handed over after, is not kept', async () => {
    mockDisk.set(`${INBOX}/a.vitabackup`, BACKUP);
    mockPick.uri = `${INBOX}/a.vitabackup`;
    const picking = pickBackupFile();
    const refused = expect(picking).rejects.toThrow();
    const { forgetSession } = jest.requireActual('../../daily/safeList');
    forgetSession();
    await refused;
    expect(filesNow()).toEqual([]);
  });

  it('a late cleanup of one never touches the next, though both had the same name', async () => {
    mockPick.uri = `${INBOX}/same.vitabackup`;
    mockDisk.set(mockPick.uri, BACKUP);
    const first = (await pickBackupFile())!;
    mockDisk.set(mockPick.uri, BACKUP);
    const second = (await pickBackupFile())!;
    await discardPickedBackup(first);
    await discardPickedBackup(first);
    expect(filesNow()).toEqual([second]);

    const at = new Date(2026, 0, 1);
    const old = await createBackup(files, '1.0.0', at);
    const made = await createBackup(files, '1.0.0', at);
    expect(made.name).toBe(old.name);
    await files.discardBackup(old.uri);
    expect(mockDisk.has(made.uri)).toBe(true);
  });
});
