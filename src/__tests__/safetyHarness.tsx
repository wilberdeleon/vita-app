/** Every data provider, as the app mounts them, over the in-memory AsyncStorage. */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ReactElement } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ToastProvider } from '../components/ui';
import { JourneyProvider, PhotosProvider, WeightProvider, useJourneys, usePhotos, useWeight } from '../lib/journey';
import { NutritionProvider, useNutrition } from '../lib/nutrition';
import { PeptideProvider, usePeptideContext } from '../lib/peptides';
import { WaterProvider, useWater } from '../lib/water';
import { ThemeProvider } from '../theme/ThemeProvider';

const METRICS = { frame: { x: 0, y: 0, width: 402, height: 874 }, insets: { top: 59, left: 0, right: 0, bottom: 34 } };

export const copiedPhotos = new Set<string>();
const files = {
  copyIn: async (_source: string, file: string) => void copiedPhotos.add(file),
  remove: async (file: string) => void copiedPhotos.delete(file),
  uriFor: (file: string) => `file://${file}`,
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

let tree: ReactTestRenderer | null = null;

export async function launch(screen?: ReactElement) {
  let app!: App;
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
                    <PhotosProvider files={files}>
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
  await settle();
  return { app: () => app, tree: tree! };
}

export async function quit() {
  if (tree) await act(async () => tree!.unmount());
  tree = null;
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

export function repairStorage() {
  while (repairs.length) repairs.pop()!();
}

export const put = (key: string, value: unknown) =>
  AsyncStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
export const raw = (key: string) => AsyncStorage.getItem(key);
export const stored = async (key: string): Promise<{ id: string }[]> => JSON.parse((await raw(key)) ?? '[]');
