/**
 * Settings › Delete Everything, and the screen that stands in for the app
 * until it is done: what they say, and what is stored afterwards.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
jest.mock('expo-router', () => ({
  Stack: Object.assign(() => null, { Screen: () => null }),
  router: { back: jest.fn(), push: jest.fn(), replace: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn(), canDismiss: () => true },
  Redirect: () => null,
  useLocalSearchParams: () => ({}),
}));
jest.mock('../lib/backup/files', () => {
  const { memoryFiles } = jest.requireActual('./backupHarness');
  return { ...jest.requireActual('../lib/backup/files'), deviceBackupFiles: memoryFiles() };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { Alert, Text } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import RootLayout from '../app/_layout';
import DeleteEverythingScreen from '../app/(vita)/settings/delete';
import Settings from '../app/(vita)/settings/index';
import { deviceBackupFiles } from '../lib/backup/files';
import { deletionState } from '../lib/daily/writeGate';
import { WaterProvider } from '../lib/water';
import { image, resetRestoreState, type MemoryFiles } from './backupHarness';
import { launch, put, quit, settle } from './safetyHarness';

const files = deviceBackupFiles as MemoryFiles;
const REQUEST = '{"t":"vita-deletion","v":1}';
const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) =>
  tree.root
    .findAllByType(Text)
    .map((node) => flat(node.props.children))
    .join('\n');
const button = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll(
    (node) => typeof node.props.onPress === 'function' && (node.props.accessibilityLabel === label || node.props.label === label || node.props.title === label),
  );
async function press(tree: ReactTestRenderer, label: string) {
  await act(async () => button(tree, label)[0].props.onPress());
  await settle();
}
async function answer(text: string) {
  const buttons = alert.mock.calls[alert.mock.calls.length - 1][2] as { text: string; onPress?: () => void }[];
  await act(async () => buttons.find((option) => option.text === text)!.onPress?.());
  await settle();
}
const last = () => alert.mock.calls[alert.mock.calls.length - 1] as [string, string];
/** All but the mark that VITA has kept records here (`lib/backup/installed.ts`). */
const stored = async () =>
  Object.fromEntries(await AsyncStorage.multiGet([...(await AsyncStorage.getAllKeys())].filter((key) => key !== 'vita:installed').sort()));

/** The whole app, as iOS starts it. */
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
const appIsOpen = (tree: ReactTestRenderer) => tree.root.findAllByType(WaterProvider).length === 1;

let alert: jest.SpyInstance;
beforeEach(async () => {
  jest.clearAllMocks();
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  files.folders.clear();
  files.journal = null;
  files.deletion = null;
  files.markers.clear();
  for (const name of ['clearOwned', 'readDeletion', 'publishDeletion', 'removeDeletion'] as const) files.fail(name, 1, 0);
  resetRestoreState();
  await put('vita:v1:journey:weight', [{ id: 'w', loggedAt: '2026-12-01T08:00:00.000Z', weightKg: 80, enteredUnit: 'kg' }]);
  await put('unrelated', 'kept');
  files.folders.set('photos', new Map([['j1/p.jpg', image(1)]]));
});
afterEach(async () => {
  alert.mockRestore();
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
  await quit();
});

it('is reached from Settings, and offers a backup first', async () => {
  const settings = await launch(<Settings />);
  await press(settings.tree, 'Delete Everything');
  expect(router.push).toHaveBeenCalledWith('/settings/delete');
  const { tree } = await launch(<DeleteEverythingScreen />);
  await press(tree, 'Create a Backup First');
  expect(router.push).toHaveBeenLastCalledWith('/settings/backup');
});

it('says what goes and what it cannot reach, and does nothing until confirmed', async () => {
  const before = await stored();
  const { tree } = await launch(<DeleteEverythingScreen />);
  expect(words(tree)).toMatch(/Records VITA can’t read or show/);
  expect(words(tree)).toMatch(/display and unit settings/);
  expect(words(tree)).toMatch(/Backups you saved or shared/);
  expect(words(tree)).toMatch(/photo library/);
  await press(tree, 'Delete Everything');
  expect(last()[1]).toMatch(/can’t be undone/);
  await answer('Cancel');
  expect(await stored()).toEqual(before);
  expect(files.folders.has('photos')).toBe(true);
  expect(files.deletion).toBeNull();
});

it('deletes everything once confirmed, says so, and the app opens empty', async () => {
  const app = await start();
  expect(appIsOpen(app)).toBe(true);
  const { tree } = await launch(<DeleteEverythingScreen />);
  await press(tree, 'Delete Everything');
  await answer('Delete Everything');
  expect(last()[0]).toBe('Everything was deleted');
  expect(await stored()).toEqual({ unrelated: 'kept' });
  expect(files.folders.size).toBe(0);
  expect(appIsOpen(app)).toBe(true);
  // Mounting afresh stored nothing of its own.
  await settle();
  expect(await stored()).toEqual({ unrelated: 'kept' });
});

