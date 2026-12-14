/**
 * The single source of truth for hydration state.
 *
 * Context + `useReducer`, deliberately shaped like `NutritionProvider` rather
 * than sharing a generic one; what they do share is `SafeList`, which owns
 * every read and write of a stored day.
 *
 *   WaterEntry[]  →  WaterState  →  derived totals  →  Water screen + Fuel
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
import { asyncStorageWaterRepository } from '../data/asyncStorageRepository';
import type { WaterRepository } from '../data/WaterRepository';
import { totalMl } from '../model/totals';
import {
  DEFAULT_WATER_PREFERENCES,
  type VolumeUnit,
  type WaterEntry,
  type WaterGoal,
  type WaterPreferences,
} from '../model/types';
import { WEEK_DAYS, type StoredDayTotal } from '../model/week';

type Status = 'loading' | 'ready';

type WaterState = {
  status: Status;
  logDate: LogDate;
  entries: WaterEntry[];
  /** `null` until the user sets one. Never defaulted to a made-up amount. */
  goal: WaterGoal | null;
  preferences: WaterPreferences;
  /**
   * Daily totals for the days *before* `logDate`, for the recent-days strip.
   *
   * Excludes the current day on purpose: today's total is derived live from
   * `entries`, so a logged drink shows up immediately instead of waiting for
   * a storage re-read. Loaded once per day change rather than after every
   * write, because past days cannot change while the user is looking at today.
   */
  history: StoredDayTotal[];
  /** Set when persistence failed, so the UI can say so instead of showing a silently empty day. */
  error: string | null;
  /** The day could not be read. `entries` is empty because it is unknown, not because there are none. */
  loadFailed: boolean;
  /** The goal could not be read — not the same as having set none. */
  goalLoadFailed: boolean;
};

type Action =
  | { type: 'loadStarted'; logDate: LogDate }
  | {
      type: 'loadFinished';
      logDate: LogDate;
      entries: WaterEntry[];
      goal: WaterGoal | null;
      preferences: WaterPreferences;
      history: StoredDayTotal[];
      loadFailed: boolean;
      goalLoadFailed: boolean;
      error: string | null;
    }
  | { type: 'setEntries'; entries: WaterEntry[] }
  | { type: 'setGoal'; goal: WaterGoal }
  | { type: 'setPreferences'; preferences: WaterPreferences }
  | { type: 'setError'; message: string | null };

function reducer(state: WaterState, action: Action): WaterState {
  switch (action.type) {
    case 'loadStarted':
      // Cleared with the date, so one day is never shown under another's name.
      return { ...state, status: 'loading', logDate: action.logDate, entries: [], history: [], error: null };
    case 'loadFinished':
      return {
        status: 'ready',
        logDate: action.logDate,
        entries: action.entries,
        goal: action.goal,
        preferences: action.preferences,
        history: action.history,
        loadFailed: action.loadFailed,
        goalLoadFailed: action.goalLoadFailed,
        error: action.error,
      };
    // Both follow a successful save, so what they set is now known.
    case 'setEntries':
      return { ...state, entries: action.entries, error: null, loadFailed: false };
    case 'setGoal':
      return { ...state, goal: action.goal, error: null, goalLoadFailed: false };
    case 'setPreferences':
      return { ...state, preferences: action.preferences };
    case 'setError':
      return { ...state, error: action.message };
  }
}

export type WaterContextValue = WaterState & {
  /**
   * Resolves `true` when the write reached storage, `false` when it did not.
   *
   * Never rejects. On `false` nothing was changed, on screen or on disk. A
   * caller that signals success to the user — a haptic, an animation, a toast
   * — must not do so on `false`. An entry is stored on its own `logDate`.
   */
  addEntry: (entry: WaterEntry) => Promise<boolean>;
  updateEntry: (id: string, changes: Partial<Omit<WaterEntry, 'id' | 'logDate'>>) => Promise<boolean>;
  removeEntry: (id: string) => Promise<boolean>;
  /** Re-inserts a removed entry in its original position — powers Undo. */
  restoreEntry: (entry: WaterEntry, index: number) => Promise<boolean>;
  setGoal: (goal: WaterGoal) => Promise<boolean>;
  setUnit: (unit: VolumeUnit) => Promise<boolean>;
  /** Reads the day on screen again — Try again after a failed load. */
  reload: () => Promise<void>;
  selectDate: (logDate: LogDate) => void;
};

const WaterContext = createContext<WaterContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable so a Supabase implementation — or a test double — drops in unchanged. */
  repository?: WaterRepository;
}>;

