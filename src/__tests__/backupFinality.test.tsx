/**
 * Codex's findings R1 and R2 on 4d1bc7c: nothing on the recovery screen may
 * give up what could still be put back, and a finished restore may never roll
 * back over something recorded after it, whatever became of its marker.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../lib/haptics', () => ({ vitaHaptic: () => undefined }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert } from 'react-native';
import { act, type ReactTestRenderer } from 'react-test-renderer';
import { RestoreRecovery } from '../features/settings/RestoreRecovery';
import { checkBackup, createBackup, previousFolder, recoverInterruptedRestore, restoreBackup } from '../lib/backup';
import { todayLogDate } from '../lib/daily';
import { isRestoreUnresolved } from '../lib/daily/writeGate';
import { createWaterEntry } from '../lib/water';
import { image, memoryFiles, resetRestoreState, type MemoryFiles } from './backupHarness';
import { launch, put, quit, settle } from './safetyHarness';

const TODAY = todayLogDate();
const WATER = `vita:v1:water:log:${TODAY}`;
const ORIGINAL = image(5);

async function everything(files: MemoryFiles) {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith('vita:v1:')).sort();
  return {
    values: Object.fromEntries(await AsyncStorage.multiGet(keys)),
    images: Object.fromEntries([...(files.folders.get('photos') ?? new Map())].sort()),
  };
}

/** The same photo name on both sides, so the wrong bytes under the right record would show. */
async function ready() {
  const files = memoryFiles();
  const photo = { id: 'p', journeyId: 'j1', file: 'j1/p.jpg' };
  await put('vita:v1:journey:photos', [{ ...photo, note: 'backup' }]);
  files.folders.set('photos', new Map([['j1/p.jpg', image(1)]]));
  const made = await createBackup(files, '1.0.0');
  const fromBackup = await everything(files);
  await AsyncStorage.clear();
  await put('vita:v1:journey:photos', [{ ...photo, note: 'here' }]);
  files.folders.set('photos', new Map([['j1/p.jpg', ORIGINAL]]));
  return { files, backup: await checkBackup(files, made.uri), fromBackup, before: await everything(files) };
}

/** Mounts the real providers and tries to record a drink. */
async function tryToRecord(id: string) {
  const { app } = await launch();
  let added = false;
  await act(async () => {
    added = await app().water.addEntry({ ...createWaterEntry({ amount: 8, unit: 'floz' }), id, logDate: TODAY });
  });
  await quit();
  return added;
}

let alert: jest.SpyInstance;
beforeEach(async () => {
  await AsyncStorage.clear();
  resetRestoreState();
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
});
afterEach(async () => {
  alert.mockRestore();
  await quit();
});

