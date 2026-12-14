/**
 * The single source of truth for nutrition state.
 *
 * Before this existed, Fuel and Home each rendered their own fixture — same
 * headline calories, contradictory meal breakdowns, neither summing to its
 * own total. Everything nutrition-related now flows from here:
 *
 *   FoodEntry[]  →  DailyNutritionState  →  totals  →  Fuel + Home
 *
 * Deliberately built on Context + useReducer rather than a state library.
 * It mirrors `ThemeProvider`, which is the pattern already established in
 * this codebase, and adds no dependency for a problem this size.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type PropsWithChildren,
} from 'react';
import { todayLogDate, type LogDate } from '../../daily/dates';
import { createSafeList, type SafeList } from '../../daily/safeList';
import { useDayRollover } from '../../daily/useDayRollover';
import { asyncStorageNutritionRepository } from '../data/asyncStorageRepository';
import type { NutritionRepository } from '../data/FoodLogRepository';
import { toFavorite, type FavoriteFood } from '../model/favorites';
import type { FoodEntry, NutritionTargets, VitaFood } from '../model/types';

type Status = 'loading' | 'ready';

type NutritionState = {
  status: Status;
  logDate: LogDate;
  entries: FoodEntry[];
  /** The user's own foods. Day-independent, so it is loaded once, not per date. */
  customFoods: VitaFood[];
  /** Favorited foods, keyed by normalized identity. Also day-independent. */
  favorites: FavoriteFood[];
  targets: NutritionTargets | null;
  /** Set when persistence failed, so the UI can say so instead of showing a silently empty day. */
  error: string | null;
  /** What could not be read. An empty list beside `true` means *unknown*, never *none*. */
  failed: NutritionLoadFailures;
};

export type NutritionLoadFailures = { log: boolean; foods: boolean; favorites: boolean; targets: boolean };

const NOTHING_FAILED: NutritionLoadFailures = { log: false, foods: false, favorites: false, targets: false };

type Action =
  | { type: 'loadStarted'; logDate: LogDate }
  | {
      type: 'loadFinished';
      logDate: LogDate;
      entries: FoodEntry[];
      customFoods: VitaFood[];
      favorites: FavoriteFood[];
      targets: NutritionTargets | null;
      failed: NutritionLoadFailures;
    }
  | { type: 'setEntries'; entries: FoodEntry[] }
  | { type: 'setCustomFoods'; customFoods: VitaFood[] }
  | { type: 'setFavorites'; favorites: FavoriteFood[] }
  | { type: 'setTargets'; targets: NutritionTargets | null }
  | { type: 'setError'; message: string | null };

function loadMessage(failed: NutritionLoadFailures): string {
  if (failed.log) return "We couldn't load your food log.";
  if (failed.targets) return "We couldn't load your goals.";
  return "We couldn't load your saved foods.";
}

function reducer(state: NutritionState, action: Action): NutritionState {
  switch (action.type) {
    case 'loadStarted':
      // Cleared with the date, so one day is never shown under another's name.
      return { ...state, status: 'loading', logDate: action.logDate, entries: [], error: null };
    case 'loadFinished':
      return {
        status: 'ready',
        logDate: action.logDate,
        entries: action.entries,
        customFoods: action.customFoods,
        favorites: action.favorites,
        targets: action.targets,
        error: Object.values(action.failed).some(Boolean) ? loadMessage(action.failed) : null,
        failed: action.failed,
      };
    // Each of these follows a successful save, so the list is now known.
    case 'setEntries':
      return { ...state, entries: action.entries, error: null, failed: { ...state.failed, log: false } };
    case 'setCustomFoods':
      return { ...state, customFoods: action.customFoods, error: null, failed: { ...state.failed, foods: false } };
    case 'setFavorites':
      return { ...state, favorites: action.favorites, error: null, failed: { ...state.failed, favorites: false } };
    case 'setTargets':
      return { ...state, targets: action.targets, error: null, failed: { ...state.failed, targets: false } };
    case 'setError':
      return { ...state, error: action.message };
  }
}

