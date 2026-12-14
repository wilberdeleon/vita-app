/**
 * The single source of truth for peptide definitions and setups.
 *
 * Context + `useReducer`, shaped like `NutritionProvider` and `WaterProvider`.
 * What the three share is `SafeList`, which owns every read and write: a
 * change is stored first and shown second, and a list that could not be read
 * is never written over.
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
import { createSafeList, type SafeList } from '../../daily/safeList';
import { PEPTIDE_CATALOG, findCatalogDefinition } from '../data/catalog';
import { asyncStoragePeptideRepository } from '../data/asyncStorageRepository';
import type { PeptideRepository } from '../data/PeptideRepository';
import { applyLogChanges, createLogEntry, sortLogsNewestFirst } from '../model/logs';
import {
  createRoutineStatus,
  statusFor,
  statusesForSetup,
  type PeptideRoutineState,
  type RoutineDayStatus,
} from '../model/routine';
import { applySetupChanges, createPeptideSetup, type PeptideSetupChanges, type PeptideSetupDraft } from '../model/setups';
import type { PeptideDefinition, PeptideLogDraft, PeptideLogEntry, PeptideSetup } from '../model/types';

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
      logs: PeptideLogEntry[];
      routineStatuses: RoutineDayStatus[];
      loadFailed: boolean;
      error: string | null;
    }
  | { type: 'setSetups'; setups: PeptideSetup[] }
  | { type: 'setCustomDefinitions'; customDefinitions: PeptideDefinition[] }
  | { type: 'setLogs'; logs: PeptideLogEntry[] }
  | { type: 'setRoutineStatuses'; routineStatuses: RoutineDayStatus[] }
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
        logs: action.logs,
        routineStatuses: action.routineStatuses,
        loadFailed: action.loadFailed,
        error: action.error,
      };
    case 'setSetups':
      return { ...state, setups: action.setups, error: null };
    case 'setCustomDefinitions':
      return { ...state, customDefinitions: action.customDefinitions, error: null };
    case 'setLogs':
      return { ...state, logs: action.logs, error: null };
    case 'setRoutineStatuses':
      return { ...state, routineStatuses: action.routineStatuses, error: null };
    case 'setToday':
      return { ...state, today: action.today };
    case 'setError':
      return { ...state, error: action.message };
  }
}

/**
 * Every write below reports whether it was stored. On `false` or `null`
 * nothing was changed, on screen or on disk, and the caller must not confirm it.
 */
export type PeptideContextValue = PeptideState & {
  /** Reads everything again — Try again after `loadFailed`. */
  reload: () => Promise<void>;
  /** The compiled catalog, exposed so screens never import the data module directly. */
  catalog: readonly PeptideDefinition[];
  /** Resolves a setup's `definitionId` across the catalog and custom definitions. */
  findDefinition: (definitionId: string) => PeptideDefinition | undefined;
  /** Creates and persists a custom definition, returning it so a setup can follow. */
  createCustomDefinition: (name: string, category?: string) => Promise<PeptideDefinition | null>;
  /** Creates a setup for a definition. Returns it so callers can navigate to it. */
  addSetup: (definitionId: string, draft?: PeptideSetupDraft) => Promise<PeptideSetup | null>;
  updateSetup: (id: string, changes: PeptideSetupChanges) => Promise<boolean>;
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
  completeSetup: (id: string, changes: PeptideSetupChanges) => Promise<boolean>;
  setRoutineState: (id: string, state: PeptideRoutineState) => Promise<boolean>;
  /** Drops the routine. Logs, sites and day statuses are all left alone. */
  removeRoutine: (id: string) => Promise<boolean>;

  /**
   * ── Routine days ─────────────────────────────────────────────────────
   *
   * A day the user answered has a record; a day they did not has nothing.
   * There is deliberately no way to write "unconfirmed".
   */
  /** Records an administration *and* the status linked to it, in that order. */
  markTaken: (setupId: string, draft: PeptideLogDraft) => Promise<PeptideLogEntry | null>;
  /** Records a deliberate skip. Never creates an administration. */
  markSkipped: (setupId: string, logDate: LogDate) => Promise<boolean>;
  /** Clears a day's answer, returning what was removed so Undo can replace it. */
  clearRoutineDay: (
    setupId: string,
    logDate: LogDate,
  ) => Promise<{ status: RoutineDayStatus; log?: PeptideLogEntry } | null>;
  restoreRoutineDay: (status: RoutineDayStatus, log?: PeptideLogEntry) => Promise<boolean>;
  routineStatusFor: (setupId: string, logDate: LogDate) => RoutineDayStatus | undefined;
  routineStatusesForSetup: (setupId: string) => RoutineDayStatus[];

  /**
   * ── Administrations ──────────────────────────────────────────────────
   *
   * The snapshot is taken here, from the setup as it stands now. Every read
   * below returns stored entries untouched — no history is ever recomputed
   * from a setup that may have changed since.
   */
  addLog: (setupId: string, draft: PeptideLogDraft) => Promise<PeptideLogEntry | null>;
  updateLog: (entryId: string, draft: PeptideLogDraft) => Promise<boolean>;
  deleteLog: (entryId: string) => Promise<boolean>;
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
  readHistory: (
    startDate: LogDate,
    endDate: LogDate,
  ) => Promise<{ logs: PeptideLogEntry[]; statuses: RoutineDayStatus[] }>;
  /** The oldest day any peptide history exists for, or `null`. */
  earliestHistoryDate: () => Promise<LogDate | null>;
};

