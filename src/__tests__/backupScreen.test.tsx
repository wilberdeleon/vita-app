/**
 * The Backup & Restore screen: what it says, what it asks, and what is stored
 * afterwards. The phone's files and share sheet are stood in for.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));
jest.mock('expo-router', () => ({
  router: { back: jest.fn(), push: jest.fn(), replace: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn(), canDismiss: () => true },
  Redirect: () => null,
  useLocalSearchParams: () => ({}),
}));
jest.mock('../lib/backup/files', () => {
  const { memoryFiles } = jest.requireActual('./backupHarness');
  return {
    deviceBackupFiles: memoryFiles(),
    pickBackupFile: jest.fn(),
    shareBackup: jest.fn(async () => undefined),
    discardPickedBackup: jest.fn(async () => undefined),
  };
});
jest.mock('../lib/backup/reload', () => ({ reloadEverything: jest.fn(), useDataGeneration: () => 0 }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { Alert, Text } from 'react-native';
import { act, type ReactTestRenderer } from 'react-test-renderer';
import BackupAndRestore from '../app/(vita)/settings/backup';
import Settings from '../app/(vita)/settings/index';
import { createBackup } from '../lib/backup';
import { deviceBackupFiles, discardPickedBackup, pickBackupFile, shareBackup } from '../lib/backup/files';
import { reloadEverything } from '../lib/backup/reload';
import { todayLogDate } from '../lib/daily';
import { image, type MemoryFiles } from './backupHarness';
import { launch, put, quit, settle } from './safetyHarness';

const files = deviceBackupFiles as MemoryFiles;
const TODAY = todayLogDate();
const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) =>
  tree.root
    .findAllByType(Text)
    .map((node) => flat(node.props.children))
    .join('\n');
async function press(tree: ReactTestRenderer, label: string) {
  const [target] = tree.root.findAll(
    (node) => typeof node.props.onPress === 'function' && (node.props.accessibilityLabel === label || node.props.label === label || node.props.title === label),
  );
  await act(async () => target.props.onPress());
  await settle();
}
/** Taps the button of the last alert shown. */
async function answer(alert: jest.SpyInstance, text: string) {
  const buttons = alert.mock.calls[alert.mock.calls.length - 1][2] as { text: string; onPress?: () => void }[];
  await act(async () => buttons.find((button) => button.text === text)!.onPress?.());
  await settle();
}
const stored = async () => Object.fromEntries(await AsyncStorage.multiGet([...(await AsyncStorage.getAllKeys())].sort()));

let alert: jest.SpyInstance;
beforeEach(async () => {
  jest.clearAllMocks();
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  await AsyncStorage.clear();
  files.folders.clear();
  files.backups.clear();
  files.journal = null;
  await put('vita:v1:journey:weight', [{ id: 'w', loggedAt: new Date().toISOString(), weightKg: 80, enteredUnit: 'kg' }]);
  await put(`vita:v1:water:log:${TODAY}`, [{ id: 'd', logDate: TODAY, loggedAt: new Date().toISOString(), amountMl: 500, enteredAmount: 500, enteredUnit: 'ml' }]);
  files.folders.set('photos', new Map([['j1/p.jpg', image(1)]]));
});
afterEach(async () => {
  alert.mockRestore();
  await quit();
});

it('is reached from Settings', async () => {
  const { tree } = await launch(<Settings />);
  await press(tree, 'Backup & Restore');
  expect(router.push).toHaveBeenCalledWith('/settings/backup');
});

it('says what a backup will hold, warns before making one, then hands it over and keeps no copy', async () => {
  const { tree } = await launch(<BackupAndRestore />);
  expect(words(tree)).toMatch(/Weigh-ins\s*1/);
  expect(words(tree)).toMatch(/Progress photos\s*1/);
  expect(words(tree)).toMatch(/Water entries\s*1/);

  await press(tree, 'Create Backup');
  expect(alert.mock.calls[0][1]).toMatch(/not encrypted/);
  expect(shareBackup).not.toHaveBeenCalled();
  await answer(alert, 'Create Backup');

  expect(shareBackup).toHaveBeenCalledWith(expect.stringMatching(/^memory:\/\/VITA backup .*\.vitabackup$/));
  expect(files.backups.size).toBe(0);
  expect(words(tree)).toMatch(/was created/);
});

it('checks a backup, shows what it holds, asks, then replaces everything with it', async () => {
  const other = await (async () => {
    await put('vita:v1:journey:journeys', [{ id: 'j', name: 'From before', startDate: TODAY, plannedEndDate: TODAY, status: 'completed', createdAt: new Date().toISOString(), completedAt: new Date().toISOString() }]);
    const made = await createBackup(files, '1.0.0');
    await AsyncStorage.removeItem('vita:v1:journey:journeys');
    return made;
  })();
  const inBackup = files.backups.get(other.uri)!;
  const before = await stored();
  (pickBackupFile as jest.Mock).mockResolvedValue(other.uri);
  const { tree } = await launch(<BackupAndRestore />);

  await press(tree, 'Restore from a Backup');
  expect(words(tree)).toMatch(/Made /);
  expect(words(tree)).toMatch(/Journeys\s*1/);
  expect(await stored()).toEqual(before);

  await press(tree, 'Replace everything with this backup');
  expect(alert.mock.calls[0][1]).toMatch(/can’t be undone/);
  expect(await stored()).toEqual(before);
  await answer(alert, 'Replace');

  expect(alert.mock.calls[1][0]).toBe('Backup restored');
  await answer(alert, 'OK');
  expect(reloadEverything).toHaveBeenCalled();
  expect(await AsyncStorage.getItem('vita:v1:journey:journeys')).toContain('From before');
  expect(files.backups.get(other.uri)).toBe(inBackup);
  expect(discardPickedBackup).toHaveBeenCalledWith(other.uri);
});

it('explains a damaged file, and changes nothing', async () => {
  files.backups.set('memory://broken', '{"t":"vita-backup","v":1,"createdAt":"2026-12-01T00:00:00.000Z","app":"1.0.0"}\n{"t":"key"');
  (pickBackupFile as jest.Mock).mockResolvedValue('memory://broken');
  const before = await stored();
  const { tree } = await launch(<BackupAndRestore />);
  await press(tree, 'Restore from a Backup');
  expect(words(tree)).toContain('This backup is damaged, so it was not used. Nothing was changed.');
  expect(await stored()).toEqual(before);
  expect(files.folders.has('staged')).toBe(false);
});

it('can be cancelled after checking, leaving everything as it was', async () => {
  const made = await createBackup(files, '1.0.0');
  (pickBackupFile as jest.Mock).mockResolvedValue(made.uri);
  const before = await stored();
  const { tree } = await launch(<BackupAndRestore />);
  await press(tree, 'Restore from a Backup');
  await press(tree, 'Cancel');
  expect(words(tree)).toContain('Create Backup');
  expect(files.folders.has('staged')).toBe(false);
  expect(await stored()).toEqual(before);
  expect(discardPickedBackup).toHaveBeenCalledWith(made.uri);
});

it('does nothing when no file is chosen', async () => {
  (pickBackupFile as jest.Mock).mockResolvedValue(null);
  const before = await stored();
  const { tree } = await launch(<BackupAndRestore />);
  await press(tree, 'Restore from a Backup');
  expect(words(tree)).toContain('Restore from a Backup');
  expect(await stored()).toEqual(before);
});