export type NutritionContextValue = NutritionState & {
  /**
   * Every write resolves `true` only once it is stored. On `false` nothing was
   * changed, on screen or on disk, and the caller must not confirm it.
   *
   * An entry is stored on its own `logDate`, whichever day is on screen.
   */
  addEntry: (entry: FoodEntry) => Promise<boolean>;
  updateEntry: (id: string, changes: Partial<Omit<FoodEntry, 'id' | 'logDate'>>) => Promise<boolean>;
  removeEntry: (id: string) => Promise<boolean>;
  /** Re-inserts a removed entry in its original position — powers Undo. */
  restoreEntry: (entry: FoodEntry, index: number) => Promise<boolean>;
  /**
   * Writes goals the **user authored**, or clears them with `null`.
   *
   * Clearing restores *no goal* — never the synthetic figures 5.6A removed.
   */
  updateTargets: (targets: NutritionTargets | null) => Promise<boolean>;
  /** Reads the day on screen again — Try again after a failed load. */
  reload: () => Promise<void>;
  selectDate: (logDate: LogDate) => void;
  /** Adds a food to My Foods, replacing one with the same id. */
  saveCustomFood: (food: VitaFood) => Promise<boolean>;
  removeCustomFood: (vitaId: string) => Promise<boolean>;
  /** Looks a food up by id across My Foods and favorites. */
  findFood: (vitaId: string) => VitaFood | undefined;
  isFavorite: (vitaId: string) => boolean;
  /** Adds or removes, depending on what is stored. Returns the resulting state. */
  toggleFavorite: (food: VitaFood) => Promise<boolean>;
};

const NutritionContext = createContext<NutritionContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable so a Supabase implementation — or a test double — drops in unchanged. */
  repository?: NutritionRepository;
}>;