const PeptideContext = createContext<PeptideContextValue | null>(null);

type Props = PropsWithChildren<{
  /** Injectable so a Supabase implementation — or a test double — drops in unchanged. */
  repository?: PeptideRepository;
}>;

export function PeptideProvider({ children, repository = asyncStoragePeptideRepository }: Props) {
  const [state, dispatch] = useReducer(reducer, {
    status: 'loading',
    setups: [],
    customDefinitions: [],
    logs: [],
    routineStatuses: [],
    today: todayLogDate(),
    error: null,
    loadFailed: false,
  });

  const lists = useMemo(() => {
    const byDay = <T,>(read: (logDate: LogDate) => Promise<T[]>, write: (logDate: LogDate, next: T[]) => Promise<void>) => {
      const days = new Map<LogDate, SafeList<T>>();
      return {
        days,
        day(logDate: LogDate): SafeList<T> {
          const existing = days.get(logDate);
          if (existing) return existing;
          const list = createSafeList(() => read(logDate), (next: T[]) => write(logDate, next));
          days.set(logDate, list);
          return list;
        },
      };
    };
    return {
      setups: createSafeList(() => repository.getSetups(), (next) => repository.saveSetups(next)),
      definitions: createSafeList(
        () => repository.getCustomDefinitions(),
        (next) => repository.saveCustomDefinitions(next),
      ),
      /*
       * The day is the unit of persistence, and each is read from storage
       * before its first change. The recent window may not cover it, and a day
       * rewritten from a partial window would lose the rest.
       */
      logs: byDay<PeptideLogEntry>((day) => repository.getLogs(day), (day, next) => repository.saveLogs(day, next)),
      statuses: byDay<RoutineDayStatus>(
        (day) => repository.getRoutineStatuses(day),
        (day, next) => repository.saveRoutineStatuses(day, next),
      ),
    };
  }, [repository]);

  /** The recent window as last shown, readable outside a render. */
  const logsRef = useRef<PeptideLogEntry[]>([]);
  const statusesRef = useRef<RoutineDayStatus[]>([]);
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    dispatch({ type: 'loadStarted' });
    let historyMissing = false;
    const onUnreadable = () => {
      historyMissing = true;
    };
    const [setups, definitions, logs, statuses] = await Promise.allSettled([
      lists.setups.load(),
      lists.definitions.load(),
      repository.getRecentLogs(RECENT_DAYS, onUnreadable),
      repository.getRecentRoutineStatuses(RECENT_DAYS, onUnreadable),
    ]);
    if (!mounted.current) return;

    // A day changed while this was reading is newer than what was read.
    const withChangedDays = <T extends { logDate: LogDate }>(read: T[], days: Map<LogDate, SafeList<T>>): T[] => {
      const changed = [...days].filter(([, list]) => list.peek() !== null);
      const dates = new Set(changed.map(([date]) => date));
      return [...read.filter((item) => !dates.has(item.logDate)), ...changed.flatMap(([, list]) => list.peek() ?? [])];
    };
    if (logs.status === 'fulfilled') {
      logsRef.current = sortLogsNewestFirst(withChangedDays(logs.value, lists.logs.days));
    }
    if (statuses.status === 'fulfilled') statusesRef.current = withChangedDays(statuses.value, lists.statuses.days);
    const loadFailed = setups.status === 'rejected' || definitions.status === 'rejected';
    dispatch({
      type: 'loadFinished',
      setups: lists.setups.peek() ?? [],
      customDefinitions: lists.definitions.peek() ?? [],
      logs: logsRef.current,
      routineStatuses: statusesRef.current,
      loadFailed,
      error: loadFailed
        ? "We couldn't load your peptides."
        : historyMissing || logs.status === 'rejected' || statuses.status === 'rejected'
          ? "Some of your peptide history couldn't be loaded."
          : null,
    });
  }, [repository, lists]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const fail = useCallback((message: string) => dispatch({ type: 'setError', message }), []);

  const changeSetups = useCallback(
    async (change: (current: PeptideSetup[]) => PeptideSetup[] | null): Promise<boolean> => {
      try {
        const next = await lists.setups.update(change);
        if (next === null) return false;
        dispatch({ type: 'setSetups', setups: next });
        return true;
      } catch {
        fail("We couldn't save that. Nothing was changed.");
        return false;
      }
    },
    [lists, fail],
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
        const next = await lists.definitions.update((current) => [...current, definition]);
        dispatch({ type: 'setCustomDefinitions', customDefinitions: next ?? [] });
        return definition;
      } catch {
        fail("We couldn't save that peptide.");
        return null;
      }
    },
    [lists, fail],
  );

  const addSetup = useCallback(
    async (definitionId: string, draft: PeptideSetupDraft = {}) => {
      const setup = createPeptideSetup(definitionId, draft);
      return (await changeSetups((current) => [...current, setup])) ? setup : null;
    },
    [changeSetups],
  );

  const updateSetup = useCallback(
    (id: string, changes: PeptideSetupChanges) =>
      changeSetups((current) =>
        current.some((setup) => setup.id === id)
          ? current.map((setup) => (setup.id === id ? applySetupChanges(setup, changes) : setup))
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

  const changeLogs = useCallback(
    async (
      logDate: LogDate,
      change: (current: PeptideLogEntry[]) => PeptideLogEntry[] | null,
    ): Promise<boolean> => {
      try {
        const next = await lists.logs.day(logDate).update(change);
        if (next === null) return false;
        logsRef.current = sortLogsNewestFirst([
          ...logsRef.current.filter((entry) => entry.logDate !== logDate),
          ...next,
        ]);
        dispatch({ type: 'setLogs', logs: logsRef.current });
        return true;
      } catch {
        fail("We couldn't save that peptide log. Nothing was changed.");
        return false;
      }
    },
    [lists, fail],
  );

  const putLog = useCallback(
    (entry: PeptideLogEntry) =>
      changeLogs(entry.logDate, (current) => [...current.filter((other) => other.id !== entry.id), entry]),
    [changeLogs],
  );
  const dropLog = useCallback(
    (entry: PeptideLogEntry) =>
      changeLogs(entry.logDate, (current) =>
        current.some((other) => other.id === entry.id) ? current.filter((other) => other.id !== entry.id) : null,
      ),
    [changeLogs],
  );

  const addLog = useCallback(
    async (setupId: string, draft: PeptideLogDraft): Promise<PeptideLogEntry | null> => {
      const setup = findSetup(setupId);
      if (!setup) return null;

      // The snapshot is taken here, once, from the setup as it stands now.
      const entry = createLogEntry(setup, draft);
      return (await putLog(entry)) ? entry : null;
    },
    [findSetup, putLog],
  );

  const updateLog = useCallback(
    async (entryId: string, draft: PeptideLogDraft) => {
      const existing = logsRef.current.find((entry) => entry.id === entryId);
      if (!existing) return false;

      const updated = applyLogChanges(existing, draft);
      if (!(await putLog(updated))) return false;
      if (updated.logDate === existing.logDate) return true;

      // Moved to another day. The new day is written first, so an interruption
      // between the two leaves the entry on both days rather than on neither.
      if (await dropLog(existing)) return true;
      await dropLog(updated);
      return false;
    },
    [putLog, dropLog],
  );

  const deleteLog = useCallback(
    async (entryId: string) => {
      const existing = logsRef.current.find((entry) => entry.id === entryId);
      return existing ? dropLog(existing) : false;
    },
    [dropLog],
  );

  /** Puts a deleted entry back exactly as it was — no new id, no new dates. */
  const restoreLog = putLog;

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
      return added || routine !== shell ? routine : null;
    },
    [changeSetups],
  );

  /** Saving Setup is what makes a routine active — there is no separate switch. */
  const completeSetup = useCallback(
    (id: string, changes: PeptideSetupChanges) =>
      updateSetup(id, { ...changes, routineState: 'active' }),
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

  const changeStatuses = useCallback(
    async (
      logDate: LogDate,
      change: (current: RoutineDayStatus[]) => RoutineDayStatus[] | null,
    ): Promise<boolean> => {
      try {
        const next = await lists.statuses.day(logDate).update(change);
        if (next === null) return false;
        statusesRef.current = [...statusesRef.current.filter((status) => status.logDate !== logDate), ...next];
        dispatch({ type: 'setRoutineStatuses', routineStatuses: statusesRef.current });
        return true;
      } catch {
        fail("We couldn't save that. Nothing was changed.");
        return false;
      }
    },
    [lists, fail],
  );

  /** One answer per routine per day: a new one replaces the old. */
  const putStatus = useCallback(
    (status: RoutineDayStatus) =>
      changeStatuses(status.logDate, (current) => [
        ...current.filter((other) => other.setupId !== status.setupId),
        status,
      ]),
    [changeStatuses],
  );

  /**
   * Recording that a scheduled administration happened.
   *
   * **The log is written first, and the status only if that succeeded.** A
   * status saying *taken* with no administration behind it is the one
   * genuinely corrupt state this feature can reach: it would show a
   * confirmed dose in the calendar that appears nowhere in history. If the
   * status then cannot be stored the log is taken back out, because a log
   * without its status reads as unanswered and invites recording it twice.
   *
   * `linkedLogId` is what makes the pairing reversible later.
   */
  const markTaken = useCallback(
    async (setupId: string, draft: PeptideLogDraft): Promise<PeptideLogEntry | null> => {
      const setup = findSetup(setupId);
      if (!setup) return null;

      const entry = createLogEntry(setup, draft);
      if (!(await putLog(entry))) return null;
      if (await putStatus(createRoutineStatus(setupId, entry.logDate, 'taken', { linkedLogId: entry.id }))) {
        return entry;
      }
      await dropLog(entry);
      fail("We couldn't save that. Nothing was changed.");
      return null;
    },
    [findSetup, putLog, dropLog, putStatus, fail],
  );

  /**
   * Recording that a scheduled day was deliberately skipped.
   *
   * **Never writes an administration.** Skipping is the user saying a dose
   * did not happen; manufacturing a log for it would be the exact inversion
   * of the truth. No reason is asked for either — VITA has no business
   * interrogating someone about their own body.
   */
  const markSkipped = useCallback(
    (setupId: string, logDate: LogDate) => putStatus(createRoutineStatus(setupId, logDate, 'skipped')),
    [putStatus],
  );

  /**
   * Undoing a day's answer, returning what was removed so it can be put back.
   *
   * **Only a log this flow created is removed with it.** The link is followed
   * by id, so a manual entry — which no status points at — is never swept up
   * by changing a routine status. Someone who logged three administrations by
   * hand and then untaps *Taken* keeps all three.
   */
  const clearRoutineDay = useCallback(
    async (
      setupId: string,
      logDate: LogDate,
    ): Promise<{ status: RoutineDayStatus; log?: PeptideLogEntry } | null> => {
      let cleared: RoutineDayStatus | undefined;
      const removed = await changeStatuses(logDate, (current) => {
        cleared = current.find((candidate) => candidate.setupId === setupId);
        return cleared ? current.filter((candidate) => candidate.setupId !== setupId) : null;
      });
      if (!removed || !cleared) return null;

      const linkedLogId = (cleared as RoutineDayStatus).linkedLogId;
      const linked = linkedLogId ? logsRef.current.find((entry) => entry.id === linkedLogId) : undefined;
      if (!linked) return { status: cleared };
      if (await dropLog(linked)) return { status: cleared, log: linked };
      await putStatus(cleared);
      fail("We couldn't save that. Nothing was changed.");
      return null;
    },
    [changeStatuses, putStatus, dropLog, fail],
  );

  /** Puts a cleared day back exactly as it was, log included, for Undo. */
  const restoreRoutineDay = useCallback(
    async (status: RoutineDayStatus, log?: PeptideLogEntry) => {
      if (log && !(await putLog(log))) return false;
      if (await putStatus(status)) return true;
      if (log) await dropLog(log);
      return false;
    },
    [putLog, dropLog, putStatus],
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
      const [logs, statuses] = await Promise.all([
        repository.getLogsInRange(startDate, endDate),
        repository.getRoutineStatusesInRange(startDate, endDate),
      ]);
      return { logs, statuses };
    },
    [repository],
  );

  const earliestHistoryDate = useCallback(
    () => repository.getEarliestHistoryDate(),
    [repository],
  );

  const value = useMemo<PeptideContextValue>(
    () => ({
      ...state,
      reload,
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
      markTaken,
      markSkipped,
      clearRoutineDay,
      restoreRoutineDay,
      routineStatusFor,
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
      findDefinition,
      createCustomDefinition,
      addSetup,
      updateSetup,
      setSetupActive,
      addToRoutine,
      completeSetup,
      setRoutineState,
      removeRoutine,
      markTaken,
      markSkipped,
      clearRoutineDay,
      restoreRoutineDay,
      routineStatusFor,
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
