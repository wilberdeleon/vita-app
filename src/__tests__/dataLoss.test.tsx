/**
 * Data-loss regressions, across every stored health collection.
 *
 * These run the real providers over the real AsyncStorage repositories, so
 * what is asserted is what would be on the user's device. The first three
 * describe failures reproduced in the December 2026 audit, where a single
 * new entry silently replaced a whole history and reported success.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ComponentType, PropsWithChildren } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { todayLogDate } from '../lib/daily';
import { WeightProvider, createWeightEntry, useWeight } from '../lib/journey';
import { NutritionProvider, createEntry, useNutrition, type VitaFood } from '../lib/nutrition';

const TODAY = todayLogDate();
const WEIGHT = 'vita:v1:journey:weight';
const FOOD_TODAY = `vita:v1:foodlog:${TODAY}`;

let tree: ReactTestRenderer | null = null;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });

async function mount<T>(Provider: ComponentType<PropsWithChildren>, useValue: () => T): Promise<() => T> {
  let value!: T;
  function Probe() {
    value = useValue();
    return null;
  }
  await act(async () => {
    tree = create(
      <Provider>
        <Probe />
      </Provider>,
    );
  });
  await settle();
  return () => value;
}

const onDisk = async (key: string) => {
  const raw = await AsyncStorage.getItem(key);
  return raw === null ? null : JSON.parse(raw);
};
const put = (key: string, value: unknown) =>
  AsyncStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));

/** Makes every read of one key reject until the returned function is called. */
function breakReads(key: string) {
  const mock = AsyncStorage.getItem as jest.Mock;
  const working = mock.getMockImplementation()!;
  mock.mockImplementation((k: string, ...rest: unknown[]) =>
    k === key ? Promise.reject(new Error('read failed')) : working(k, ...rest),
  );
  return () => mock.mockImplementation(working);
}

const weighIn = (pounds: number, day: number) =>
  createWeightEntry({ weight: pounds, unit: 'lb', loggedAt: new Date(2026, 0, day, 8) });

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
const meal = () => createEntry({ food: oats, servingIndex: 0, quantity: 1, meal: 'Breakfast' });

let repair: (() => void) | null = null;
beforeEach(() => AsyncStorage.clear());
afterEach(() => {
  repair?.();
  repair = null;
  act(() => tree?.unmount());
  tree = null;
});

describe('reproduced data loss', () => {
  it('keeps stored weigh-ins when they could not be loaded and another is added', async () => {
    await put(WEIGHT, [weighIn(182, 3), weighIn(181, 2), weighIn(180, 1)]);
    repair = breakReads(WEIGHT);
    const weight = await mount(WeightProvider, useWeight);

    let saved: boolean | undefined;
    await act(async () => {
      saved = await weight().addEntry(183, 'lb', new Date(2026, 0, 4, 8));
    });

    expect(saved).toBe(false);
    repair();
    expect(await onDisk(WEIGHT)).toHaveLength(3);
  });

  it('leaves a corrupt weight history exactly as it was when an entry is added', async () => {
    const corrupt = JSON.stringify([weighIn(181, 2), weighIn(180, 1)]).slice(0, -3);
    await put(WEIGHT, corrupt);
    const weight = await mount(WeightProvider, useWeight);

    let saved: boolean | undefined;
    await act(async () => {
      saved = await weight().addEntry(183, 'lb', new Date(2026, 0, 4, 8));
    });

    expect(saved).toBe(false);
    expect(weight().error).not.toBeNull();
    expect(await AsyncStorage.getItem(WEIGHT)).toBe(corrupt);
  });

  it('keeps earlier food when a food is added while the day is still loading', async () => {
    const [first, second, third] = [meal(), meal(), meal()];
    await put(FOOD_TODAY, [first, second]);
    const mock = AsyncStorage.getItem as jest.Mock;
    const working = mock.getMockImplementation()!;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    mock.mockImplementation(async (key: string) => {
      const value = await working(key);
      if (key === FOOD_TODAY) await gate;
      return value;
    });
    repair = () => mock.mockImplementation(working);

    const nutrition = await mount(NutritionProvider, useNutrition);
    let adding!: Promise<unknown>;
    act(() => {
      adding = nutrition().addEntry(third);
    });
    await settle();
    await act(async () => {
      release();
      await adding;
    });
    repair();

    const ids = [first.id, second.id, third.id];
    expect((await onDisk(FOOD_TODAY)).map((entry: { id: string }) => entry.id)).toEqual(ids);
    expect(nutrition().entries.map((entry) => entry.id)).toEqual(ids);
  });
});