it.each([
  ['left', 'Your records were deleted, but a backup copy remains', /still has a temporary copy of a VITA backup/],
  ['unknown', 'Your records were deleted', /couldn’t check iOS’s temporary files/],
] as const)('does not say everything was deleted when a copy of a backup is %s', async (copies, title, body) => {
  for (const atLaunch of [false, true]) {
    alert.mockClear();
    files.otherCopies = copies;
    if (atLaunch) {
      files.deletion = REQUEST;
      await start();
    } else {
      const { tree } = await launch(<DeleteEverythingScreen />);
      await press(tree, 'Delete Everything');
      await answer('Delete Everything');
    }
    expect(last()[0]).toBe(title);
    expect(last()[1]).toMatch(body);
    expect(await stored()).toEqual({ unrelated: 'kept' });
  }
  files.otherCopies = 'none';
});

it('says nothing was deleted when it could not begin, and stays where it was', async () => {
  const before = await stored();
  files.fail('publishDeletion');
  const { tree } = await launch(<DeleteEverythingScreen />);
  await press(tree, 'Delete Everything');
  await answer('Delete Everything');
  expect(words(tree)).toMatch(/Nothing was deleted, and you can try again/);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(await stored()).toEqual(before);
  expect(deletionState()).toBeNull();
});

it('replaces the app while unfinished, never says it was deleted, and finishes on Try Again', async () => {
  const app = await start();
  files.fail('clearOwned');
  const { tree } = await launch(<DeleteEverythingScreen />);
  await press(tree, 'Delete Everything');
  await answer('Delete Everything');
  expect(alert).toHaveBeenCalledTimes(1);
  expect(appIsOpen(app)).toBe(false);
  expect(words(app)).toContain('Deleting isn’t finished');
  await press(app, 'Try Again');
  expect(words(app)).toMatch(/still didn’t work/);
  expect(alert).toHaveBeenCalledTimes(1);
  files.fail('clearOwned', 1, 0);
  await press(app, 'Try Again');
  expect(last()[0]).toBe('Everything was deleted');
  expect(appIsOpen(app)).toBe(true);
  expect(files.folders.size).toBe(0);
});

it('finishes at launch, before a restore is recovered from its journal', async () => {
  files.deletion = REQUEST;
  files.journal = 'an old restore';
  const requestAtRead: (string | null)[] = [];
  const read = files.readJournal;
  files.readJournal = async () => {
    // The deletion itself reads it for the names of values it must reach.
    if (deletionState() !== 'running') requestAtRead.push(files.deletion);
    return read.call(files);
  };
  const app = await start();
  expect(last()[0]).toBe('Everything was deleted');
  expect(await stored()).toEqual({ unrelated: 'kept' });
  expect(files.journal).toBeNull();
  files.readJournal = read;
  expect(requestAtRead.length).toBeGreaterThan(0);
  expect(requestAtRead.every((request) => request === null)).toBe(true);
  expect(appIsOpen(app)).toBe(true);
});

it('stays on its own screen at launch while it cannot finish', async () => {
  files.deletion = REQUEST;
  files.fail('clearOwned');
  const app = await start();
  expect(words(app)).toContain('Deleting isn’t finished');
  expect(appIsOpen(app)).toBe(false);
  expect(alert).not.toHaveBeenCalled();
});

it('asks about a damaged request, and Keep My Records opens the app with everything there', async () => {
  const before = await stored();
  files.deletion = 'damaged';
  const app = await start();
  expect(words(app)).toContain('Did you ask to delete everything?');
  expect(appIsOpen(app)).toBe(false);
  await press(app, 'Delete Everything');
  await answer('Cancel');
  expect(await stored()).toEqual(before);
  await press(app, 'Keep My Records');
  expect(appIsOpen(app)).toBe(true);
  expect(await stored()).toEqual(before);
  expect(files.folders.has('photos')).toBe(true);
});

it('only checks again when it could not look for a request', async () => {
  const before = await stored();
  files.fail('readDeletion');
  const app = await start();
  expect(words(app)).toContain('VITA couldn’t check its storage');
  await press(app, 'Try Again');
  expect(words(app)).toMatch(/still didn’t work/);
  files.fail('readDeletion', 1, 0);
  await press(app, 'Try Again');
  expect(appIsOpen(app)).toBe(true);
  expect(await stored()).toEqual(before);
});
