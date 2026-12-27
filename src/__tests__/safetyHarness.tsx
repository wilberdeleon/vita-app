/** Every data provider, as the app mounts them, over the in-memory AsyncStorage. */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ReactElement } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ToastProvider } from '../components/ui';
import { forgetSession } from '../lib/daily/safeList';
import { JourneyProvider, PhotosProvider, WeightProvider, useJourneys, usePhotos, useWeight } from '../lib/journey';
import { NutritionProvider, useNutrition } from '../lib/nutrition';
import { PeptideProvider, usePeptideContext } from '../lib/peptides';
import { WaterProvider, useWater } from '../lib/water';
import { ThemeProvider } from '../theme/ThemeProvider';

const METRICS = { frame: { x: 0, y: 0, width: 402, height: 874 }, insets: { top: 59, left: 0, right: 0, bottom: 34 } };

/** The image files VITA owns. */
export const copiedPhotos = new Set<string>();
/** While true, no image file can be deleted. */
export const photoFiles = { removalFails: false };
export const photoFileStore = {
  exists: async (file: string) => copiedPhotos.has(file),
  copyIn: async (_source: string, file: string) => void copiedPhotos.add(file),
  remove: async (file: string) => {
    if (photoFiles.removalFails) throw new Error('file is locked');
    copiedPhotos.delete(file);
  },
  uriFor: (file: string) => `file://${file}`,
  /** Every image here is the same one. */
  fingerprintOf: async (_uri: string) => 'image',
};

function useApp() {
  return {
    weight: useWeight(),
    journeys: useJourneys(),
    photos: usePhotos(),
    nutrition: useNutrition(),
    water: useWater(),
    peptides: usePeptideContext(),
  };
}
export type App = ReturnType<typeof useApp>;

export const settle = () =>
  act(async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  });

const trees: ReactTestRenderer[] = [];

/** Mounts the app. A second call without `quit` mounts another beside it, over the same storage. */
export async function launch(screen?: ReactElement) {
  let app!: App;
  let tree!: ReactTestRenderer;
  function Probe() {
    app = useApp();
    return null;
  }
  await act(async () => {
    tree = create(
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <NutritionProvider>
            <WaterProvider>
              <PeptideProvider>
                <WeightProvider>
                  <JourneyProvider>
                    <PhotosProvider files={photoFileStore}>
                      <ToastProvider>
                        <Probe />
                        {screen}
                      </ToastProvider>
                    </PhotosProvider>
                  </JourneyProvider>
                </WeightProvider>
              </PeptideProvider>
            </WaterProvider>
          </NutritionProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
  });
  trees.push(tree);
  await settle();
  return { app: () => app, tree };
}

export async function quit() {
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
}

type Method = 'getItem' | 'setItem' | 'removeItem';
const repairs: (() => void)[] = [];

/** Makes one storage operation on matching keys reject until repaired. */
export function breakStorage(method: Method, matches: (key: string) => boolean, times = Infinity) {
  const mock = AsyncStorage[method] as jest.Mock;
  const working = mock.getMockImplementation()!;
  let left = times;
  mock.mockImplementation((key: string, ...rest: unknown[]) =>
    matches(key) && left-- > 0 ? Promise.reject(new Error('storage failed')) : working(key, ...rest),
  );
  const repair = () => mock.mockImplementation(working);
  repairs.push(repair);
  return repair;
}

/** Makes matching writes land in storage and reject anyway, so nobody can be sure of them. */
export function landThenReject(method: 'setItem' | 'removeItem', matches: (key: string) => boolean) {
  const mock = AsyncStorage[method] as jest.Mock;
  const working = mock.getMockImplementation()!;
  mock.mockImplementation(async (key: string, ...rest: unknown[]) => {
    await working(key, ...rest);
    if (matches(key)) throw new Error('storage failed');
  });
  const repair = () => mock.mockImplementation(working);
  repairs.push(repair);
  return repair;
}

/** Holds the first matching operation until the returned function is called. */
export function holdStorage(method: Method, matches: (key: string) => boolean) {
  const mock = AsyncStorage[method] as jest.Mock;
  const working = mock.getMockImplementation()!;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  mock.mockImplementation(async (key: string, ...rest: unknown[]) => {
    if (held || !matches(key)) return working(key, ...rest);
    held = true;
    // A read answers with what was there when it was asked.
    const answer = method === 'getItem' ? await working(key, ...rest) : undefined;
    await released;
    return method === 'getItem' ? answer : working(key, ...rest);
  });
  repairs.push(() => {
    release();
    mock.mockImplementation(working);
  });
  return release;
}

export function repairStorage() {
  while (repairs.length) repairs.pop()!();
  photoFiles.removalFails = false;
}

export const put = (key: string, value: unknown) =>
  AsyncStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
export const raw = (key: string) => AsyncStorage.getItem(key);
export const stored = async (key: string): Promise<{ id: string }[]> => JSON.parse((await raw(key)) ?? '[]');

/* ── closing the app halfway ── */

export type How = 'closes before' | 'closes after' | 'fails' | 'happens but reports failure';
export const HOW: How[] = ['closes before', 'closes after', 'fails', 'happens but reports failure'];

/** Interferes with the `k`th write or file change. Once the app has closed, nothing works, reads included. */
export function interfere(how: How, k: number) {
  let n = 0;
  let closed = false;
  const repairs: (() => void)[] = [];
  const wrap = (holder: Record<string, unknown>, name: string, counts: boolean) => {
    const real = holder[name] as jest.Mock & ((...args: unknown[]) => Promise<unknown>);
    const working = real.getMockImplementation?.() ?? real;
    const interfered = async (...args: unknown[]) => {
      const mine = counts && !closed && (n += 1) === k;
      if (mine && how === 'closes before') closed = true;
      if (closed || (mine && how === 'fails')) throw new Error('interrupted');
      const result = await working(...args);
      if (mine && how === 'closes after') closed = true;
      if (closed || mine) throw new Error('interrupted');
      return result;
    };
    if (real.mockImplementation) {
      real.mockImplementation(interfered);
      repairs.push(() => real.mockImplementation(working as never));
    } else {
      holder[name] = interfered;
      repairs.push(() => (holder[name] = real));
    }
  };
  const storage = AsyncStorage as unknown as Record<string, unknown>;
  for (const name of ['setItem', 'removeItem']) wrap(storage, name, true);
  for (const name of ['getItem', 'getAllKeys']) wrap(storage, name, false);
  for (const name of ['copyIn', 'remove']) wrap(photoFileStore, name, true);
  for (const name of ['exists', 'fingerprintOf']) wrap(photoFileStore, name, false);
  return { reached: () => n >= k, repair: () => repairs.forEach((repair) => repair()) };
}

/** Closes the app: everything held in memory is gone. */
export async function closeApp() {
  await quit();
  forgetSession();
}
