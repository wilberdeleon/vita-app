/**
 * Journey / Weight state — the one place weight entries change.
 *
 * Every change goes through a `SafeList`, so state only ever shows what is
 * stored, and every mutation resolves a boolean that is `true` only when the
 * write reached storage — a caller must never confirm a weigh-in that was not
 * saved. `lastFailure` says why one was not.
 *
 * Mounted at the root with `JourneyProvider` (6.5): the Journey tab, the
 * start flow and the Journey summary route all read the same history.
 *
 * Deliberately exposes no chart, trend, delta or goal API. `current` is the
 * newest entry, derived on every change and never stored.
 *
 * **Whose weigh-in it is.** A weigh-in that belongs to a Journey may be added,
 * changed or deleted only while that Journey is **known, active, and began on
 * or before its date**. `WeightProvider` sits *above* `JourneyProvider`, so
 * the Journey registers a lookup here (`setJourneyLookup`), and it is asked
 * inside every such change, against what is stored at that moment. A Journey
 * that cannot be read answers nothing, so the change is refused.
 *
 * The one exception is a Journey's first weigh-in, written before the Journey
 * exists. Only `startJourney` does that, through `putFirstEntry`. Weigh-ins
 * with no `journeyId` (from before 6.5) belong to no Journey and are not
 * checked.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { isRecord } from '../../daily/guards';
import { RefusedError, createSafeList, failureMessage, requireUnchanged } from '../../daily/safeList';
import { useSession } from '../../daily/useSession';
import { RecordConflictError, sameStored } from '../../daily/storage';
import { asyncStorageWeightRepository } from '../data/asyncStorageRepository';
import { JOURNEY_RECORDS } from '../data/keys';
import type { WeightRepository } from '../data/WeightRepository';
import {
  addWeightEntry,
  createWeightEntry,
  latestEntry,
  removeWeightEntry,
  updateWeightEntry,
  type WeightEntryChanges,
} from '../model/entries';
import { isWithinJourneyStart, type Journey } from '../model/journeys';
import { DEFAULT_WEIGHT_PREFERENCES, type WeightEntry, type WeightPreferences, type WeightUnit } from '../model/types';

export type WeightState = {
  status: 'loading' | 'ready';
  /** Newest first — the one ordering every consumer uses. */
  entries: WeightEntry[];
  /** Derived: the newest entry, or `null`. Never persisted. */
  current: WeightEntry | null;
  unit: WeightUnit;
  error: string | null;
  /** The history could not be read. `entries` is empty because it is unknown, not because there is none. */
  loadFailed: boolean;
  /** Some stored weigh-ins are kept but not shown — see `lib/daily/storage.ts`. */
  someHeld: boolean;
};

export type WeightContextValue = WeightState & {
  /** Reads the history again — Try again after `loadFailed`. */
  reload: () => Promise<void>;
  /** Always a new record — never replaces a same-day entry. `journeyId` owns it (6.5). */
  addEntry: (weight: number, unit: WeightUnit, loggedAt?: Date, journeyId?: string) => Promise<boolean>;
  /** `false`, with nothing written, when no entry has this id, or it is no longer the one that was `seen`. */
  updateEntry: (id: string, changes: WeightEntryChanges, seen?: WeightEntry) => Promise<boolean>;
  /** `false`, with nothing written, when no entry has this id, or it is no longer the one that was `seen`. */
  removeEntry: (id: string, seen?: WeightEntry) => Promise<boolean>;
  /**
   * Puts a removed entry back exactly as it was stored, whatever the screen
   * remembers of it — same id, time and value.
   * Powers Undo after a delete (slice 6.4). `false`, with nothing written, if
   * an entry with that id already exists.
   */
  restoreEntry: (entry: WeightEntry) => Promise<boolean>;
  /** Changes display only; stored entries are never rewritten. */
  setUnit: (unit: WeightUnit) => Promise<boolean>;
  /** Why the last change did not go through, in words for the person. */
  lastFailure: () => string | null;
  /** Registered by `JourneyProvider`. */
  setJourneyLookup: (lookup: JourneyLookup) => void;
  /**
   * **For `startJourney` only**, which already holds `JOURNEY_RECORDS`: writes
   * the first weigh-in of a Journey that does not exist yet, in place of any
   * that earlier attempts left behind. Rejects if it was not stored.
   */
  putFirstEntry: (entry: WeightEntry, replaces: readonly WeightEntry[]) => Promise<void>;
  /** Takes it back again when the Journey could not be stored. */
  dropFirstEntry: (entry: WeightEntry) => Promise<void>;
  /** Reads the stored weigh-ins and the held ones, for a task that already holds `JOURNEY_RECORDS`. */
  readStoredEntries: () => Promise<{ entries: readonly WeightEntry[]; held: readonly unknown[] }>;
};

