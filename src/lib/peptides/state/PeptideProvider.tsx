/**
 * The single source of truth for peptide definitions and setups.
 *
 * Context + `useReducer`, shaped like `NutritionProvider` and `WaterProvider`.
 * What the three share is `SafeList`, which owns every read and write: a
 * change is stored first and shown second, and a list that could not be read
 * is never written over. Administrations and routine days live in `history.ts`.
 *
 * Deliberately not here: dose calculation (3.6, a pure module screens call
 * directly) and injection sites (3.8).
 *
 * **Administrations joined in slice 3.7**, and they are day-keyed where
 * setups are not — a configuration does not belong to a calendar day the way
 * an injection does. Only a bounded window of recent days is held in memory;
 * a log grows forever and eagerly loading all of it would make every app
 * start slower for data almost nobody scrolls to. Older days are read on
 * demand by the history screen.
 *
 * That day-keying is also why this provider now has a rollover: today's
 * entries must become yesterday's while the app is open, without a restart.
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
import { todayLogDate, useDayRollover, type LogDate } from '../../daily';
import { newId } from '../../daily/ids';
import { isRecord } from '../../daily/guards';
import { RefusedError, SOME_HELD, createSafeList, failureMessage, rememberForSession, requireUnchanged } from '../../daily/safeList';
import { useSession } from '../../daily/useSession';
import { asStored, parseStored } from '../../daily/storage';
import { createNotes, isAbout } from '../../daily/unfinished';
import { PEPTIDE_CATALOG, findCatalogDefinition } from '../data/catalog';
import { asyncStoragePeptideRepository, parseCustomDefinition } from '../data/asyncStorageRepository';
import { PeptideKeys } from '../data/keys';
import type { PeptideRepository } from '../data/PeptideRepository';
import {
  NO_UNKNOWN_ANSWERS,
  isAnswerUnknown,
  statusFor,
  statusesForSetup,
  unknownFromHeld,
  type PeptideRoutineState,
  type RoutineDayStatus,
  type UnknownAnswers,
} from '../model/routine';
import { applySetupChanges, createPeptideSetup, type PeptideSetupChanges, type PeptideSetupDraft } from '../model/setups';
import type { PeptideDefinition, PeptideLogDraft, PeptideLogEntry, PeptideSetup } from '../model/types';
import { createPeptideHistory, type ClearedDay, type HistoryView, type SeenDay } from './history';

/**
 * How much history the provider keeps warm.
 *
 * Enough for a setup's "Recent Logs" and a first screen of history without a
 * read; the full history screen asks the repository for more. Bounded by days
 * rather than entries because the store enumerates day keys.
 */
const RECENT_DAYS = 60;

type Status = 'loading' | 'ready';

type PeptideState = {
  status: Status;
  setups: PeptideSetup[];
  /** Definitions the user created. The catalog is compiled, not stored. */
  customDefinitions: PeptideDefinition[];
  /** A bounded window of recent administrations, newest first. */
  logs: PeptideLogEntry[];
  /** What the user answered about planned days, within the loaded window. */
  routineStatuses: RoutineDayStatus[];
  /** Some administrations could not be read. One that is not in `logs` may still exist. */
  logsIncomplete: boolean;
  /** Days whose answer could not be read. Not the same as unanswered — see `isAnswerUnknown`. */
  unknownAnswers: UnknownAnswers;
  /** The local calendar day, refreshed on rollover so "today" stays honest. */
  today: LogDate;
  /** Set when persistence failed, so the UI can say so rather than look empty. */
  error: string | null;
  /** Routines could not be read. Empty lists beside `true` mean *unknown*, never *none*. */
  loadFailed: boolean;
};

type Action =
  | { type: 'loadStarted' }
  | {
      type: 'loadFinished';
      setups: PeptideSetup[];
      customDefinitions: PeptideDefinition[];
      history: HistoryView;
      loadFailed: boolean;
      error: string | null;
    }
  | { type: 'setSetups'; setups: PeptideSetup[] }
  | { type: 'setCustomDefinitions'; customDefinitions: PeptideDefinition[] }
  | { type: 'setHistory'; history: HistoryView }
  | { type: 'setToday'; today: LogDate }
  | { type: 'setError'; message: string | null };

