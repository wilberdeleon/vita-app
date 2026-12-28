/**
 * A long value whose write failed, and could not be put back: what storage
 * answers then is not evidence. `storageReliability.test.tsx` runs the whole
 * app over a model of iOS's storage; here storage simply fails.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { UnsettledError, readJson, settleStorage, writeJson } from '../storage';

const KEY = 'vita:v1:journey:weight';
const long = (text: string) => text.repeat(1100);

it('reads as it was before, never as the write that may have landed, until it is settled', async () => {
  await writeJson(KEY, long('a'));
  const set = AsyncStorage.setItem as jest.Mock;
  const working = set.getMockImplementation()!;
  // Lands and reports failure; then nothing can be written at all.
  set.mockImplementationOnce(async (...args: unknown[]) => {
    await working(...args);
    throw new Error('disk full');
  });
  set.mockImplementation(async () => {
    throw new Error('disk full');
  });
  await expect(writeJson(KEY, long('b'))).rejects.toBeInstanceOf(UnsettledError);
  expect(await AsyncStorage.getItem(KEY)).toContain('b');
  expect(await readJson(KEY)).toBe(long('a'));
  await expect(writeJson(KEY, long('c'))).rejects.toThrow(/Nothing was changed/);
  await expect(settleStorage()).rejects.toThrow('disk full');

  set.mockImplementation(working);
  await settleStorage();
  expect(await AsyncStorage.getItem(KEY)).toBe(JSON.stringify(long('a')));
  await writeJson(KEY, long('c'));
  expect(await readJson(KEY)).toBe(long('c'));
});