/** Reads one stored Journey. Called while `JOURNEY_RECORDS` is held. */
export type JourneyLookup = (journeyId: string) => Promise<Journey | null>;

const NO_JOURNEYS: JourneyLookup = async () => null;

const WeightContext = createContext<WeightContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable so a test double — or a networked implementation — drops in unchanged. */
  repository?: WeightRepository;
}>;

function stillThere(entries: readonly WeightEntry[], id: string): WeightEntry {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry) throw new RefusedError('That weigh-in is no longer there. Nothing was changed.');
  return entry;
}

export function WeightProvider({ children, repository = asyncStorageWeightRepository }: Props) {
  const session = useSession();
  const [status, setStatus] = useState<WeightState['status']>('loading');
  const [entries, setEntries] = useState<WeightEntry[]>([]);
  const [preferences, setPreferences] = useState<WeightPreferences>(DEFAULT_WEIGHT_PREFERENCES);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [someHeld, setSomeHeld] = useState(false);

  const list = useMemo(
    () => createSafeList(session, JOURNEY_RECORDS, repository.getEntries, repository.saveEntries),
    [session, repository],
  );
  const mounted = useRef(true);
  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);
  /** What was deleted here last, by id, as it was stored. Putting it back exactly so gives it no new date. */
  const removed = useRef(new Map<string, WeightEntry>());
  const lookup = useRef<JourneyLookup>(NO_JOURNEYS);
  const setJourneyLookup = useCallback((next: JourneyLookup) => {
    lookup.current = next;
  }, []);

  /** Shows what is stored, if that is known. */
  const show = useCallback(() => {
    const known = list.peek();
    if (known === null || !mounted.current) return;
    setEntries(known);
    setSomeHeld(list.held().length > 0);
    setLoadFailed(false);
  }, [list]);

  /** Throws unless `entry` may be written, or taken away, as it stands. */
  const requireOwner = useCallback(async (entry: WeightEntry, newDate: boolean) => {
    if (!entry.journeyId) return;
    const journey = await lookup.current(entry.journeyId);
    if (!journey) throw new RefusedError("VITA can't find the Journey this belongs to. Nothing was changed.");
    if (journey.status !== 'active') throw new RefusedError('That Journey is finished, so its weigh-ins stay as they are.');
    // Only a new date can be a wrong one.
    if (newDate && !isWithinJourneyStart(entry.loggedAt, journey)) {
      throw new RefusedError('That date is before this Journey began. Nothing was changed.');
    }
  }, []);

  const reload = useCallback(async () => {
    setStatus('loading');
    try {
      await list.load();
      if (!mounted.current) return;
      show();
      setError(null);
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your weight history.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list, show]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    // Only a display unit: if it cannot be read, the default does.
    repository.getPreferences().then(
      (stored) => {
        if (mounted.current && stored) setPreferences(stored);
      },
      () => undefined,
    );
    return () => {
      mounted.current = false;
    };
  }, [reload, repository]);

  const commit = useCallback(
    async (change: (current: WeightEntry[]) => Promise<WeightEntry[]>): Promise<boolean> => {
      try {
        await list.update(change);
        setError(null);
        return true;
      } catch (error) {
        failure.current = failureMessage(error, "We couldn't save that. Nothing was changed.");
        setError(failure.current);
        return false;
      } finally {
        show();
      }
    },
    [list, show],
  );

  const addEntry = useCallback(
    (weight: number, unit: WeightUnit, loggedAt?: Date, journeyId?: string) => {
      // Built before awaiting, so an invalid weight throws to the caller at once.
      const entry = createWeightEntry({ weight, unit, loggedAt, journeyId });
      return commit(async (current) => {
        await requireOwner(entry, true);
        return addWeightEntry(current, entry);
      });
    },
    [commit, requireOwner],
  );

  const updateEntry = useCallback(
    (id: string, changes: WeightEntryChanges, seen?: WeightEntry) =>
      commit(async (current) => {
        const entry = stillThere(current, id);
        const next = updateWeightEntry(current, id, changes);
        const changed = stillThere(next, id);
        requireUnchanged(entry, seen, changed);
        await requireOwner(changed, changed.loggedAt !== entry.loggedAt);
        return next;
      }),
    [commit, requireOwner],
  );

  const removeEntry = useCallback(
    (id: string, seen?: WeightEntry) =>
      commit(async (current) => {
        const entry = stillThere(current, id);
        requireUnchanged(entry, seen);
        await requireOwner(entry, false);
        removed.current.set(id, entry);
        return removeWeightEntry(current, id);
      }),
    [commit, requireOwner],
  );

  const restoreEntry = useCallback(
    (shown: WeightEntry) =>
      commit(async (current) => {
        const deleted = removed.current.get(shown.id);
        const entry = deleted ?? shown;
        if (current.some((existing) => existing.id === entry.id)) throw new RefusedError('That entry is already there.');
        await requireOwner(entry, !deleted);
        return addWeightEntry(current, entry);
      }),
    [commit, requireOwner],
  );

  const changeFirst = useCallback(
    async (change: (current: WeightEntry[]) => WeightEntry[]) => {
      try {
        await list.updateNow(change);
      } finally {
        show();
      }
    },
    [list, show],
  );
  const putFirstEntry = useCallback(
    (entry: WeightEntry, replaces: readonly WeightEntry[]) =>
      changeFirst((current) => {
        const idHeld = (id: string) => list.held().some((raw) => isRecord(raw) && raw.id === id);
        if (current.some((other) => other.id === entry.id) || idHeld(entry.id)) throw new RecordConflictError('weight');
        // Compared here, with what is stored at this moment: an id alone says nothing about whose it is.
        const theirs = (other: WeightEntry) => !idHeld(other.id) && replaces.some((left) => sameStored(left, other));
        return addWeightEntry(current.filter((other) => !theirs(other)), entry);
      }),
    [changeFirst, list],
  );
  const dropFirstEntry = useCallback(
    (entry: WeightEntry) =>
      changeFirst((current) => {
        const there = current.find((other) => other.id === entry.id);
        if (there && !sameStored(there, entry)) throw new RecordConflictError('weight');
        return removeWeightEntry(current, entry.id);
      }),
    [changeFirst],
  );

  const readStoredEntries = useCallback(async () => {
    let held: readonly unknown[] = [];
    const entries = await repository.getEntries((unusable) => (held = unusable));
    return { entries, held };
  }, [repository]);

  const setUnit = useCallback(
    async (unit: WeightUnit) => {
      const next: WeightPreferences = { unit };
      try {
        await session.write(() => repository.savePreferences(next));
        setPreferences(next);
        return true;
      } catch {
        failure.current = "We couldn't save your unit preference.";
        setError(failure.current);
        return false;
      }
    },
    [session, repository],
  );

  const value = useMemo<WeightContextValue>(
    () => ({
      status,
      entries,
      current: latestEntry(entries),
      unit: preferences.unit,
      error,
      loadFailed,
      someHeld,
      reload,
      addEntry,
      updateEntry,
      removeEntry,
      restoreEntry,
      setUnit,
      lastFailure,
      setJourneyLookup,
      putFirstEntry,
      dropFirstEntry,
      readStoredEntries,
    }),
    [
      status,
      entries,
      preferences.unit,
      error,
      loadFailed,
      someHeld,
      reload,
      addEntry,
      updateEntry,
      removeEntry,
      restoreEntry,
      setUnit,
      lastFailure,
      setJourneyLookup,
      putFirstEntry,
      dropFirstEntry,
      readStoredEntries,
    ],
  );

  return <WeightContext.Provider value={value}>{children}</WeightContext.Provider>;
}

export function useWeight(): WeightContextValue {
  const context = useContext(WeightContext);
  if (!context) throw new Error('useWeight must be used inside a WeightProvider.');
  return context;
}
