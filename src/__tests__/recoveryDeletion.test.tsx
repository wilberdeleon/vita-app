/**
 * The way out of a restore that can never be settled: deleting everything from
 * its own screen. Through the whole app, over made-up records.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
jest.mock('expo-router', () => ({
  Stack: Object.assign(() => null, { Screen: () => null }),
  router: { back: jest.fn(), push: jest.fn() },
  Redirect: () => null,
  useLocalSearchParams: () => ({}),
}));
jest.mock('../lib/backup/files', () => {
  const { memoryFiles } = jest.requireActual('./backupHarness');
  return { ...jest.requireActual('../lib/backup/files'), deviceBackupFiles: memoryFiles() };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import RootLayout from '../app/_layout';
import { checkBackup, createBackup, restoreBackup } from '../lib/backup';
import { deviceBackupFiles } from '../lib/backup/files';
import { writeJson } from '../lib/daily';
import { forgetSession } from '../lib/daily/safeList';
import { deletionState, isRestoreUnresolved } from '../lib/daily/writeGate';
import { WaterProvider } from '../lib/water';
import { image, resetRestoreState, restoreLeftovers, type MemoryFiles } from './backupHarness';
import { put, settle } from './safetyHarness';

const files = deviceBackupFiles as MemoryFiles;
const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((node) => flat(node.props.children)).join('\n');
const handler = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll((node) => typeof node.props.onPress === 'function' && node.props.label === label)[0].props.onPress as () => void;
const press = async (tree: ReactTestRenderer, label: string) => {
  await act(async () => handler(tree, label)());
  await settle();
};
type Choice = { text: string; style?: string; onPress?: () => void };
const answer = async (text: string) => {
  const choices = alert.mock.calls[alert.mock.calls.length - 1][2] as Choice[];
  await act(async () => choices.find((choice) => choice.text === text)!.onPress?.());
  await settle();
  await settle();
};
const isOpen = (tree: ReactTestRenderer) => tree.root.findAllByType(WaterProvider).length > 0;
const keys = async () => [...(await AsyncStorage.getAllKeys())].sort();

const trees: ReactTestRenderer[] = [];
/** iOS starts the app. */
async function open() {
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
  forgetSession();
  resetRestoreState();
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

const never = { fail: [Infinity, 0] as const };
const repair = () => {
  for (const name of Object.keys(files) as (keyof MemoryFiles)[]) if (typeof files[name] === 'function' && name !== 'fail') files.fail(name as never, ...never.fail);
};

let alert: jest.SpyInstance;
let saved: string;
/** A restore stopped with its images set aside, and its journal unusable. */
async function stuck(how: 'damaged' | 'older' = 'damaged') {
  await put('vita:v1:journey:weight', [{ id: 'old', loggedAt: '2026-12-01T08:00:00.000Z', weightKg: 80, enteredUnit: 'kg' }]);
  await AsyncStorage.setItem('someone-else', 'theirs');
  files.folders.set('photos', new Map([['j1/old.jpg', image(1)]]));
  const backup = await createBackup(files, '1.0.0');
  saved = files.backups.get(backup.uri)!;
  files.backups.set('memory://saved-by-the-person', saved);
  const checked = await checkBackup(files, backup.uri);
  files.fail('writeMarker');
  files.fail('move', 3);
  expect(await restoreBackup(files, checked)).toBe('unresolved');
  repair();
  files.journal = how === 'damaged' ? files.journal!.slice(0, -20) : files.journal!.replace('"v":3', '"v":2');
  expect(restoreLeftovers(files).length).toBeGreaterThan(0);
}

beforeEach(async () => {
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  files.folders.clear();
  files.backups.clear();
  files.markers.clear();
  files.journal = null;
  files.deletion = null;
  files.installed = null;
  repair();
  resetRestoreState();
});
afterEach(async () => {
  alert.mockRestore();
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
});

const everythingGone = async () => {
  expect((await keys()).filter((key) => key.startsWith('vita:') && key !== 'vita:installed')).toEqual([]);
  expect(files.folders.size).toBe(0);
  expect(restoreLeftovers(files)).toEqual([]);
  expect([files.journal, files.deletion]).toEqual([null, null]);
};

for (const how of ['damaged', 'older'] as const) {
  it(`a ${how} journal: a confirmed deletion takes everything, and only then does VITA open`, async () => {
    await stuck(how);
    const tree = await open();
    expect(words(tree)).toContain('A restore isn’t finished');
    await press(tree, 'Try Again');
    expect(isRestoreUnresolved()).toBe(true);

    await press(tree, 'Delete Everything');
    const [title, text, choices] = alert.mock.calls[alert.mock.calls.length - 1] as [string, string, Choice[]];
    expect(title).toBe('Delete everything in VITA?');
    expect(text).toMatch(/every record and photo.*everything it kept to finish or undo the restore.*can’t be undone/);
    expect(choices.map(({ text: label, style }) => [label, style])).toEqual([['Cancel', 'cancel'], ['Delete Everything', 'destructive']]);
    expect(files.deletion).toBeNull();

    await answer('Delete Everything');
    await everythingGone();
    expect(isOpen(tree)).toBe(true);
    expect([isRestoreUnresolved(), deletionState()]).toEqual([false, null]);
    expect(await AsyncStorage.getItem('someone-else')).toBe('theirs');
    expect(files.backups.get('memory://saved-by-the-person')).toBe(saved);
    // And that backup can be restored afterwards.
    let outcome!: string;
    await act(async () => void (outcome = await restoreBackup(files, await checkBackup(files, 'memory://saved-by-the-person'))));
    expect(outcome).toBe('restored');
    expect(files.folders.get('photos')?.get('j1/old.jpg')).toBe(image(1));
  });
}

it('Cancel, and pressing the button any number of times, changes nothing', async () => {
  await stuck();
  const tree = await open();
  const before = [await keys(), files.journal, [...files.folders.keys()]];
  for (let i = 0; i < 3; i += 1) {
    await press(tree, 'Delete Everything');
    await answer('Cancel');
  }
  expect([await keys(), files.journal, [...files.folders.keys()]]).toEqual(before);
  expect(isOpen(tree)).toBe(false);
});

it('if the request cannot be stored, nothing is deleted and the restore is still there to settle', async () => {
  await stuck();
  const tree = await open();
  const before = [await keys(), files.journal, [...files.folders.keys()]];
  files.fail('publishDeletion');
  await press(tree, 'Delete Everything');
  await answer('Delete Everything');
  expect(words(tree)).toContain('Nothing was deleted');
  expect([await keys(), files.journal, [...files.folders.keys()]]).toEqual(before);
  expect(isRestoreUnresolved()).toBe(true);
  expect(isOpen(tree)).toBe(false);
});

it('a confirmation left open while Try Again settles the restore deletes nothing', async () => {
  await stuck();
  const whole = files.journal;
  const tree = await open();
  await press(tree, 'Delete Everything');
  const choices = alert.mock.calls[alert.mock.calls.length - 1][2] as Choice[];
  // Its journal can be used after all.
  files.journal = `${whole!}`;
  await act(async () => {
    forgetSession();
    choices[1].onPress!();
  });
  await settle();
  expect(files.deletion).toBeNull();
  expect((await keys()).some((key) => key.startsWith('vita:v1:'))).toBe(true);
});

describe('interrupted or failing at any point', () => {
  const STEPS = ['clearOwned', 'ownedLeft', 'otherBackupCopies', 'removeInstalled', 'readInstalled', 'removeDeletion', 'readDeletion'] as const;
  for (const step of STEPS) {
    for (const at of [1, 2, 4]) {
      it(`${step}, call ${at}: nothing can be recorded until it is all gone, at the next launch if need be`, async () => {
        await stuck();
        const tree = await open();
        await press(tree, 'Delete Everything');
        files.fail(step, at, Infinity);
        await answer('Delete Everything');
        if (deletionState() !== null) {
          expect(isOpen(tree)).toBe(false);
          await expect(writeJson('vita:v1:water:goal', 1)).rejects.toThrow(/hasn't finished deleting/);
          // The app closes there, and what failed works again.
          repair();
          const asked = files.deletion !== null;
          const next = await open();
          // Without the request, nothing was deleted: the restore is there as before.
          expect([isOpen(next), isRestoreUnresolved(), files.journal !== null]).toEqual(asked ? [true, false, false] : [false, true, true]);
        }
        repair();
        if (isRestoreUnresolved()) return expect(files.folders.size).toBeGreaterThan(0);
        await everythingGone();
        expect(await AsyncStorage.getItem('someone-else')).toBe('theirs');
      });
    }
  }
});
