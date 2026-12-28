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
import { dayKey } from '../../daily/keys';
import { RefusedError, SOME_HELD, createSafeList, failureMessage, requireUnchanged, type SafeList } from '../../daily/safeList';
import { useSession } from '../../daily/useSession';
import { useDayRollover } from '../../daily/useDayRollover';
import { asyncStorageWaterRepository } from '../data/asyncStorageRepository';
import { WATER_DOMAIN, WaterKeys } from '../data/keys';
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
  | { type: 'setEntries'; entries: WaterEntry[]; someHeld: boolean }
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
      return { ...state, entries: action.entries, error: action.someHeld ? SOME_HELD : null, loadFailed: false };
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
   * Never rejects. A caller that signals success to the user — a haptic, an
   * animation, a toast — must not do so on `false`; `lastFailure` says why, and
   * whether anything changed. An entry is stored, changed and removed on its
   * own `logDate`, whichever day is on screen by then.
   */
  addEntry: (entry: WaterEntry) => Promise<boolean>;
  /** Refused if the entry is no longer the one that was `seen`. */
  updateEntry: (id: string, changes: Partial<Omit<WaterEntry, 'id' | 'logDate'>>, seen?: WaterEntry) => Promise<boolean>;
  /** Refused if the entry is no longer the one that was `seen`. */
  removeEntry: (id: string, seen?: WaterEntry) => Promise<boolean>;
  /** Re-inserts a removed entry in its original position — powers Undo. */
  restoreEntry: (entry: WaterEntry, index: number) => Promise<boolean>;
  setGoal: (goal: WaterGoal) => Promise<boolean>;
  setUnit: (unit: VolumeUnit) => Promise<boolean>;
  /** Why the last change did not go through, in words for the person. */
  lastFailure: () => string | null;
  /** Reads the day on screen again — Try again after a failed load. */
  reload: () => Promise<void>;
  selectDate: (logDate: LogDate) => void;
};

const WaterContext = createContext<WaterContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable, so tests can use their own. */
  repository?: WaterRepository;
}>;

function requireEntry(entries: readonly WaterEntry[], id: string) {
  if (!entries.some((entry) => entry.id === id)) {
    throw new RefusedError('That entry is no longer in your log. Nothing was changed.');
  }
}