function reducer(state: PeptideState, action: Action): PeptideState {
  switch (action.type) {
    case 'loadStarted':
      return { ...state, status: 'loading', error: null };
    case 'loadFinished':
      return {
        ...state,
        status: 'ready',
        setups: action.setups,
        customDefinitions: action.customDefinitions,
        ...action.history,
        loadFailed: action.loadFailed,
        error: action.error,
      };
    case 'setSetups':
      return { ...state, setups: action.setups, error: null };
    case 'setCustomDefinitions':
      return { ...state, customDefinitions: action.customDefinitions, error: null };
    case 'setHistory':
      return { ...state, ...action.history, error: null };
    case 'setToday':
      return { ...state, today: action.today };
    case 'setError':
      return { ...state, error: action.message };
  }
}

/**
 * Every write below reports whether it was stored. On `false` or `null` the
 * caller must not confirm it; `lastFailure` says why, and whether anything
 * changed.
 */
export type PeptideContextValue = PeptideState & {
  /** Reads everything again — Try again after `loadFailed`. */
  reload: () => Promise<void>;
  /** Why the last change did not go through, in words for the person. */
  lastFailure: () => string | null;
  /** The compiled catalog, exposed so screens never import the data module directly. */
  catalog: readonly PeptideDefinition[];
  /** Resolves a setup's `definitionId` across the catalog and custom definitions. */
  findDefinition: (definitionId: string) => PeptideDefinition | undefined;
  /** Creates and persists a custom definition, returning it so a setup can follow. */
  createCustomDefinition: (name: string, category?: string) => Promise<PeptideDefinition | null>;
  /** Creates a setup for a definition. Returns it so callers can navigate to it. */
  addSetup: (definitionId: string, draft?: PeptideSetupDraft) => Promise<PeptideSetup | null>;
  /** Refused if the setup is no longer the one that was `seen`. */
  updateSetup: (id: string, changes: PeptideSetupChanges, seen?: PeptideSetup) => Promise<boolean>;
  setSetupActive: (id: string, active: boolean) => Promise<boolean>;

  /**
   * ── Routines (slice 3.9) ─────────────────────────────────────────────
   *
   * Adding, configuring, pausing and removing are separate acts, because
   * they are separate decisions. The old flow ran them together and made
   * "I'm interested in this" cost a full configuration form.
   */
  /** Creates a `needs-setup` shell, or returns the routine that already exists. */
  addToRoutine: (definitionId: string) => Promise<PeptideSetup | null>;
  /** Saves configuration and makes the routine active in one step. */
  completeSetup: (id: string, changes: PeptideSetupChanges, seen?: PeptideSetup) => Promise<boolean>;
  setRoutineState: (id: string, state: PeptideRoutineState) => Promise<boolean>;
  /** Drops the routine. Logs, sites and day statuses are all left alone. */
  removeRoutine: (id: string) => Promise<boolean>;

  /**
   * ── Routine days ─────────────────────────────────────────────────────
   *
   * A day the user answered has a record; a day they did not has nothing.
   * There is deliberately no way to write "unconfirmed".
   */
  /**
   * What a day shows now. A sheet or screen that stays open takes this when it
   * opens and passes it back as `seen`, so it cannot act on records saved
   * since. Without `seen`, these use what is showing when they are called.
   */
  dayAsShown: (setupId: string, logDate: LogDate) => SeenDay;
  /** Records an administration *and* the status linked to it, in that order. */
  markTaken: (setupId: string, draft: PeptideLogDraft, seen?: SeenDay) => Promise<PeptideLogEntry | null>;
  /** Records a deliberate skip. Never creates an administration. */
  markSkipped: (setupId: string, logDate: LogDate, seen?: SeenDay) => Promise<boolean>;
  /** Clears a day's answer, returning what was removed so Undo can replace it. */
  clearRoutineDay: (setupId: string, logDate: LogDate, seen?: SeenDay) => Promise<ClearedDay | null>;
  restoreRoutineDay: (status: RoutineDayStatus, log?: PeptideLogEntry) => Promise<boolean>;
  routineStatusFor: (setupId: string, logDate: LogDate) => RoutineDayStatus | undefined;
  /** An answer for this day may be stored but could not be read. */
  isAnswerUnknown: (setupId: string, logDate: LogDate) => boolean;
  routineStatusesForSetup: (setupId: string) => RoutineDayStatus[];

  /**
   * ── Administrations ──────────────────────────────────────────────────
   *
   * The snapshot is taken here, from the setup as it stands now. Every read
   * below returns stored entries untouched — no history is ever recomputed
   * from a setup that may have changed since.
   */
  addLog: (setupId: string, draft: PeptideLogDraft) => Promise<PeptideLogEntry | null>;
  /** `seen` is the entry as the screen opened it. Refused if it has been changed since. */
  updateLog: (entryId: string, draft: PeptideLogDraft, seen?: PeptideLogEntry) => Promise<boolean>;
  deleteLog: (entryId: string, seen?: PeptideLogEntry) => Promise<boolean>;
  /** Re-inserts a deleted entry exactly as it was, for Undo. */
  restoreLog: (entry: PeptideLogEntry) => Promise<boolean>;
  /** Everything recorded for one setup, newest first, within the loaded window. */
  logsForSetup: (setupId: string) => PeptideLogEntry[];
  /** Everything recorded on one day, newest first. */
  logsForDate: (logDate: LogDate) => PeptideLogEntry[];
  findLog: (entryId: string) => PeptideLogEntry | undefined;

  /**
   * ── Historical reads (slice 5.5B) ────────────────────────────────────
   *
   * The window above stays what it is: enough for Today, Recent Activity and
   * a first screen of history without a read. A screen that genuinely needs
   * an older range asks for it, gets it, and holds it itself.
   *
   * **This is a read, not a load.** Nothing is merged into the warm arrays,
   * so browsing five months of calendar cannot slowly turn the provider into
   * every log the user has ever written, and Peptides Home never waits on
   * one. The repository is reached through the provider so the injected seam
   * is still the only way to storage — screens never import it directly.
   */
  readHistory: (startDate: LogDate, endDate: LogDate) => Promise<PastHistory>;
  /** The oldest day any peptide history exists for, or `null`. */
  earliestHistoryDate: () => Promise<LogDate | null>;
};

