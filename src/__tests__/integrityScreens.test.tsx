/**
 * What a person is told, and what is really stored, when their records are
 * still loading, cannot be read, contradict each other, or fail to change.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
const mockHaptic = jest.fn();
jest.mock('../lib/haptics', () => ({ vitaHaptic: (event: string) => mockHaptic(event) }));
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  router: { back: jest.fn(), push: jest.fn(), replace: jest.fn(), dismissTo: jest.fn(), dismissAll: jest.fn(), canDismiss: () => true },
  Redirect: () => null,
  useLocalSearchParams: () => mockParams,
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { router } from 'expo-router';
import { Alert, Text } from 'react-native';
import { act, type ReactTestRenderer } from 'react-test-renderer';
import JourneyTab from '../app/(vita)/(tabs)/journey';
import EditFood from '../app/(vita)/fuel/entry/[id]';
import FuelSetup from '../app/(vita)/fuel/setup';
import PhotoDetail from '../app/(vita)/journey/photo/[id]';
import StartJourney from '../app/(vita)/journey/start';
import PeptideActivity from '../app/(vita)/peptides/activity';
import CustomPeptide from '../app/(vita)/peptides/custom';
import Peptides from '../app/(vita)/peptides/index';
import PeptideLogDetail from '../app/(vita)/peptides/log/[id]';
import RoutineDetail from '../app/(vita)/peptides/routine/[id]';
import RoutineMonth from '../app/(vita)/peptides/routine/[id]/month';
import NutritionGoals from '../app/(vita)/settings/nutrition-goals';
import Units from '../app/(vita)/settings/units';
import EditWater from '../app/(vita)/water/entry/[id]';
import WaterGoal from '../app/(vita)/water/goal';
import { shiftLogDate, todayLogDate } from '../lib/daily';
import { createEntry, type VitaFood } from '../lib/nutrition';
import { createPeptideSetup } from '../lib/peptides';
import { createWaterEntry } from '../lib/water';
import { breakStorage, copiedPhotos, holdStorage, launch, photoFiles, put, quit, raw, repairStorage, settle, stored } from './safetyHarness';

const TODAY = todayLogDate();
const YESTERDAY = shiftLogDate(TODAY, -1);
const STAMP = new Date(`${TODAY}T00:00:01`).toISOString();
const TARGETS = 'vita:v1:targets';
const GOAL = 'vita:v1:water:goal';
const PREFS = 'vita:v1:water:prefs';
const LOG = `vita:v1:peptides:log:${TODAY}`;
const DAYS = `vita:v1:peptides:routine:log:${TODAY}`;

const flat = (value: unknown): string =>
  Array.isArray(value) ? value.map(flat).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const words = (tree: ReactTestRenderer) =>
  tree.root
    .findAllByType(Text)
    .map((node) => flat(node.props.children))
    .join('\n');
const pressable = (tree: ReactTestRenderer, label: string | RegExp) =>
  tree.root.findAll(
    (node) =>
      typeof node.props.onPress === 'function' &&
      (typeof label === 'string' ? node.props.accessibilityLabel === label : label.test(node.props.accessibilityLabel ?? '')),
  );
async function press(tree: ReactTestRenderer, label: string | RegExp) {
  const target =
    pressable(tree, label)[0] ??
    // A toast's action is named by its text.
    tree.root.findAll(
      (node) => typeof node.props.onPress === 'function' && node.findAllByType(Text).some((text) => flat(text.props.children) === label),
    )[0];
  await act(async () => target.props.onPress());
  await settle();
}
const field = (tree: ReactTestRenderer, label: RegExp) =>
  tree.root.findAll((node) => typeof node.props.onChangeText === 'function' && label.test(node.props.accessibilityLabel ?? ''))[0];
const type = (tree: ReactTestRenderer, label: RegExp, text: string) => act(async () => field(tree, label).props.onChangeText(text));
const json = async (key: string) => JSON.parse((await raw(key))!);

beforeEach(async () => {
  mockParams = {};
  jest.clearAllMocks();
  await AsyncStorage.clear();
  copiedPhotos.clear();
});
afterEach(async () => {
  repairStorage();
  jest.restoreAllMocks();
  await quit();
});

describe('goal screens', () => {
  it.each([
    ['Set up Fuel', <FuelSetup key="f" />],
    ['Nutrition Goals', <NutritionGoals key="n" />],
  ])('%s: Save does nothing until the stored goals are known', async (_name, screen) => {
    await put(TARGETS, { calories: 1300 });
    const release = holdStorage('getItem', (key) => key === TARGETS);
    const { app, tree } = await launch(screen);
    expect(app().nutrition.status).toBe('loading');
    await press(tree, 'Save goals');
    release();
    await settle();
    expect(await json(TARGETS)).toEqual({ calories: 1300 });
    expect(app().nutrition.targets).toEqual({ calories: 1300 });
    expect(field(tree, /calorie/i).props.value).toBe('1300');
  });

  it.each([
    ['Set up Fuel', <FuelSetup key="f" />],
    ['Nutrition Goals', <NutritionGoals key="n" />],
  ])('%s: goals that cannot be read are not offered as blank, and not replaced', async (_name, screen) => {
    await put(TARGETS, '{"calories"');
    const { tree } = await launch(screen);
    expect(words(tree)).toMatch(/couldn't (be loaded|load)/);
    expect(words(tree)).not.toContain('replaces');
    if (field(tree, /calorie/i)) await type(tree, /calorie/i, '2000');
    for (const button of pressable(tree, 'Save goals').slice(0, 1)) await act(async () => button.props.onPress());
    await settle();
    expect(await raw(TARGETS)).toBe('{"calories"');
    expect(words(tree)).not.toContain('Goals saved');
  });

  it('setting only a water goal in Fuel setup leaves nutrition goals VITA cannot read alone, and the other way round', async () => {
    await put(TARGETS, '{"calories"');
    const { tree } = await launch(<FuelSetup />);
    await type(tree, /water goal/i, '64');
    await press(tree, 'Save goals');
    expect(await raw(TARGETS)).toBe('{"calories"');
    expect(await json(GOAL)).toEqual({ amount: 64, unit: 'floz' });
  });

  it('the water goal screen waits for, and never replaces, a goal it has not read', async () => {
    await put(GOAL, { amount: 82, unit: 'floz' });
    const release = holdStorage('getItem', (key) => key === GOAL);
    const { tree } = await launch(<WaterGoal />);
    await type(tree, /water goal/i, '10');
    await press(tree, /^(Set|Save) goal$/);
    release();
    await settle();
    expect(await json(GOAL)).toEqual({ amount: 82, unit: 'floz' });
    await quit();

    await put(GOAL, '{"amount"');
    const damaged = await launch(<WaterGoal />);
    if (field(damaged.tree, /water goal/i)) await type(damaged.tree, /water goal/i, '10');
    for (const button of pressable(damaged.tree, /^(Set|Save) goal$/).slice(0, 1)) await act(async () => button.props.onPress());
    await settle();
    expect(await raw(GOAL)).toBe('{"amount"');
  });

  it.each([
    [{ amount: 82, unit: 'floz' }, 'ml'],
    [{ amount: 2000, unit: 'ml' }, 'floz'],
    [{ amount: 3, unit: 'l' }, 'cup'],
  ])('an untouched water goal of %j is stored exactly as it was when Water shows %s', async (goal, unit) => {
    await put(GOAL, goal);
    await put(PREFS, { unit });
    const { tree } = await launch(<FuelSetup />);
    await type(tree, /calorie/i, '2100');
    await press(tree, 'Save goals');
    expect(await json(GOAL)).toEqual(goal);
    expect(await json(TARGETS)).toEqual({ calories: 2100 });
  });

  it('shows the water goal in the unit on the label, and reads an edit in that unit', async () => {
    await put(GOAL, { amount: 82, unit: 'floz' });
    await put(PREFS, { unit: 'ml' });
    const { tree } = await launch(<FuelSetup />);
    expect(field(tree, /water goal in mL/i).props.value).toBe('2425');
    await type(tree, /water goal/i, '2500');
    await press(tree, 'Save goals');
    expect(await json(GOAL)).toEqual({ amount: 2500, unit: 'ml' });
  });

  it('keeps the same goal through any number of unit changes', async () => {
    await put(GOAL, { amount: 82, unit: 'floz' });
    const { app, tree } = await launch(<FuelSetup />);
    for (const unit of ['ml', 'cup', 'l', 'ml', 'floz', 'l'] as const) {
      await act(async () => void (await app().water.setUnit(unit)));
      await press(tree, 'Save goals');
      expect(await json(GOAL)).toEqual({ amount: 82, unit: 'floz' });
    }
  });

  it('says so when the goal was saved but the unit was not', async () => {
    await put(GOAL, { amount: 64, unit: 'cup' });
    const { tree } = await launch(<WaterGoal />);
    breakStorage('setItem', (key) => key === PREFS);
    await type(tree, /water goal/i, '9');
    await press(tree, /^(Set|Save) goal$/);
    expect(await json(GOAL)).toEqual({ amount: 9, unit: 'cup' });
    expect(words(tree)).toMatch(/unit/i);
    expect(words(tree)).toMatch(/couldn't/);
  });

  it('says so when a unit could not be changed in Settings', async () => {
    const { tree } = await launch(<Units />);
    breakStorage('setItem', (key) => key === PREFS);
    await press(tree, /mL|millilit/i);
    expect(words(tree)).toMatch(/couldn't save/);
  });
});

describe('peptide history that cannot be read', () => {
  const setup = createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active');
  const entry = (id: string, day = TODAY) => ({
    id,
    setupId: setup.id,
    definitionId: setup.definitionId,
    logDate: day,
    loggedAt: new Date(`${day}T00:00:01`).toISOString(),
    amount: { authoredAmount: 2, authoredUnit: 'mg', amountMcg: 2000 },
    createdAt: STAMP,
    updatedAt: STAMP,
  });
  beforeEach(() => put('vita:v1:peptides:setups', [setup]));

  it('a dose on a day that cannot be read is unavailable, not deleted', async () => {
    await put(LOG, '[{');
    mockParams = { id: 'a' };
    const { tree } = await launch(<PeptideLogDetail />);
    expect(words(tree)).not.toContain('no longer available');
    expect(words(tree)).not.toContain('deleted already');
    expect(words(tree)).toMatch(/couldn't be loaded/);

    await put(LOG, [entry('a')]);
    await press(tree, 'Try again');
    expect(words(tree)).toContain('Semaglutide');
  });

  it('a healthy dose stays open and editable while another day is damaged', async () => {
    await put(LOG, '[{');
    await put(`vita:v1:peptides:log:${YESTERDAY}`, [entry('b', YESTERDAY)]);
    mockParams = { id: 'b' };
    const { tree } = await launch(<PeptideLogDetail />);
    expect(words(tree)).toContain('Semaglutide');
    expect(pressable(tree, 'Save changes').length).toBeGreaterThan(0);
  });

  it.each([
    ['is damaged', '[{'],
    ['holds an answer VITA does not understand', JSON.stringify([{ id: 'x', setupId: setup.id, state: 'partly' }])],
  ])('a day whose answer %s is unavailable, not unanswered', async (_why, damaged) => {
    await put(DAYS, damaged);
    mockParams = { id: setup.id };
    for (const screen of [<RoutineDetail key="r" />, <Peptides key="p" />]) {
      const { tree } = await launch(screen);
      expect(pressable(tree, /^Mark .* as (taken|skipped)$/)).toHaveLength(0);
      expect(words(tree)).not.toContain('Scheduled today');
      expect(words(tree)).not.toMatch(/1 scheduled today|All answered/);
      expect(words(tree)).toMatch(/Today's answer couldn't be loaded|Couldn't load/);
      await quit();
    }
    expect(await raw(DAYS)).toBe(damaged);
  });

  it('offers today again once it can be read', async () => {
    await put(DAYS, '[{');
    mockParams = { id: setup.id };
    const { tree } = await launch(<RoutineDetail />);
    await AsyncStorage.removeItem(DAYS);
    await press(tree, 'Try again');
    expect(pressable(tree, /^Mark .* as taken$/).length).toBeGreaterThan(0);
  });

  it('Recent activity does not say there is none when there may be', async () => {
    await put(LOG, '[{');
    mockParams = { id: setup.id };
    const { tree } = await launch(<RoutineDetail />);
    expect(words(tree)).not.toContain('No activity yet');
  });

  it('a month with a day VITA cannot read is not counted as unanswered', async () => {
    await put(DAYS, JSON.stringify([{ id: 'x', setupId: setup.id, state: 'partly' }]));
    mockParams = { id: setup.id };
    for (const screen of [<RoutineMonth key="m" />, <PeptideActivity key="a" />]) {
      const { tree } = await launch(screen);
      expect(words(tree)).toMatch(/couldn't (be loaded|load)/i);
      await quit();
    }
  });

  it('a log screen left open does not save over, or delete, a newer version', async () => {
    await put(LOG, [entry('a')]);
    mockParams = { id: 'a' };
    const { app, tree } = await launch(<PeptideLogDetail />);
    await type(tree, /^Notes/i, 'old screen');
    const newer = { authoredAmount: 3, authoredUnit: 'mg' as const, loggedAt: entry('a').loggedAt };
    await act(async () => void (await app().peptides.updateLog('a', newer)));
    const before = await raw(LOG);

    await press(tree, 'Save changes');
    expect(words(tree)).toMatch(/has changed since you opened it/);
    expect(router.back).not.toHaveBeenCalled();
    expect(field(tree, /^Notes/i).props.value).toBe('old screen');
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await press(tree, 'Delete log');
    await act(async () => alert.mock.calls[0][2]![1].onPress!());
    await settle();
    expect(await raw(LOG)).toBe(before);
  });

  it('a Taken sheet left open does not replace an answer given since', async () => {
    mockParams = { id: setup.id };
    const { app, tree } = await launch(<RoutineDetail />);
    await press(tree, /^Mark .* as taken$/);
    await act(async () => void (await app().peptides.markSkipped(setup.id, TODAY)));
    const before = await raw(DAYS);
    await type(tree, /^Amount/i, '3');
    const [confirm] = tree.root.findAll((node) => node.props.label === 'Confirm Taken' && typeof node.props.onPress === 'function');
    await act(async () => confirm.props.onPress());
    await settle();
    expect(words(tree)).toMatch(/has changed since you opened it/);
    expect(await raw(DAYS)).toBe(before);
    expect(await raw(LOG)).toBeNull();
  });

  it('after a clear that stopped halfway, says so, and a different dose is refused inside the open sheet', async () => {
    const original = entry('a');
    await put(LOG, [original]);
    await put(DAYS, [{ id: 's', setupId: setup.id, logDate: TODAY, state: 'taken', linkedLogId: 'a', createdAt: STAMP, updatedAt: STAMP }]);
    mockParams = { id: setup.id };
    const { tree } = await launch(<RoutineDetail />);
    const repairs = [breakStorage('removeItem', (key) => key === LOG), breakStorage('setItem', (key) => key === DAYS)];
    await press(tree, /^Change today's status/);
    expect(words(tree)).toContain('Check your records before trying again.');
    expect(words(tree)).not.toContain('Nothing was changed');
    repairs.reverse().forEach((repair) => repair());

    await press(tree, /^Mark .* as taken$/);
    await type(tree, /^Amount/i, '3');
    const [confirm] = tree.root.findAll((node) => node.props.label === 'Confirm Taken' && typeof node.props.onPress === 'function');
    await act(async () => confirm.props.onPress());
    await settle();
    expect(words(tree)).toContain('A dose from an unfinished change is still saved on this day');
    expect(field(tree, /^Amount/i).props.value).toBe('3');
    expect(await stored(LOG)).toEqual([original]);
    expect(await raw(DAYS)).toBeNull();
  });

  it('explains why a planned dose’s date cannot change, and keeps what was typed', async () => {
    await put(LOG, [entry('a')]);
    await put(DAYS, [{ id: 's', setupId: setup.id, logDate: TODAY, state: 'taken', linkedLogId: 'a', createdAt: STAMP, updatedAt: STAMP }]);
    mockParams = { id: 'a' };
    const { tree } = await launch(<PeptideLogDetail />);
    await type(tree, /^Date/i, YESTERDAY);
    await press(tree, 'Save changes');
    expect(words(tree)).toMatch(/planned day/);
    expect(field(tree, /^Date/i).props.value).toBe(YESTERDAY);
    expect(router.back).not.toHaveBeenCalled();
  });
});

it('Custom Peptide: trying again after a failure makes one peptide, not two', async () => {
  const { tree } = await launch(<CustomPeptide />);
  await type(tree, /name/i, 'My blend');
  const repair = breakStorage('setItem', (key) => key === 'vita:v1:peptides:setups');
  await press(tree, 'Continue');
  expect(router.dismissTo).not.toHaveBeenCalled();
  repair();
  await press(tree, 'Continue');
  expect(router.dismissTo).toHaveBeenCalled();
  expect(await stored('vita:v1:peptides:customdefs')).toHaveLength(1);
  expect(await stored('vita:v1:peptides:setups')).toHaveLength(1);
});

describe('Journeys that cannot be shown', () => {
  it('are not presented as having none', async () => {
    await put('vita:v1:journey:journeys', [{ id: 'x', name: 'From elsewhere', status: 'paused' }]);
    for (const screen of [<JourneyTab key="t" />, <StartJourney key="s" />]) {
      const { tree } = await launch(screen);
      expect(words(tree)).not.toContain('Start a New Journey');
      expect(words(tree)).not.toContain('Name your Journey');
      expect(words(tree)).toMatch(/can't be shown/);
      await quit();
    }
  });
});

describe('a photo that could not be completely deleted', () => {
  it('is never reported as deleted', async () => {
    await put('vita:v1:journey:journeys', [
      { id: 'j1', name: 'C', startDate: shiftLogDate(TODAY, -3), plannedEndDate: shiftLogDate(TODAY, 9), status: 'active', createdAt: STAMP },
    ]);
    await put('vita:v1:journey:photos', [{ id: 'p', journeyId: 'j1', file: 'j1/p.jpg', takenAt: STAMP, createdAt: STAMP }]);
    copiedPhotos.add('j1/p.jpg');
    photoFiles.removalFails = true;
    mockParams = { id: 'p' };
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const { tree } = await launch(<PhotoDetail />);
    await press(tree, 'Delete this progress photo');
    await act(async () => alert.mock.calls[0][2]![1].onPress!());
    await settle();
    expect(router.back).not.toHaveBeenCalled();
    expect(alert.mock.calls[1][1]).toMatch(/still/);
    expect(await stored('vita:v1:journey:photos')).toHaveLength(1);
  });
});

describe('Undo that does not work says so', () => {
  const oats: VitaFood = {
    vitaId: 'vita-custom:oats',
    source: 'vita-custom',
    sourceId: 'oats',
    name: 'Oats',
    servings: [{ label: '1 cup', quantity: 1, unit: 'cup', nutrition: { calories: 300, protein: 10, carbs: 54, fat: 5 } }],
    defaultServingIndex: 0,
    isCustom: true,
    fetchedAt: STAMP,
  };

  it.each([
    ['food', () => createEntry({ food: oats, servingIndex: 0, quantity: 1, meal: 'Breakfast' }), `vita:v1:foodlog:${TODAY}`, <EditFood key="f" />, /Remove/],
    ['water', () => createWaterEntry({ amount: 8, unit: 'floz' }), `vita:v1:water:log:${TODAY}`, <EditWater key="w" />, /^Remove entry$/],
  ])('%s', async (_name, make, key, screen, remove) => {
    const entry = make();
    await put(key, [entry]);
    mockParams = { id: entry.id };
    const { tree } = await launch(screen);
    await press(tree, remove);
    expect(await raw(key)).toBeNull();
    breakStorage('setItem', (candidate) => candidate === key);
    await press(tree, 'Undo');
    expect(await raw(key)).toBeNull();
    expect(words(tree)).toMatch(/couldn't (undo|put)/i);
  });
});
