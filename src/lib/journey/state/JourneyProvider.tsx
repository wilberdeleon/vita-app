/**
 * Journey lifecycle state (slice 6.5) — sits inside `WeightProvider`, because
 * starting a Journey writes its first weigh-in.
 *
 * ## Starting a Journey is all-or-nothing
 *
 * A Journey is never active without its starting weight, and a starting
 * weight never exists without its Journey. Two storage keys cannot be
 * written in one transaction, so the order is chosen for safety:
 *
 * 1. The starting weigh-in is written first, already carrying the new
 *    Journey's id. If that fails, nothing has been written.
 * 2. The Journey is written. If that fails, the weigh-in is removed again.
 *
 * If even the rollback fails, what is left is a weigh-in that names a Journey
 * which does not exist — and a weigh-in is only ever shown *through* its
 * Journey, so it is shown nowhere. The impossible visible state — an active
 * Journey with no start — cannot occur.
 *
 * Nothing here is created for the user: no Journey on first run, and none
 * from old 6.4 weigh-ins. If the stored Journeys cannot be read, none can be
 * started either: one may already be active.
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
import { todayLogDate, type LogDate } from '../../daily/dates';
import { createSafeList } from '../../daily/safeList';
import { asyncStorageJourneyRepository } from '../data/asyncStorageJourneyRepository';
import type { JourneyRepository } from '../data/JourneyRepository';
import { createWeightEntry } from '../model/entries';
import {
  activeJourney,
  addJourney,
  completeJourney,
  createJourney,
  extendJourney,
  pastJourneys,
  replaceJourney,
  type Journey,
} from '../model/journeys';
import type { WeightUnit } from '../model/types';
import { useWeight } from './WeightProvider';

export type StartJourneyInput = {
  name: string;
  plannedEndDate: LogDate;
  startingWeight: number;
  unit: WeightUnit;
  /** Injectable; defaults to now. Both the Journey and its first weigh-in use it. */
  now?: Date;
};

export type JourneyContextValue = {
  status: 'loading' | 'ready';
  journeys: Journey[];
  /** Derived: the one Journey with `status: 'active'`, or `null`. */
  active: Journey | null;
  /** Derived: completed Journeys, most recently finished first. */
  past: Journey[];
  error: string | null;
  /** Journeys or their weigh-ins could not be read. Not the same as having none. */
  loadFailed: boolean;
  /** Reads both again. */
  reload: () => Promise<void>;
  /** Resolves the new Journey, or `null` when nothing could be saved (and nothing was). */
  startJourney: (input: StartJourneyInput) => Promise<Journey | null>;
  extendJourney: (id: string, newEnd: LogDate) => Promise<boolean>;
  finishJourney: (id: string) => Promise<boolean>;
};

const JourneyContext = createContext<JourneyContextValue | null>(null);

type Props = PropsWithChildren<{
  repository?: JourneyRepository;
  /** Injectable "today" for tests; defaults to the device's local day. */
  today?: () => LogDate;
}>;

export function JourneyProvider({ children, repository = asyncStorageJourneyRepository, today = todayLogDate }: Props) {
  const weight = useWeight();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [journeys, setJourneys] = useState<Journey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const list = useMemo(
    () => createSafeList(repository.getJourneys, repository.saveJourneys),
    [repository],
  );
  const mounted = useRef(true);

  // The weigh-in boundary (6.7 correction): WeightProvider asks this lookup
  // for a Journey's start day before any Journey-owned write.
  const { setJourneyStarts } = weight;
  useEffect(() => {
    setJourneyStarts((id) => list.peek()?.find((journey) => journey.id === id)?.startDate ?? null);
    return () => setJourneyStarts(() => null);
  }, [setJourneyStarts, list]);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      await list.load();
      if (!mounted.current) return;
      setJourneys(list.peek() ?? []);
      setLoadFailed(false);
      setError(null);
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your Journeys.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const { reload: reloadWeight } = weight;
  const reload = useCallback(async () => {
    await Promise.all([load(), reloadWeight()]);
  }, [load, reloadWeight]);

  const commit = useCallback(
    async (change: (current: Journey[]) => Journey[] | null): Promise<boolean> => {
      try {
        const next = await list.update(change);
        if (next === null) return false;
        setJourneys(next);
        setLoadFailed(false);
        setError(null);
        return true;
      } catch {
        setError("We couldn't save your Journey.");
        return false;
      }
    },
    [list],
  );

  const startJourney = useCallback(
    async ({ name, plannedEndDate, startingWeight, unit, now = new Date() }: StartJourneyInput) => {
      try {
        if (activeJourney(await list.current())) return null;
      } catch {
        setError("We couldn't load your Journeys.");
        return null;
      }
      const journey = createJourney({ name, plannedEndDate, now });
      const first = createWeightEntry({ weight: startingWeight, unit, loggedAt: now, journeyId: journey.id });

      if (!(await weight.restoreEntry(first))) return null;
      // Checked again inside the change: two quick taps must not start two.
      if (!(await commit((current) => (activeJourney(current) ? null : addJourney(current, journey))))) {
        await weight.removeEntry(first.id);
        return null;
      }
      return journey;
    },
    [weight, list, commit],
  );

  const extend = useCallback(
    (id: string, newEnd: LogDate) =>
      commit((current) => {
        const journey = current.find((candidate) => candidate.id === id);
        if (!journey) return null;
        try {
          return replaceJourney(current, extendJourney(journey, newEnd, today(), new Date()));
        } catch {
          return null;
        }
      }),
    [commit, today],
  );

  const finish = useCallback(
    (id: string) =>
      commit((current) => {
        const journey = current.find((candidate) => candidate.id === id);
        if (!journey || journey.status !== 'active') return null;
        return replaceJourney(current, completeJourney(journey));
      }),
    [commit],
  );

  const value = useMemo<JourneyContextValue>(
    () => ({
      status: status === 'ready' && weight.status === 'ready' ? 'ready' : 'loading',
      journeys,
      active: activeJourney(journeys),
      past: pastJourneys(journeys),
      error: error ?? weight.error,
      loadFailed: loadFailed || weight.loadFailed,
      reload,
      startJourney,
      extendJourney: extend,
      finishJourney: finish,
    }),
    [status, weight.status, weight.error, weight.loadFailed, journeys, error, loadFailed, reload, startJourney, extend, finish],
  );

  return <JourneyContext.Provider value={value}>{children}</JourneyContext.Provider>;
}

export function useJourneys(): JourneyContextValue {
  const context = useContext(JourneyContext);
  if (!context) throw new Error('useJourneys must be used inside a JourneyProvider (mounted in src/app/_layout.tsx).');
  return context;
}