describe('R1: the recovery screen', () => {
  /** Presses everything it offers, and agrees to all that asks but deleting everything (see `recoveryDeletion.test.tsx`). */
  async function pressEverything(tree: ReactTestRenderer) {
    const labels = new Set<string>(
      tree.root
        .findAll((node) => typeof node.props.onPress === 'function' && typeof node.props.label === 'string')
        .map((node) => node.props.label as string),
    );
    for (const label of labels) {
      const [button] = tree.root.findAll((node) => typeof node.props.onPress === 'function' && node.props.label === label);
      await act(async () => button.props.onPress());
      await settle();
      for (const call of alert.mock.calls.splice(0)) {
        for (const choice of (call[2] ?? []) as { style?: string; onPress?: () => void }[]) {
          if (choice.style !== 'cancel' && choice.style !== 'destructive') await act(async () => choice.onPress?.());
          await settle();
        }
      }
    }
    return labels;
  }

  it('keeps the journal and the set-aside originals through anything it offers, then Try Again puts them back', async () => {
    const { files, backup, before } = await ready();
    files.fail('writeMarker');
    // The images go aside and the backup's come in; then no move works.
    files.fail('move', 3);
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    const journal = files.journal;

    const { tree } = await launch(<RestoreRecovery files={files} />);
    const offered = await pressEverything(tree);
    expect(files.journal).toBe(journal);
    expect(files.folders.get(previousFolder(backup.id))?.get('j1/p.jpg')).toBe(ORIGINAL);
    expect(isRestoreUnresolved()).toBe(true);
    expect([...offered]).toEqual(['Try Again', 'Delete Everything']);

    files.fail('move', 1, 0);
    await pressEverything(tree);
    expect(await everything(files)).toEqual(before);
    expect(isRestoreUnresolved()).toBe(false);
  });

  it('keeps everything when the journal itself cannot be trusted', async () => {
    const { files, backup } = await ready();
    files.fail('writeMarker');
    files.fail('move', 3);
    await restoreBackup(files, backup);
    files.journal = files.journal!.slice(0, -20);
    const [journal, now] = [files.journal, await everything(files)];

    const { tree } = await launch(<RestoreRecovery files={files} />);
    await pressEverything(tree);
    expect(files.journal).toBe(journal);
    expect(files.folders.get(previousFolder(backup.id))?.get('j1/p.jpg')).toBe(ORIGINAL);
    expect(await everything(files)).toEqual(now);
    expect(isRestoreUnresolved()).toBe(true);
    await quit();
    expect(await tryToRecord('meanwhile')).toBe(false);
  });
});

describe('R2: a finished restore whose journal could not be deleted', () => {
  const MARKERS: [string, (files: MemoryFiles, id: string) => void][] = [
    ['still valid', () => undefined],
    ['damaged', (files, id) => files.markers.set(id, files.markers.get(id)!.slice(0, 20))],
    ['missing', (files, id) => files.markers.delete(id)],
  ];

  it.each(MARKERS)('never loses a record VITA accepted afterwards, with its marker %s', async (_what, change) => {
    const { files, backup, fromBackup } = await ready();
    files.fail('removeJournal');
    await restoreBackup(files, backup);
    expect(await everything(files)).toEqual(fromBackup);

    const accepted = await tryToRecord('after');
    const now = await everything(files);
    change(files, backup.id);
    files.fail('removeJournal', 1, 0);
    resetRestoreState();
    await recoverInterruptedRestore(files);

    if (accepted) expect(await AsyncStorage.getItem(WATER)).toContain('after');
    expect(await everything(files)).toEqual(now);
  });
  it('changes nothing when its marker is damaged and what is stored is no longer the backup', async () => {
    const { files, backup } = await ready();
    files.fail('removeJournal');
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    files.markers.set(backup.id, 'damaged');
    // However it got there.
    await put(WATER, [{ id: 'newer' }]);
    const [now, journal] = [await everything(files), files.journal];
    files.fail('removeJournal', 1, 0);
    resetRestoreState();
    expect(await recoverInterruptedRestore(files)).toBe('untrusted');
    expect(await everything(files)).toEqual(now);
    expect(files.journal).toBe(journal);
    expect(files.folders.get(previousFolder(backup.id))?.get('j1/p.jpg')).toBe(ORIGINAL);
    expect(await tryToRecord('more')).toBe(false);
  });

  it('accepts records again once its journal is gone, and later launches leave them alone', async () => {
    const { files, backup } = await ready();
    files.fail('removeJournal', 1, 1);
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    expect(await recoverInterruptedRestore(files)).toBe('restored');
    expect(await tryToRecord('after')).toBe(true);
    const now = await everything(files);
    expect(await recoverInterruptedRestore(files)).toBeNull();
    expect(await everything(files)).toEqual(now);
  });

  it('does not take a deletion’s word for it that the journal is gone', async () => {
    const { files, backup } = await ready();
    files.removeJournal = async () => undefined;
    expect(await restoreBackup(files, backup)).toBe('unresolved');
    expect(await tryToRecord('after')).toBe(false);
  });
});