export function WaterProvider({ children, repository = asyncStorageWaterRepository }: Props) {
  const [state, dispatch] = useReducer(reducer, {
    status: 'loading',
    logDate: todayLogDate(),
    entries: [],
    goal: null,
    preferences: DEFAULT_WATER_PREFERENCES,
    history: [],
    error: null,
    loadFailed: false,
    goalLoadFailed: false,
  });

  const dayList = useMemo(() => {
    const days = new Map<LogDate, SafeList<WaterEntry>>();
    /** One list per day, so nothing can be saved under another day's key. */
    return (logDate: LogDate): SafeList<WaterEntry> => {
      const existing = days.get(logDate);
      if (existing) return existing;
      const list = createSafeList(
        () => repository.getEntries(logDate),
        (next: WaterEntry[]) => repository.saveEntries(logDate, next),
      );
      days.set(logDate, list);
      return list;
    };
  }, [repository]);
  const preferencesRef = useRef<WaterPreferences>(DEFAULT_WATER_PREFERENCES);
  const logDateRef = useRef<LogDate>(state.logDate);
  /** False once the user has deliberately navigated to a day other than today. */
  const followToday = useRef(true);

  const load = useCallback(
    async (logDate: LogDate) => {
      logDateRef.current = logDate;
      dispatch({ type: 'loadStarted', logDate });
      const day = dayList(logDate);
      let historyMissing = false;
      const [log, goal, stored, recent] = await Promise.allSettled([
        day.load(),
        repository.getGoal(),
        repository.getPreferences(),
        // One extra day, because the window ending today includes today —
        // which is dropped below in favour of the live entry array.
        repository.getRecentDays(WEEK_DAYS + 1, (unreadable) => {
          if (unreadable !== logDate) historyMissing = true;
        }),
      ]);
      // A slower load for a date the user has already navigated away from
      // must not overwrite the newer one.
      if (logDateRef.current !== logDate) return;

      if (stored.status === 'fulfilled' && stored.value) preferencesRef.current = stored.value;
      const entries = day.peek();
      const loadFailed = log.status === 'rejected' && entries === null;
      const goalLoadFailed = goal.status === 'rejected';
      dispatch({
        type: 'loadFinished',
        logDate,
        entries: entries ?? [],
        goal: goal.status === 'fulfilled' ? goal.value : null,
        preferences: preferencesRef.current,
        history:
          recent.status === 'fulfilled'
            ? recent.value
                .filter((past) => past.logDate !== logDate)
                .map((past) => ({ logDate: past.logDate, totalMl: totalMl(past.entries) }))
            : [],
        loadFailed,
        goalLoadFailed,
        error: loadFailed
          ? "We couldn't load your water log."
          : goalLoadFailed
            ? "We couldn't load your water goal."
            : historyMissing || recent.status === 'rejected'
              ? "Some earlier days couldn't be loaded."
              : null,
      });
    },
    [repository, dayList],
  );
  const reload = useCallback(() => load(logDateRef.current), [load]);

  useEffect(() => {
    void load(todayLogDate());
  }, [load]);

  const readLogDate = useCallback(() => logDateRef.current, []);
  const readFollowToday = useCallback(() => followToday.current, []);
  const handleRollover = useCallback((today: LogDate) => void load(today), [load]);

  /** Yesterday's water must not still read as today's after midnight. */
  useDayRollover({
    getCurrentDate: readLogDate,
    getIsFollowingToday: readFollowToday,
    onRollover: handleRollover,
  });

  const changeDay = useCallback(
    async (logDate: LogDate, change: (current: WaterEntry[]) => WaterEntry[] | null): Promise<boolean> => {
      try {
        const next = await dayList(logDate).update(change);
        if (next === null) return false;
        if (logDateRef.current === logDate) dispatch({ type: 'setEntries', entries: next });
        return true;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save that. Nothing was changed." });
        return false;
      }
    },
    [dayList],
  );

  const addEntry = useCallback(
    (entry: WaterEntry) => changeDay(entry.logDate, (current) => [...current, entry]),
    [changeDay],
  );

  const updateEntry = useCallback(
    (id: string, changes: Partial<Omit<WaterEntry, 'id' | 'logDate'>>) =>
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
    (entry: WaterEntry, index: number) =>
      changeDay(entry.logDate, (current) => {
        if (current.some((existing) => existing.id === entry.id)) return null;
        const next = [...current];
        next.splice(Math.min(Math.max(index, 0), next.length), 0, entry);
        return next;
      }),
    [changeDay],
  );

  const setGoal = useCallback(
    async (goal: WaterGoal) => {
      try {
        await repository.saveGoal(goal);
        dispatch({ type: 'setGoal', goal });
        return true;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save your water goal." });
        return false;
      }
    },
    [repository],
  );

  const setUnit = useCallback(
    async (unit: VolumeUnit) => {
      // Only the display preference changes. Every stored entry keeps the
      // amount and unit it was logged with, so switching to millilitres
      // never rewrites a drink the user recorded in ounces.
      const next: WaterPreferences = { ...preferencesRef.current, unit };
      try {
        await repository.savePreferences(next);
        preferencesRef.current = next;
        dispatch({ type: 'setPreferences', preferences: next });
        return true;
      } catch {
        dispatch({ type: 'setError', message: "We couldn't save your unit preference." });
        return false;
      }
    },
    [repository],
  );

  const selectDate = useCallback(
    (logDate: LogDate) => {
      followToday.current = logDate === todayLogDate();
      void load(logDate);
    },
    [load],
  );

  const value = useMemo<WaterContextValue>(
    () => ({ ...state, addEntry, updateEntry, removeEntry, restoreEntry, setGoal, setUnit, reload, selectDate }),
    [state, addEntry, updateEntry, removeEntry, restoreEntry, setGoal, setUnit, reload, selectDate],
  );

  return <WaterContext.Provider value={value}>{children}</WaterContext.Provider>;
}

export function useWater(): WaterContextValue {
  const context = useContext(WaterContext);
  if (!context) {
    throw new Error('useWater must be used inside a WaterProvider (mounted in src/app/_layout.tsx).');
  }
  return context;
}