export function WaterProvider({ children, repository = asyncStorageWaterRepository }: Props) {
  const session = useSession();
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

  const lists = useMemo(() => {
    const days = new Map<LogDate, SafeList<WaterEntry>>();
    return {
      days,
      /** One list per day, so nothing can be saved under another day's key. */
      day(logDate: LogDate): SafeList<WaterEntry> {
        const existing = days.get(logDate);
        if (existing) return existing;
        const list = createSafeList<WaterEntry>(
          session,
          dayKey(WATER_DOMAIN, logDate),
          (onHeld) => repository.getEntries(logDate, onHeld),
          (next) => repository.saveEntries(logDate, next),
        );
        days.set(logDate, list);
        return list;
      },
      /** The goal is one record: a list of none or one, so it gets the same protection. */
      goal: createSafeList<WaterGoal>(
        session,
        WaterKeys.goal,
        async () => {
          const stored = await repository.getGoal();
          return stored ? [stored] : [];
        },
        ([next]) => repository.saveGoal(next),
      ),
    };
  }, [session, repository]);
  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);
  /** Always `false`, so a failed write can return it. */
  const fail = useCallback((message: string) => {
    failure.current = message;
    dispatch({ type: 'setError', message });
    return false;
  }, []);
  const preferencesRef = useRef<WaterPreferences>(DEFAULT_WATER_PREFERENCES);
  const logDateRef = useRef<LogDate>(state.logDate);
  /** False once the user has deliberately navigated to a day other than today. */
  const followToday = useRef(true);

  const load = useCallback(
    async (logDate: LogDate) => {
      logDateRef.current = logDate;
      dispatch({ type: 'loadStarted', logDate });
      const day = lists.day(logDate);
      let historyMissing = false;
      const [log, goal, stored, recent] = await Promise.allSettled([
        day.load(),
        lists.goal.load(),
        repository.getPreferences(),
        // One extra day, because the window ending today includes today —
        // which is dropped below in favour of the live entry array.
        repository.getRecentDays(WEEK_DAYS + 1, (problem) => {
          if (problem !== logDate) historyMissing = true;
        }),
      ]);
      // A slower load for a date the user has already navigated away from
      // must not overwrite the newer one.
      if (logDateRef.current !== logDate) return;

      if (stored.status === 'fulfilled' && stored.value) preferencesRef.current = stored.value;
      const entries = day.peek();
      const loadFailed = log.status === 'rejected' && entries === null;
      const goalLoadFailed = goal.status === 'rejected' && lists.goal.peek() === null;
      dispatch({
        type: 'loadFinished',
        logDate,
        entries: entries ?? [],
        goal: lists.goal.peek()?.[0] ?? null,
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
            : day.held().length > 0
              ? SOME_HELD
              : historyMissing || recent.status === 'rejected'
                ? "Some earlier days couldn't be loaded."
                : null,
      });
    },
    [repository, lists],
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
    async (logDate: LogDate, change: (current: WaterEntry[]) => WaterEntry[]): Promise<boolean> => {
      const day = lists.day(logDate);
      const show = () => {
        const entries = day.peek();
        if (entries && logDateRef.current === logDate) {
          dispatch({ type: 'setEntries', entries, someHeld: day.held().length > 0 });
        }
      };
      try {
        await day.update(change);
        show();
        return true;
      } catch (error) {
        show();
        return fail(failureMessage(error, "We couldn't save that. Nothing was changed."));
      }
    },
    [lists, fail],
  );

  /** The day an entry is on: the one showing, or one shown earlier, for an edit begun before the day changed. */
  const dayOf = useCallback(
    (id: string) =>
      [logDateRef.current, ...lists.days.keys()].find((day) => lists.days.get(day)?.peek()?.some((entry) => entry.id === id)) ??
      logDateRef.current,
    [lists],
  );

  const addEntry = useCallback(
    (entry: WaterEntry) => changeDay(entry.logDate, (current) => [...current, entry]),
    [changeDay],
  );

  const updateEntry = useCallback(
    (id: string, changes: Partial<Omit<WaterEntry, 'id' | 'logDate'>>, seen?: WaterEntry) =>
      changeDay(dayOf(id), (current) => {
        requireEntry(current, id);
        return current.map((entry) => {
          if (entry.id !== id) return entry;
          const next = { ...entry, ...changes };
          requireUnchanged(entry, seen, next);
          return next;
        });
      }),
    [changeDay, dayOf],
  );

  /** What was deleted here last, by id, as it was stored. Undo puts back this, never what a screen remembers. */
  const removed = useRef(new Map<string, { entry: WaterEntry; index: number }>());
  const removeEntry = useCallback(
    (id: string, seen?: WaterEntry) =>
      changeDay(dayOf(id), (current) => {
        requireEntry(current, id);
        const index = current.findIndex((entry) => entry.id === id);
        requireUnchanged(current[index], seen);
        removed.current.set(id, { entry: current[index], index });
        return current.filter((entry) => entry.id !== id);
      }),
    [changeDay, dayOf],
  );

  const restoreEntry = useCallback(
    (shown: WaterEntry, position: number) => {
      const { entry, index } = removed.current.get(shown.id) ?? { entry: shown, index: position };
      return changeDay(entry.logDate, (current) => {
        if (current.some((existing) => existing.id === entry.id)) throw new RefusedError('That entry is already there.');
        const next = [...current];
        next.splice(Math.min(Math.max(index, 0), next.length), 0, entry);
        return next;
      });
    },
    [changeDay],
  );

  const setGoal = useCallback(
    async (goal: WaterGoal) => {
      try {
        await lists.goal.update(() => [goal]);
        dispatch({ type: 'setGoal', goal });
        return true;
      } catch (error) {
        return fail(failureMessage(error, "We couldn't save your water goal. Nothing was changed."));
      }
    },
    [lists, fail],
  );

  const setUnit = useCallback(
    async (unit: VolumeUnit) => {
      // Only the display preference changes. Every stored entry keeps the
      // amount and unit it was logged with, so switching to millilitres
      // never rewrites a drink the user recorded in ounces.
      const next: WaterPreferences = { ...preferencesRef.current, unit };
      try {
        await session.write(() => repository.savePreferences(next));
        preferencesRef.current = next;
        dispatch({ type: 'setPreferences', preferences: next });
        return true;
      } catch {
        return fail("We couldn't save your unit preference.");
      }
    },
    [session, repository, fail],
  );

  const selectDate = useCallback(
    (logDate: LogDate) => {
      followToday.current = logDate === todayLogDate();
      void load(logDate);
    },
    [load],
  );

  const value = useMemo<WaterContextValue>(
    () => ({ ...state, addEntry, updateEntry, removeEntry, restoreEntry, setGoal, setUnit, lastFailure, reload, selectDate }),
    [state, addEntry, updateEntry, removeEntry, restoreEntry, setGoal, setUnit, lastFailure, reload, selectDate],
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