/** A range read from storage. Rejects if a day in it is unreadable; `unknown` covers answers that were held. */
export type PastHistory = {
  logs: PeptideLogEntry[];
  statuses: RoutineDayStatus[];
  unknown: UnknownAnswers;
  logsIncomplete: boolean;
};

const PeptideContext = createContext<PeptideContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable, so tests can use their own. */
  repository?: PeptideRepository;
}>;

/**
 * A custom peptide that was saved but whose routine was not. Creating one and
 * adding it are two saves, so a retry after the second fails reuses the first.
 * Shared by the whole app, so mounting the provider again does not forget it,
 * and noted (`daily/unfinished.ts`), so closing the app does not either. It is
 * shown nowhere and never added by itself: the person may have thought again.
 * Each is kept until its own routine exists, whatever else is added meanwhile.
 */
const unplaced = new Set<string>();
rememberForSession(() => unplaced.clear());
const notes = createNotes<{ definition: PeptideDefinition }>('custom-peptide', (value, id) => {
  const definition = parseStored(parseCustomDefinition, value.definition);
  return definition?.id === id ? { definition } : null;
});

export function PeptideProvider({ children, repository = asyncStoragePeptideRepository }: Props) {
  const session = useSession();
  const [state, dispatch] = useReducer(reducer, {
    status: 'loading',
    setups: [],
    customDefinitions: [],
    logs: [],
    routineStatuses: [],
    logsIncomplete: false,
    unknownAnswers: NO_UNKNOWN_ANSWERS,
    today: todayLogDate(),
    error: null,
    loadFailed: false,
  });

  const lists = useMemo(
    () => ({
      setups: createSafeList<PeptideSetup>(
        session,
        PeptideKeys.setups,
        (onHeld) => repository.getSetups(onHeld),
        (next) => repository.saveSetups(next),
      ),
      definitions: createSafeList<PeptideDefinition>(
        session,
        PeptideKeys.customDefinitions,
        (onHeld) => repository.getCustomDefinitions(onHeld),
        (next) => repository.saveCustomDefinitions(next),
      ),
    }),
    [session, repository],
  );
  const history = useMemo(() => createPeptideHistory(repository, session), [repository, session]);
  /** The definitions some routine is for, held routines included. */
  const usedDefinitions = useCallback(async () => {
    let held: readonly unknown[] = [];
    const setups: readonly unknown[] = await repository.getSetups((unusable) => (held = unusable));
    return new Set([...setups, ...held].map((setup) => (isRecord(setup) ? setup.definitionId : undefined)));
  }, [repository]);
  /** For a task that holds the definitions' lock. */
  const recallUnplaced = useCallback(
    () =>
      notes.ready(async (_note, id) => {
        const there = (await lists.definitions.loadNow()).some((other) => other.id === id);
        // One that cannot be read may still be this one.
        if ((!there && lists.definitions.held().length === 0) || (await usedDefinitions()).has(id)) return true;
        unplaced.add(id);
        return false;
      }),
    [lists, usedDefinitions],
  );
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    dispatch({ type: 'loadStarted' });
    const [setups, definitions] = await Promise.allSettled([
      lists.setups.load(),
      session.exclusive(PeptideKeys.customDefinitions, async () => {
        await recallUnplaced().catch(() => undefined);
        return lists.definitions.loadNow();
      }),
      history.load(RECENT_DAYS),
    ]);
    if (!mounted.current) return;

    const view = history.view();
    const loadFailed = setups.status === 'rejected' || definitions.status === 'rejected';
    const historyMissing = view.logsIncomplete || view.unknownAnswers.everything || view.unknownAnswers.days.size > 0;
    dispatch({
      type: 'loadFinished',
      setups: lists.setups.peek() ?? [],
      customDefinitions: lists.definitions.peek() ?? [],
      history: view,
      loadFailed,
      error: loadFailed
        ? "We couldn't load your peptides."
        : historyMissing
          ? "Some of your peptide history couldn't be loaded."
          : lists.setups.held().length + lists.definitions.held().length > 0
            ? SOME_HELD
            : null,
    });
  }, [session, lists, history, recallUnplaced]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);
  const fail = useCallback((error: unknown, unchanged: string) => {
    failure.current = failureMessage(error, unchanged);
    dispatch({ type: 'setError', message: failure.current });
  }, []);

  const changeSetups = useCallback(
    async (change: (current: PeptideSetup[]) => PeptideSetup[] | null): Promise<boolean> => {
      try {
        const next = await lists.setups.update(change);
        if (next) dispatch({ type: 'setSetups', setups: next });
        return next !== null;
      } catch (error) {
        fail(error, "We couldn't save that. Nothing was changed.");
        return false;
      }
    },
    [lists, fail],
  );

  /** Runs one change to administrations or routine days, and shows what is stored afterwards either way. */
  const changeHistory = useCallback(
    async <R,>(change: Promise<R>): Promise<{ done: R } | null> => {
      try {
        const done = await change;
        dispatch({ type: 'setHistory', history: history.view() });
        return { done };
      } catch (error) {
        dispatch({ type: 'setHistory', history: history.view() });
        fail(error, "We couldn't save that. Nothing was changed.");
        return null;
      }
    },
    [history, fail],
  );

  const findSetup = useCallback(
    (id: string) => lists.setups.peek()?.find((setup) => setup.id === id),
    [lists],
  );

  const findDefinition = useCallback(
    (definitionId: string) =>
      findCatalogDefinition(definitionId) ??
      lists.definitions.peek()?.find((definition) => definition.id === definitionId),
    [lists],
  );

  const createCustomDefinition = useCallback(
    async (name: string, category?: string) => {
      const definition: PeptideDefinition = {
        id: newId('custom'),
        name: name.trim(),
        classification: 'custom',
        origin: 'user',
        ...(category?.trim() ? { category: category.trim() } : {}),
      };
      try {
        let saved = definition;
        await session.exclusive(PeptideKeys.customDefinitions, async () => {
          await recallUnplaced();
          // It may be the very one being added.
          if (notes.unchecked()) throw new RefusedError("VITA couldn't check an earlier peptide that wasn't completely added. Nothing was saved. Try again.");
          const mayBeLeft = (id: string) => unplaced.has(id) || notes.damaged().some((note) => isAbout(note, id));
          await lists.definitions.updateNow(async (current) => {
            const alike = current.filter(
              (one) => mayBeLeft(one.id) && one.name === definition.name && one.category === definition.category,
            );
            const used = alike.length > 0 ? await usedDefinitions() : null;
            const left = alike.find((one) => !used!.has(one.id));
            if (left) {
              saved = left;
              unplaced.add(left.id);
              return null;
            }
            await notes.begin(definition.id, { definition: asStored(definition) as PeptideDefinition });
            unplaced.add(definition.id);
            return [...current, definition];
          });
        });
        dispatch({ type: 'setCustomDefinitions', customDefinitions: lists.definitions.peek() ?? [] });
        return saved;
      } catch (error) {
        fail(error, "We couldn't save that peptide.");
        return null;
      }
    },
    [session, lists, recallUnplaced, usedDefinitions, fail],
  );

  const addSetup = useCallback(
    async (definitionId: string, draft: PeptideSetupDraft = {}) => {
      const setup = createPeptideSetup(definitionId, draft);
      return (await changeSetups((current) => [...current, setup])) ? setup : null;
    },
    [changeSetups],
  );

  const updateSetup = useCallback(
    (id: string, changes: PeptideSetupChanges, seen?: PeptideSetup) =>
      changeSetups((current) =>
        current.some((setup) => setup.id === id)
          ? current.map((setup) => {
              if (setup.id !== id) return setup;
              const next = applySetupChanges(setup, changes);
              // When it was last saved is no difference in itself.
              requireUnchanged(setup, seen, { ...next, updatedAt: setup.updatedAt });
              return next;
            })
          : null,
      ),
    [changeSetups],
  );

  /**
   * Deactivation is a state change, never a deletion. The setup keeps every
   * field, and once logging exists its history stays intact and independent
   * of whether the setup is currently active.
   */
  const setSetupActive = useCallback(
    (id: string, active: boolean) => updateSetup(id, { routineState: active ? 'active' : 'inactive' }),
    [updateSetup],
  );

  const addLog = useCallback(
    async (setupId: string, draft: PeptideLogDraft): Promise<PeptideLogEntry | null> => {
      const setup = findSetup(setupId);
      if (!setup) {
        fail(new RefusedError("That routine isn't loaded. Nothing was recorded."), '');
        return null;
      }
      return (await changeHistory(history.add(setup, draft)))?.done ?? null;
    },
    [findSetup, history, changeHistory, fail],
  );

  const updateLog = useCallback(
    async (entryId: string, draft: PeptideLogDraft, seen?: PeptideLogEntry) =>
      (await changeHistory(history.update(entryId, draft, seen))) !== null,
    [history, changeHistory],
  );
  const deleteLog = useCallback(
    async (entryId: string, seen?: PeptideLogEntry) => (await changeHistory(history.remove(entryId, seen))) !== null,
    [history, changeHistory],
  );
  const restoreLog = useCallback(
    async (entry: PeptideLogEntry) => (await changeHistory(history.restore(entry))) !== null,
    [history, changeHistory],
  );

  const logsForSetup = useCallback(
    (setupId: string) => state.logs.filter((entry) => entry.setupId === setupId),
    [state.logs],
  );

  const logsForDate = useCallback(
    (logDate: LogDate) => state.logs.filter((entry) => entry.logDate === logDate),
    [state.logs],
  );

  const findLog = useCallback(
    (entryId: string) => state.logs.find((entry) => entry.id === entryId),
    [state.logs],
  );

  /* ── routines ──────────────────────────────────────────────────────── */

  /**
   * Adding a peptide is not configuring one.
   *
   * Creates a shell in `needs-setup` and stops. The old flow dropped the user
   * straight into a long form at the moment they had only decided they were
   * interested, which is why the founder described the whole path as
   * friction. Configuring is a separate act, done when they are ready.
   *
   * **One current routine per definition.** Tapping *Add to Routine* twice —
   * or coming back to the page later — returns whatever routine already
   * exists rather than creating a second one, in any state. Removed routines
   * are gone from the store and so do not count as current, which is what
   * makes re-adding work.
   */
  const addToRoutine = useCallback(
    async (definitionId: string) => {
      const shell = createPeptideSetup(definitionId, {}, new Date(), 'needs-setup');
      let routine = shell;
      const added = await changeSetups((current) => {
        const existing = current.find((setup) => setup.definitionId === definitionId);
        if (!existing) return [...current, shell];
        routine = existing;
        return null;
      });
      if (!added && routine === shell) return null;
      if (unplaced.delete(definitionId)) await notes.finish(definitionId);
      return routine;
    },
    [changeSetups],
  );

  /** Saving Setup is what makes a routine active — there is no separate switch. */
  const completeSetup = useCallback(
    (id: string, changes: PeptideSetupChanges, seen?: PeptideSetup) =>
      updateSetup(id, { ...changes, routineState: 'active' }, seen),
    [updateSetup],
  );

  const setRoutineState = useCallback(
    (id: string, routineState: PeptideRoutineState) => updateSetup(id, { routineState }),
    [updateSetup],
  );

  /**
   * Removing a routine removes the routine, and nothing else.
   *
   * Logs are day-keyed and independent, statuses likewise; neither is touched
   * here. That is the entire point — someone stopping a peptide still took
   * it, and a health app that erases what happened because you stopped
   * tracking it is destroying the record it exists to keep. Names still
   * resolve afterwards because a log carries its own `definitionId`.
   */
  const removeRoutine = useCallback(
    (id: string) =>
      changeSetups((current) =>
        current.some((setup) => setup.id === id) ? current.filter((setup) => setup.id !== id) : null,
      ),
    [changeSetups],
  );

  /* ── routine day statuses ──────────────────────────────────────────── */

  const markTaken = useCallback(
    async (setupId: string, draft: PeptideLogDraft, seen?: SeenDay): Promise<PeptideLogEntry | null> => {
      const setup = findSetup(setupId);
      if (!setup) {
        fail(new RefusedError("That routine isn't loaded. Nothing was recorded."), '');
        return null;
      }
      return (await changeHistory(history.markTaken(setup, draft, seen)))?.done ?? null;
    },
    [findSetup, history, changeHistory, fail],
  );
  const markSkipped = useCallback(
    async (setupId: string, logDate: LogDate, seen?: SeenDay) =>
      (await changeHistory(history.markSkipped(setupId, logDate, seen))) !== null,
    [history, changeHistory],
  );
  const clearRoutineDay = useCallback(
    async (setupId: string, logDate: LogDate, seen?: SeenDay) =>
      (await changeHistory(history.clearDay(setupId, logDate, seen)))?.done ?? null,
    [history, changeHistory],
  );
  const restoreRoutineDay = useCallback(
    async (status: RoutineDayStatus, log?: PeptideLogEntry) =>
      (await changeHistory(history.restoreDay(status, log))) !== null,
    [history, changeHistory],
  );

  const answerUnknown = useCallback(
    (setupId: string, logDate: LogDate) => isAnswerUnknown(state.unknownAnswers, setupId, logDate),
    [state.unknownAnswers],
  );

  const routineStatusFor = useCallback(
    (setupId: string, logDate: LogDate) => statusFor(state.routineStatuses, setupId, logDate),
    [state.routineStatuses],
  );

  const routineStatusesForSetup = useCallback(
    (setupId: string) => statusesForSetup(state.routineStatuses, setupId),
    [state.routineStatuses],
  );

  /**
   * Today has to change while the app is open. Without this, an entry logged
   * at 00:05 would land on a date the UI still believes is tomorrow.
   */
  const todayRef = useRef(state.today);
  todayRef.current = state.today;
  useDayRollover({
    getCurrentDate: useCallback(() => todayRef.current, []),
    // Peptides has no "browse another day" mode, so it always follows today.
    getIsFollowingToday: useCallback(() => true, []),
    onRollover: useCallback((today: LogDate) => dispatch({ type: 'setToday', today }), []),
  });

  /**
   * One range, read straight through to storage.
   *
   * Deliberately not cached here: the caller knows which month it is showing
   * and when that stops being true, and a cache in the provider would have to
   * be invalidated by every write in the app. Errors are thrown rather than
   * swallowed so the screen can tell *failed* from *empty* — a calendar that
   * rendered a failed read as an empty month would be inventing history.
   */
  const readHistory = useCallback(
    async (startDate: LogDate, endDate: LogDate) => {
      const heldLogs = new Map<LogDate, readonly unknown[] | null>();
      const days = new Map<LogDate, 'all' | ReadonlySet<string>>();
      const [logs, statuses] = await Promise.all([
        repository.getLogsInRange(startDate, endDate, (day, held) => heldLogs.set(day, held)),
        repository.getRoutineStatusesInRange(startDate, endDate, (day, held) => days.set(day, unknownFromHeld(held))),
      ]);
      history.addUnsure(logs, heldLogs, statuses, days);
      return { logs, statuses, unknown: { everything: false, days }, logsIncomplete: heldLogs.size > 0 };
    },
    [repository, history],
  );

  const earliestHistoryDate = useCallback(
    () => repository.getEarliestHistoryDate(),
    [repository],
  );

  const value = useMemo<PeptideContextValue>(
    () => ({
      ...state,
      reload,
      lastFailure,
      catalog: PEPTIDE_CATALOG,
      findDefinition,
      createCustomDefinition,
      addSetup,
      updateSetup,
      setSetupActive,
      addToRoutine,
      completeSetup,
      setRoutineState,
      removeRoutine,
      dayAsShown: history.shownDay,
      markTaken,
      markSkipped,
      clearRoutineDay,
      restoreRoutineDay,
      routineStatusFor,
      isAnswerUnknown: answerUnknown,
      routineStatusesForSetup,
      addLog,
      updateLog,
      deleteLog,
      restoreLog,
      logsForSetup,
      logsForDate,
      findLog,
      readHistory,
      earliestHistoryDate,
    }),
    [
      state,
      reload,
      lastFailure,
      findDefinition,
      createCustomDefinition,
      addSetup,
      updateSetup,
      setSetupActive,
      addToRoutine,
      completeSetup,
      setRoutineState,
      removeRoutine,
      history,
      markTaken,
      markSkipped,
      clearRoutineDay,
      restoreRoutineDay,
      routineStatusFor,
      answerUnknown,
      routineStatusesForSetup,
      addLog,
      updateLog,
      deleteLog,
      restoreLog,
      logsForSetup,
      logsForDate,
      findLog,
      readHistory,
      earliestHistoryDate,
    ],
  );

  return <PeptideContext.Provider value={value}>{children}</PeptideContext.Provider>;
}

export function usePeptideContext(): PeptideContextValue {
  const context = useContext(PeptideContext);
  if (!context) {
    throw new Error('usePeptideContext must be used inside a PeptideProvider (mounted in src/app/_layout.tsx).');
  }
  return context;
}