export function NutritionProvider({ children, repository = asyncStorageNutritionRepository }: Props) {
  const [state, dispatch] = useReducer(reducer, {
    status: 'loading',
    logDate: todayLogDate(),
    entries: [],
    customFoods: [],
    favorites: [],
    targets: null,
    error: null,
    failed: NOTHING_FAILED,
  });

  const lists = useMemo(() => {
    const days = new Map<LogDate, SafeList<FoodEntry>>();
    return {
      foods: createSafeList(() => repository.getCustomFoods(), (next) => repository.saveCustomFoods(next)),
      favorites: createSafeList(() => repository.getFavorites(), (next) => repository.saveFavorites(next)),
      /** One list per day, so nothing can be saved under another day's key. */
      day(logDate: LogDate): SafeList<FoodEntry> {
        const existing = days.get(logDate);
        if (existing) return existing;
        const list = createSafeList(
          () => repository.getEntries(logDate),
          (next: FoodEntry[]) => repository.saveEntries(logDate, next),
        );
        days.set(logDate, list);
        return list;
      },
    };
  }, [repository]);
  const logDateRef = useRef<LogDate>(state.logDate);
  /** False once the user has deliberately navigated to a day other than today. */
  const followToday = useRef(true);

  const load = useCallback(
    async (logDate: LogDate) => {
      logDateRef.current = logDate;
      dispatch({ type: 'loadStarted', logDate });
      const day = lists.day(logDate);
      const [log, targets, foods, favorites] = await Promise.allSettled([
        day.load(),
        repository.getTargets(),
        lists.foods.load(),
        lists.favorites.load(),
      ]);
      // A slower load for a date the user has already navigated away from
      // must not overwrite the newer one.
      if (logDateRef.current !== logDate) return;
      // `peek` rather than the loaded value: a change may have been stored
      // while the slowest of these was still reading.
      dispatch({
        type: 'loadFinished',
        logDate,
        entries: day.peek() ?? [],
        customFoods: lists.foods.peek() ?? [],
        favorites: lists.favorites.peek() ?? [],
        targets: targets.status === 'fulfilled' ? targets.value : null,
        failed: {
          log: log.status === 'rejected' && day.peek() === null,
          targets: targets.status === 'rejected',
          foods: foods.status === 'rejected' && lists.foods.peek() === null,
          favorites: favorites.status === 'rejected' && lists.favorites.peek() === null,
        },
      });
    },
    [repository, lists],
  );
  const reload = useCallback(() => load(logDateRef.current), [load]);

  useEffect(() => {
    void load(todayLogDate());
  }, [load]);

  /**
   * Day rollover. Someone who logs breakfast, backgrounds the app, and
   * returns the next morning should not be shown yesterday's totals under
   * "Today". Only rolls when the user is actually following today.
   */
  const readLogDate = useCallback(() => logDateRef.current, []);
  const readFollowToday = useCallback(() => followToday.current, []);
  const handleRollover = useCallback((today: LogDate) => void load(today), [load]);

  useDayRollover({
    getCurrentDate: readLogDate,
    getIsFollowingToday: readFollowToday,
    onRollover: handleRollover,
  });

  const changeDay = useCallback(
    async (logDate: LogDate, change: (current: FoodEntry[]) => FoodEntry[] | null): Promise<boolean> => {
      try {
        const next = await lists.day(logDate).update(change);
        if (next === null) return false;
        if (logDateRef.current === logDate) dispatch({ type: 'setEntries', entries: next });
        return true;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save that. Nothing was changed." });
        return false;
      }
    },
    [lists],
  );

  const addEntry = useCallback(
    (entry: FoodEntry) => changeDay(entry.logDate, (current) => [...current, entry]),
    [changeDay],
  );

  const updateEntry = useCallback(
    (id: string, changes: Partial<Omit<FoodEntry, 'id' | 'logDate'>>) =>
      changeDay(logDateRef.current, (current) =>
        current.some((entry) => entry.id === id)
          ? current.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry))
          : null,
      ),
    [changeDay],
  );

  const removeEntry = useCallback(
    (id: string) =>
      changeDay(logDateRef.current, (current) =>
        current.some((entry) => entry.id === id) ? current.filter((entry) => entry.id !== id) : null,
      ),
    [changeDay],
  );

  const restoreEntry = useCallback(
    (entry: FoodEntry, index: number) =>
      changeDay(entry.logDate, (current) => {
        if (current.some((existing) => existing.id === entry.id)) return null;
        const next = [...current];
        next.splice(Math.min(Math.max(index, 0), next.length), 0, entry);
        return next;
      }),
    [changeDay],
  );

  const updateTargets = useCallback(
    async (targets: NutritionTargets | null) => {
      try {
        await repository.saveTargets(targets);
        dispatch({ type: 'setTargets', targets });
        return true;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save your goals." });
        return false;
      }
    },
    [repository],
  );

  const changeFoods = useCallback(
    async (change: (current: VitaFood[]) => VitaFood[], failure: string): Promise<boolean> => {
      try {
        const next = await lists.foods.update(change);
        dispatch({ type: 'setCustomFoods', customFoods: next ?? [] });
        return true;
      } catch {
        dispatch({ type: 'setError', message: failure });
        return false;
      }
    },
    [lists],
  );

  const saveCustomFood = useCallback(
    (food: VitaFood) =>
      // Replace-by-id rather than append, so editing a custom food later
      // updates it instead of creating a near-duplicate in My Foods.
      changeFoods(
        (current) => [food, ...current.filter((candidate) => candidate.vitaId !== food.vitaId)],
        "We couldn't save that food.",
      ),
    [changeFoods],
  );

  const removeCustomFood = useCallback(
    (vitaId: string) =>
      changeFoods((current) => current.filter((food) => food.vitaId !== vitaId), "We couldn't remove that food."),
    [changeFoods],
  );

  /**
   * Existing log entries are unaffected by deleting the food they came
   * from — their nutrition is snapshotted, so history stays intact.
   *
   * Favorites are searched too: a favorited external food keeps its stored
   * definition, so it stays openable long after the search cache expires.
   */
  const findFood = useCallback(
    (vitaId: string) =>
      lists.foods.peek()?.find((food) => food.vitaId === vitaId) ??
      lists.favorites.peek()?.find((favorite) => favorite.vitaId === vitaId)?.food,
    [lists],
  );

  const isFavorite = useCallback(
    (vitaId: string) => lists.favorites.peek()?.some((favorite) => favorite.vitaId === vitaId) ?? false,
    [lists],
  );

  const toggleFavorite = useCallback(
    async (food: VitaFood) => {
      let favorited = false;
      try {
        const next = await lists.favorites.update((current) => {
          const existing = current.some((favorite) => favorite.vitaId === food.vitaId);
          favorited = !existing;
          // Newest first, so the Favorites screen has a deterministic order
          // without needing a sort at render time.
          return existing
            ? current.filter((favorite) => favorite.vitaId !== food.vitaId)
            : [toFavorite(food), ...current];
        });
        dispatch({ type: 'setFavorites', favorites: next ?? [] });
        return favorited;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save that favorite." });
        return isFavorite(food.vitaId);
      }
    },
    [lists, isFavorite],
  );

  const selectDate = useCallback(
    (logDate: LogDate) => {
      followToday.current = logDate === todayLogDate();
      void load(logDate);
    },
    [load],
  );

  const value = useMemo<NutritionContextValue>(
    () => ({
      ...state,
      addEntry,
      updateEntry,
      removeEntry,
      restoreEntry,
      updateTargets,
      reload,
      selectDate,
      saveCustomFood,
      removeCustomFood,
      findFood,
      isFavorite,
      toggleFavorite,
    }),
    [
      state,
      addEntry,
      updateEntry,
      removeEntry,
      restoreEntry,
      updateTargets,
      reload,
      selectDate,
      saveCustomFood,
      removeCustomFood,
      findFood,
      isFavorite,
      toggleFavorite,
    ],
  );

  return <NutritionContext.Provider value={value}>{children}</NutritionContext.Provider>;
}

export function useNutrition(): NutritionContextValue {
  const context = useContext(NutritionContext);
  if (!context) {
    throw new Error('useNutrition must be used inside a NutritionProvider (mounted in src/app/_layout.tsx).');
  }
  return context;
}
