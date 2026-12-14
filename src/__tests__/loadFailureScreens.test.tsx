/**
 * What a person sees when their records cannot be read or saved: that it
 * happened, that nothing was lost, and a way to try again. Never an empty
 * screen inviting them to start over, and never a confirmation.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
const mockHaptic = jest.fn();
jest.mock('../lib/haptics', () => ({ vitaHaptic: (event: string) => mockHaptic(event) }));
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  router: {
    back: jest.fn(),
    push: jest.fn(),
    replace: jest.fn(),
    dismissTo: jest.fn(),
    dismissAll: jest.fn(),
    canDismiss: () => true,
  },
  Redirect: () => null,
  useLocalSearchParams: () => mockParams,
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import type { ReactElement } from 'react';
import { Text } from 'react-native';
import { act, type ReactTestRenderer } from 'react-test-renderer';
import Fuel from '../app/(vita)/(tabs)/fuel';
import JourneyTab from '../app/(vita)/(tabs)/journey';
import FoodDetail from '../app/(vita)/fuel/food/[id]';
import StartJourney from '../app/(vita)/journey/start';
import LogPeptide from '../app/(vita)/peptides/setup/[id]/log';
import Peptides from '../app/(vita)/peptides/index';
import Water from '../app/(vita)/water/index';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { createEntry, type VitaFood } from '../lib/nutrition';
import { createPeptideSetup } from '../lib/peptides';
import { breakStorage, launch, put, quit, raw, repairStorage, settle } from './safetyHarness';

const TODAY = todayLogDate();
const NOTHING_LOST = "VITA hasn't changed or deleted anything you saved.";
const oats: VitaFood = {
  vitaId: 'vita-custom:oats',
  source: 'vita-custom',
  sourceId: 'oats',
  name: 'Oats',
  servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
  defaultServingIndex: 0,
  isCustom: true,
  fetchedAt: '2026-09-01T00:00:00.000Z',
};

const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) =>
  tree.root
    .findAllByType(Text)
    .map((node) => flat(node.props.children))
    .join('\n');
async function press(tree: ReactTestRenderer, label: string) {
  const [target] = tree.root.findAll(
    (node) => node.props.accessibilityLabel === label && typeof node.props.onPress === 'function',
  );
  await act(async () => target.props.onPress());
  await settle();
}

beforeEach(async () => {
  mockParams = {};
  mockHaptic.mockClear();
  await AsyncStorage.clear();
});
afterEach(async () => {
  repairStorage();
  await quit();
});

const journey = {
  id: 'j1',
  name: 'Winter Reset',
  startDate: shiftLogDate(TODAY, -5),
  plannedEndDate: shiftLogDate(TODAY, 20),
  status: 'active',
  createdAt: new Date().toISOString(),
};
const meal = () => createEntry({ food: oats, servingIndex: 0, quantity: 1, meal: 'Breakfast' });
const routine = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');

type Case = [name: string, key: string, records: () => unknown, screen: ReactElement, never: string, after: string];
const CASES: Case[] = [
  ['Journey', 'vita:v1:journey:journeys', () => [journey], <JourneyTab />, 'Start a New Journey', 'Winter Reset'],
  ['Fuel', `vita:v1:foodlog:${TODAY}`, () => [meal()], <Fuel />, 'No foods logged', '300'],
  [
    'Water',
    `vita:v1:water:log:${TODAY}`,
    () => [{ id: 'w', logDate: TODAY, loggedAt: new Date().toISOString(), amountMl: 237, enteredAmount: 8, enteredUnit: 'floz' }],
    <Water />,
    'Nothing logged yet',
    'Add Water',
  ],
  ['Peptides', 'vita:v1:peptides:setups', () => [routine], <Peptides />, 'No routines yet', 'Semaglutide'],
];

it.each(CASES)('%s says its records could not be loaded, and shows them after Try again', async (_name, key, records, screen, never, after) => {
  await put(key, records());
  const repair = breakStorage('getItem', (candidate) => candidate === key);
  const { tree } = await launch(screen);

  expect(words(tree)).toContain(NOTHING_LOST);
  expect(words(tree)).not.toContain(never);

  repair();
  await press(tree, 'Try again');
  expect(words(tree)).not.toContain(NOTHING_LOST);
  expect(words(tree)).toContain(after);
});

it('does not offer to start a Journey when one may already be active', async () => {
  await put('vita:v1:journey:journeys', '[{"id"');
  const { tree } = await launch(<StartJourney />);
  expect(words(tree)).toContain(NOTHING_LOST);
  expect(words(tree)).not.toContain('Name your Journey');
});

it('does not say a food was logged when it was not, and stays on the screen', async () => {
  await put('vita:v1:myfoods', [oats]);
  mockParams = { id: oats.vitaId, meal: 'Lunch' };
  const { tree } = await launch(<FoodDetail />);
  breakStorage('setItem', (key) => key.startsWith('vita:v1:foodlog:'));

  await press(tree, 'Add to Lunch');

  expect(words(tree)).toContain("We couldn't log that. Nothing was recorded.");
  expect(words(tree)).not.toContain('Logged ·');
  expect(router.dismissAll).not.toHaveBeenCalled();
  expect(await raw(`vita:v1:foodlog:${TODAY}`)).toBeNull();
});

it('does not say a peptide was logged when it was not, and keeps what was typed', async () => {
  await put('vita:v1:peptides:setups', [routine]);
  mockParams = { id: routine.id };
  const { tree } = await launch(<LogPeptide />);
  const amount = () =>
    tree.root.findAll(
      (node) => typeof node.props.onChangeText === 'function' && /^Amount/i.test(node.props.accessibilityLabel ?? ''),
    )[0];
  await act(async () => amount().props.onChangeText('2'));
  breakStorage('setItem', (key) => key.startsWith('vita:v1:peptides:log:'));

  await press(tree, 'Save log');

  expect(words(tree)).toContain("We couldn't save that. Nothing was recorded.");
  expect(words(tree)).not.toContain('Logged ·');
  expect(amount().props.value).toBe('2');
  expect(router.back).not.toHaveBeenCalled();
});

it('says inside the open sheet that a drink was not saved', async () => {
  mockParams = { add: '1' };
  const { tree } = await launch(<Water />);
  breakStorage('setItem', (key) => key.startsWith('vita:v1:water:log:'));
  const [eight] = tree.root.findAll(
    (node) => /^(Log|Add) 8/.test(node.props.accessibilityLabel ?? '') && typeof node.props.onPress === 'function',
  );
  await act(async () => eight.props.onPress());
  await settle();
  expect(words(tree)).toContain("We couldn't save that. Nothing was recorded — try again.");
  expect(mockHaptic).not.toHaveBeenCalledWith('confirm');
});
