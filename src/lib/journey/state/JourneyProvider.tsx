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
 * If even the removal fails, the person is told that some of it may have been
 * saved, and what is left is a weigh-in that names a Journey which does not
 * exist. A weigh-in is only ever shown *through* its Journey, so it is shown
 * nowhere, and starting again replaces it instead of adding a second. Only a
 * weigh-in whose Journey is confirmed not to exist is ever replaced.
 *
 * If the app closes between the two, the note left first (`daily/unfinished.ts`)
 * holds both, and the next launch writes the Journey that is missing. Only if
 * its weigh-in is there exactly as written, and nothing else stands in its way.
 * A weigh-in that is not exactly the one written is never removed or replaced,
 * whatever id a note gives, and the note that names it is kept.
 *
 * Nothing here is created for the user: no Journey on first run, and none
 * from old 6.4 weigh-ins. If the stored Journeys cannot be read, or one is
 * held, none can be started either: one may already be active.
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
import {
  RefusedError,
  SaveFailedError,
  UnfinishedError,
  createSafeList,
  failureMessage,
  rememberForSession,
  undoAndThrow,
} from '../../daily/safeList';
import { useSession } from '../../daily/useSession';
import { isRecord } from '../../daily/guards';
import { parseStored, sameStored } from '../../daily/storage';
import { createNotes, tellPerson } from '../../daily/unfinished';
import { asyncStorageJourneyRepository, parseJourney } from '../data/asyncStorageJourneyRepository';
import { parseWeightEntry } from '../data/asyncStorageRepository';
import type { JourneyRepository } from '../data/JourneyRepository';
import { JOURNEY_RECORDS } from '../data/keys';
import { createWeightEntry } from '../model/entries';
import {
  activeJourney,
  addJourney,
  canExtendTo,
  completeJourney,
  createJourney,
  extendJourney,
  pastJourneys,
  replaceJourney,
  type Journey,
} from '../model/journeys';
import type { WeightEntry, WeightUnit } from '../model/types';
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
  /** Some stored Journeys are kept but cannot be used, so `active: null` does not mean there is none. */
  someHeld: boolean;
  /** Reads both again. */
  reload: () => Promise<void>;
  /** Resolves the new Journey, or `null` when it could not be saved — `lastFailure` says what that left. */
  startJourney: (input: StartJourneyInput) => Promise<Journey | null>;
  extendJourney: (id: string, newEnd: LogDate) => Promise<boolean>;
  finishJourney: (id: string) => Promise<boolean>;
  /** Why the last change did not go through, in words for the person. */
  lastFailure: () => string | null;
  /** Reads one stored Journey, for a task that already holds `JOURNEY_RECORDS`. */
  findStoredJourney: (id: string) => Promise<Journey | null>;
};

const JourneyContext = createContext<JourneyContextValue | null>(null);

type Props = PropsWithChildren<{
  repository?: JourneyRepository;
  /** Injectable "today" for tests; defaults to the device's local day. */
  today?: () => LogDate;
}>;

/**
 * First weigh-ins that may have been left without their Journey, exactly as
 * written, by the Journey they were for. Shared by the whole app, like the queue: the provider can
 * be mounted again while one is still on disk.
 */
const stranded = new Map<string, WeightEntry>();
rememberForSession(() => stranded.clear());

/** A Journey being started, under its own id. */
const notes = createNotes<{ first: WeightEntry; journey: Journey }>('journey', (value, id) => {
  const first = parseStored(parseWeightEntry, value.first);
  const journey = parseStored(parseJourney, value.journey);
  return first && journey?.id === id && journey.status === 'active' && first.journeyId === id ? { first, journey } : null;
});

export function JourneyProvider({ children, repository = asyncStorageJourneyRepository, today = todayLogDate }: Props) {
  const weight = useWeight();
  const session = useSession();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [journeys, setJourneys] = useState<Journey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [someHeld, setSomeHeld] = useState(false);
  const list = useMemo(
    () => createSafeList(session, JOURNEY_RECORDS, repository.getJourneys, repository.saveJourneys),
    [session, repository],
  );
  const mounted = useRef(true);

  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);

  const findStoredJourney = useCallback(
    async (id: string) => (await repository.getJourneys()).find((journey) => journey.id === id) ?? null,
    [repository],
  );
  const { setJourneyLookup } = weight;
  useEffect(() => {
    setJourneyLookup(findStoredJourney);
    return () => setJourneyLookup(async () => null);
  }, [setJourneyLookup, findStoredJourney]);

  const { putFirstEntry, dropFirstEntry, readStoredEntries } = weight;
  /** Every task here, so an interrupted start is settled before anything else happens. */
  const run = useCallback(
    <R,>(task: () => Promise<R>, settled: (ready: Promise<void>) => Promise<void> = (ready) => ready): Promise<R> =>
      session.exclusive(JOURNEY_RECORDS, async () => {
        const ready = notes.ready(async ({ first, journey }) => {
          const current = await list.loadNow();
          // Saved after all. Whatever has happened to it since, it was started.
          if (current.some((other) => other.id === journey.id)) return true;
          const { entries, held } = await readStoredEntries();
          const concerns = (other: unknown) => isRecord(other) && (other.id === first.id || other.journeyId === journey.id);
          // Nothing was written, or it was taken back.
          if (!entries.some(concerns) && held.every((raw) => isRecord(raw) && raw.id !== undefined && !concerns(raw))) return true;
          const weighIn = entries.find((entry) => sameStored(entry, first));
          // Not the one this change wrote: a different record, or changed since. Not VITA's to touch.
          if (!weighIn || held.some(concerns)) return false;
          stranded.set(journey.id, first);
          const mayStart =
            list.held().length === 0 &&
            !activeJourney(current) &&
            current.every((other) => Date.parse(other.createdAt) < Date.parse(journey.createdAt));
          if (!mayStart) return false;
          await list.updateNow((stored) => addJourney(stored, journey));
          stranded.delete(journey.id);
          tellPerson(`Starting “${journey.name}” didn't finish last time. It is saved now, with its starting weight.`);
          return true;
        });
        await settled(ready);
        return task();
      }),
    [session, list, readStoredEntries],
  );

  /** Shows what is stored, if that is known. */
  const show = useCallback(() => {
    const known = list.peek();
    if (known === null || !mounted.current) return;
    setJourneys(known);
    setSomeHeld(list.held().length > 0);
    setLoadFailed(false);
  }, [list]);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      // If an interrupted start cannot be settled, Journeys are still shown.
      await run(list.loadNow, (ready) => ready.catch(() => undefined));
      if (!mounted.current) return;
      show();
      setError(null);
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your Journeys.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list, run, show]);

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

  /** Runs one change. On failure, explains it and resolves `null`. */
  const attempt = useCallback(
    async <R,>(task: () => Promise<R>): Promise<R | null> => {
      try {
        const result = await task();
        setError(null);
        return result;
      } catch (error) {
        failure.current = failureMessage(error, "We couldn't save your Journey. Nothing was changed.");
        setError(failure.current);
        return null;
      } finally {
        show();
      }
    },
    [show],
  );

  const startJourney = useCallback(
    ({ name, plannedEndDate, startingWeight, unit, now = new Date() }: StartJourneyInput) =>
      attempt(() =>
        run(async () => {
          const current = await list.loadNow();
          if (activeJourney(current)) throw new RefusedError('A Journey is already active. Nothing was changed.');
          if (list.held().length > 0) {
            throw new RefusedError("A saved Journey can't be shown, so a new one can't be started yet. Nothing was changed.");
          }
          const created = createJourney({ name, plannedEndDate, now });
          // Always the newest, even after the clock was set back — see the repository's rule for which is active.
          const newest = Math.max(0, ...current.map((journey) => Date.parse(journey.createdAt)));
          const journey =
            newest < Date.parse(created.createdAt) ? created : { ...created, createdAt: new Date(newest + 1).toISOString() };
          const first = createWeightEntry({ weight: startingWeight, unit, loggedAt: now, journeyId: journey.id });

          // A Journey that seemed not to save may have been saved after all. Its weigh-in is then history.
          const replaces = [...stranded].filter(([owner]) => !current.some((other) => other.id === owner)).map(([, left]) => left);
          const takeBack = await notes.begin(journey.id, { first, journey });
          stranded.set(journey.id, first);
          try {
            await putFirstEntry(first, replaces);
          } catch (error) {
            if (!(error instanceof SaveFailedError) || error.unchanged) await takeBack();
            throw error;
          }
          try {
            await list.updateNow((stored) => addJourney(stored, journey));
          } catch (error) {
            const stored = list.peek();
            // It may have been saved after all, and its weigh-in with it.
            if (!stored || stored.some((other) => other.id === journey.id)) throw error;
            try {
              await undoAndThrow(error, () => dropFirstEntry(first));
            } catch (outcome) {
              if (!(outcome instanceof UnfinishedError)) await takeBack();
              throw outcome;
            }
          }
          await notes.finish(journey.id);
          stranded.delete(journey.id);
          // Only the notes whose weigh-in is really gone. If that cannot be read now, the next launch finds out.
          const left = await readStoredEntries().catch(() => null);
          for (const [owner, weighIn] of left ? [...stranded] : []) {
            const saved = current.some((other) => other.id === owner);
            if (!saved && [...left!.entries, ...left!.held].some((other) => isRecord(other) && other.id === weighIn.id)) continue;
            await notes.finish(owner);
            stranded.delete(owner);
          }
          return journey;
        }),
      ),
    [attempt, run, list, putFirstEntry, dropFirstEntry, readStoredEntries],
  );

  /** Changes the Journey as it is stored now, and only while it is active. */
  const changeActive = useCallback(
    async (id: string, change: (journey: Journey) => Journey | null) => {
      const saved = await attempt(() =>
        run(() =>
          list.updateNow((current) => {
            const journey = current.find((candidate) => candidate.id === id);
            if (journey?.status !== 'active') throw new RefusedError('That Journey is no longer active. Nothing was changed.');
            const next = change(journey);
            if (!next) throw new RefusedError('That date is not later than the current end. Nothing was changed.');
            return replaceJourney(current, next);
          }),
        ),
      );
      return saved !== null;
    },
    [attempt, run, list],
  );

  const extend = useCallback(
    (id: string, newEnd: LogDate) =>
      changeActive(id, (journey) =>
        canExtendTo(journey, newEnd, today()) ? extendJourney(journey, newEnd, today(), new Date()) : null,
      ),
    [changeActive, today],
  );

  const finish = useCallback((id: string) => changeActive(id, (journey) => completeJourney(journey)), [changeActive]);

  const value = useMemo<JourneyContextValue>(
    () => ({
      status: status === 'ready' && weight.status === 'ready' ? 'ready' : 'loading',
      journeys,
      active: activeJourney(journeys),
      past: pastJourneys(journeys),
      error: error ?? weight.error,
      loadFailed: loadFailed || weight.loadFailed,
      someHeld,
      reload,
      startJourney,
      extendJourney: extend,
      finishJourney: finish,
      lastFailure,
      findStoredJourney,
    }),
    [status, weight.status, weight.error, weight.loadFailed, journeys, error, loadFailed, someHeld, reload, startJourney, extend, finish, lastFailure, findStoredJourney],
  );

  return <JourneyContext.Provider value={value}>{children}</JourneyContext.Provider>;
}

export function useJourneys(): JourneyContextValue {
  const context = useContext(JourneyContext);
  if (!context) throw new Error('useJourneys must be used inside a JourneyProvider (mounted in src/app/_layout.tsx).');
  return context;
}
