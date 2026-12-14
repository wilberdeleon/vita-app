/**
 * Administrations and routine-day answers: every change to either.
 *
 * They are separate records that refer to each other — *Taken* is an answer
 * that names the administration it created — and an administration can move
 * between days. Two records cannot be written at once, so every change here
 * runs alone (`PEPTIDE_HISTORY`), starts from what is stored, and either
 * finishes, puts back what it did, or says that it could do neither.
 *
 * An answer never has authority over an administration just because it names
 * one. It must be the same routine and the same day; otherwise the
 * administration is left alone.
 *
 * **A dose that answers a planned day keeps its date.** Moving it would leave
 * that day answered by something recorded on another, and moving the answer
 * too would decide for the person that the plan was met on a different day.
 * Clearing the day first says what they mean. Its amount, time, site and
 * notes can still be corrected.
 *
 * What a half-finished change left behind is remembered until the app closes,
 * so trying again completes it rather than recording it twice. Finding one
 * after a restart is Phase 2.
 */

import { toLogDate, type LogDate } from '../../daily';
import type { DayProblemListener } from '../../daily/dayStore';
import { isRecord } from '../../daily/guards';
import { RefusedError, createSafeList, exclusive, undoAndThrow, type SafeList } from '../../daily/safeList';
import { RecordConflictError, type HeldListener } from '../../daily/storage';
import { PEPTIDE_HISTORY } from '../data/keys';
import type { PeptideRepository } from '../data/PeptideRepository';
import { applyLogChanges, createLogEntry, sortLogsNewestFirst } from '../model/logs';
import {
  createRoutineStatus,
  statusFor,
  unknownFromHeld,
  type RoutineDayStatus,
  type UnknownAnswers,
} from '../model/routine';
import type { PeptideLogDraft, PeptideLogEntry, PeptideSetup } from '../model/types';

export type ClearedDay = { status: RoutineDayStatus; log?: PeptideLogEntry };

export type HistoryView = {
  /** Newest first. */
  logs: PeptideLogEntry[];
  routineStatuses: RoutineDayStatus[];
  /** Some administrations could not be read, so one that is not here may still exist. */
  logsIncomplete: boolean;
  unknownAnswers: UnknownAnswers;
};

const idOf = (value: unknown, field: string) => (isRecord(value) ? value[field] : undefined);
const holds = (list: SafeList<unknown>, field: string, value: string) => list.held().some((raw) => idOf(raw, field) === value);

function sameDose(a: PeptideLogEntry, b: PeptideLogEntry): boolean {
  const facts = ({ loggedAt, amount, site, notes }: PeptideLogEntry) =>
    JSON.stringify([loggedAt, amount.authoredAmount, amount.authoredUnit, site?.key, site?.customLabel, notes]);
  return facts(a) === facts(b);
}

export function createPeptideHistory(repository: PeptideRepository) {
  function byDay<T>(
    read: (day: LogDate, onHeld: HeldListener) => Promise<T[]>,
    write: (day: LogDate, next: T[]) => Promise<void>,
  ) {
    const days = new Map<LogDate, SafeList<T>>();
    return (day: LogDate): SafeList<T> => {
      const existing = days.get(day);
      if (existing) return existing;
      const list = createSafeList<T>(PEPTIDE_HISTORY, (onHeld) => read(day, onHeld), (next) => write(day, next));
      days.set(day, list);
      return list;
    };
  }
  const logsOn = byDay<PeptideLogEntry>(
    (day, onHeld) => repository.getLogs(day, onHeld),
    (day, next) => repository.saveLogs(day, next),
  );
  const answersOn = byDay<RoutineDayStatus>(
    (day, onHeld) => repository.getRoutineStatuses(day, onHeld),
    (day, next) => repository.saveRoutineStatuses(day, next),
  );

  /* ── what is shown ── */

  let logs: PeptideLogEntry[] = [];
  let answers: RoutineDayStatus[] = [];
  let logsFailed = false;
  let answersFailed = false;
  const incompleteLogDays = new Set<LogDate>();
  const unknownDays = new Map<LogDate, 'all' | ReadonlySet<string>>();

  /** Reads one day of each kind and shows what it says. */
  async function read(day: LogDate) {
    const recorded = await logsOn(day).loadNow();
    showLogs(day);
    const answered = await answersOn(day).loadNow();
    showAnswers(day);
    return { recorded, answered };
  }
  function showLogs(day: LogDate) {
    const stored = logsOn(day).peek();
    if (stored === null) return;
    logs = [...logs.filter((entry) => entry.logDate !== day), ...stored];
    if (logsOn(day).held().length > 0) incompleteLogDays.add(day);
    else incompleteLogDays.delete(day);
  }
  function showAnswers(day: LogDate) {
    const stored = answersOn(day).peek();
    if (stored === null) return;
    answers = [...answers.filter((status) => status.logDate !== day), ...stored];
    const held = answersOn(day).held();
    if (held.length > 0) unknownDays.set(day, unknownFromHeld(held));
    else unknownDays.delete(day);
  }

  /* ── writing one record ── */

  async function writeLogs(day: LogDate, change: (current: PeptideLogEntry[]) => PeptideLogEntry[]) {
    try {
      await logsOn(day).updateNow(change);
    } finally {
      showLogs(day);
    }
  }
  async function writeAnswers(day: LogDate, change: (current: RoutineDayStatus[]) => RoutineDayStatus[]) {
    try {
      await answersOn(day).updateNow(change);
    } finally {
      showAnswers(day);
    }
  }
  const withLog = (entry: PeptideLogEntry) => (current: PeptideLogEntry[]) =>
    [...current.filter((other) => other.id !== entry.id), entry];
  const withoutLog = (id: string) => (current: PeptideLogEntry[]) => current.filter((other) => other.id !== id);
  /** One answer per routine per day: a new one replaces the old. */
  const withAnswer = (status: RoutineDayStatus) => (current: RoutineDayStatus[]) =>
    [...current.filter((other) => other.setupId !== status.setupId), status];

  /* ── what a half-finished change left ── */

  /** Administrations that may be stored without the answer that belongs to them, by routine and day. */
  const stranded = new Map<string, { logId: string; status: RoutineDayStatus | null }>();
  const dayOfRoutine = (setupId: string, day: LogDate) => `${setupId} ${day}`;
  /** Administrations that may be stored on more than one day, and those days. */
  const halfMoved = new Map<string, LogDate[]>();

  /* ── checks ── */

  function requireKnownAnswer(setupId: string, day: LogDate) {
    if (holds(answersOn(day), 'setupId', setupId)) {
      throw new RefusedError("This day's saved answer can't be read, so it can't be changed yet. Nothing was changed.");
    }
  }
  /** The administration an answer created, if it is really that routine's and really on that day. */
  function administrationFor(status: RoutineDayStatus, recorded: readonly PeptideLogEntry[]) {
    if (status.state !== 'taken' || !status.linkedLogId) return undefined;
    if (holds(logsOn(status.logDate), 'id', status.linkedLogId)) throw new RecordConflictError(status.logDate);
    return recorded.find(
      (entry) => entry.id === status.linkedLogId && entry.setupId === status.setupId && entry.logDate === status.logDate,
    );
  }
  const GONE = 'That log is no longer there. Nothing was changed.';

  const shownDays = (id: string) => [...new Set(logs.filter((entry) => entry.id === id).map((entry) => entry.logDate))];

  /* ── operations ── */

  const run = <R>(task: () => Promise<R>) => exclusive(PEPTIDE_HISTORY, task);

  return {
    view: (): HistoryView => {
      logs = sortLogsNewestFirst(logs);
      return {
        logs,
        routineStatuses: answers,
        logsIncomplete: logsFailed || incompleteLogDays.size > 0,
        unknownAnswers: { everything: answersFailed, days: new Map(unknownDays) },
      };
    },

    /** Reads the recent window. A day that cannot be read is reported in the view, not thrown. */
    load: (maxDays: number) =>
      run(async () => {
        const badLogDays = new Set<LogDate>();
        const badAnswerDays = new Map<LogDate, 'all' | ReadonlySet<string>>();
        const onLogProblem: DayProblemListener = (day) => badLogDays.add(day);
        const onAnswerProblem: DayProblemListener = (day, held) => badAnswerDays.set(day, unknownFromHeld(held));
        const [recent, answered] = await Promise.allSettled([
          repository.getRecentLogs(maxDays, onLogProblem),
          repository.getRecentRoutineStatuses(maxDays, onAnswerProblem),
        ]);
        logsFailed = recent.status === 'rejected';
        answersFailed = answered.status === 'rejected';
        if (recent.status === 'fulfilled') {
          logs = recent.value;
          incompleteLogDays.clear();
          badLogDays.forEach((day) => incompleteLogDays.add(day));
        }
        if (answered.status === 'fulfilled') {
          answers = answered.value;
          unknownDays.clear();
          badAnswerDays.forEach((unknown, day) => unknownDays.set(day, unknown));
        }
      }),

    /** An administration recorded by hand. Always its own record, however alike another is. */
    add: (setup: PeptideSetup, draft: PeptideLogDraft) =>
      run(async () => {
        // The snapshot is taken here, once, from the setup as it stands now.
        const entry = createLogEntry(setup, draft);
        await writeLogs(entry.logDate, (current) => [...current, entry]);
        return entry;
      }),

    update: (id: string, draft: PeptideLogDraft) =>
      run(async () => {
        const target = toLogDate(new Date(draft.loggedAt));
        const left = halfMoved.get(id);
        const places = new Set([...shownDays(id), target, ...(left ?? [])]);
        const found: PeptideLogEntry[] = [];
        for (const day of places) {
          const entry = (await logsOn(day).loadNow()).find((candidate) => candidate.id === id);
          showLogs(day);
          if (entry) found.push(entry);
          if (holds(logsOn(day), 'id', id)) throw new RecordConflictError(day);
        }
        if (found.length === 0) throw new RefusedError(GONE);
        if (found.length > 1 && !left) throw new RecordConflictError(target);

        const updated = applyLogChanges(found[0], draft);
        const leaving = found.map((entry) => entry.logDate).filter((day) => day !== target);
        for (const day of leaving) {
          const answered = await answersOn(day).loadNow();
          if (answered.some((status) => status.linkedLogId === id) || holds(answersOn(day), 'linkedLogId', id)) {
            throw new RefusedError(
              "This dose answers a planned day, so its date can't change. To move it, clear that day and log it on the right one.",
            );
          }
        }

        // The new day first, so an interruption leaves it on both days rather than on neither.
        const before = logsOn(target).peek() ?? [];
        await writeLogs(target, withLog(updated));
        for (const day of leaving) {
          try {
            await writeLogs(day, withoutLog(id));
          } catch (error) {
            halfMoved.set(id, [...places]);
            // Put the new day back only if the old one is certain to have kept it.
            if (!logsOn(day).peek()?.some((entry) => entry.id === id)) throw error;
            await undoAndThrow(error, () => writeLogs(target, () => before));
          }
        }
        halfMoved.delete(id);
      }),

    remove: (id: string) =>
      run(async () => {
        const days = shownDays(id);
        if (days.length === 0) throw new RefusedError(GONE);
        if (days.length > 1) throw new RecordConflictError(days[0]);
        const [day] = days;
        await writeLogs(day, (current) => {
          if (!current.some((entry) => entry.id === id)) throw new RefusedError(GONE);
          return withoutLog(id)(current);
        });
      }),

    /** Puts a deleted entry back exactly as it was — no new id, no new dates. */
    restore: (entry: PeptideLogEntry) =>
      run(() =>
        writeLogs(entry.logDate, (current) => {
          if (current.some((other) => other.id === entry.id)) throw new RefusedError('That log is already there.');
          return [...current, entry];
        }),
      ),

    /**
     * Recording that a scheduled administration happened.
     *
     * **The log is written first, and the answer only if that succeeded.** An
     * answer saying *taken* with no administration behind it would show a
     * confirmed dose in the calendar that appears nowhere in history. If the
     * answer then cannot be stored the log is taken back out, because a log
     * without its answer reads as unanswered and invites recording it twice.
     *
     * A day has one answer, so confirming it again with the same dose returns
     * what is already recorded, and with a different one is refused.
     */
    markTaken: (setup: PeptideSetup, draft: PeptideLogDraft) =>
      run(async () => {
        const created = createLogEntry(setup, draft);
        const day = created.logDate;
        const key = dayOfRoutine(setup.id, day);
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setup.id, day);
        const answer = statusFor(answered, setup.id, day);
        const already = answer && administrationFor(answer, recorded);
        if (already) {
          if (sameDose(already, created)) return already;
          throw new RefusedError('This day is already recorded as taken. Nothing was changed.');
        }

        const left = stranded.get(key);
        const entry = left && recorded.some((other) => other.id === left.logId) ? { ...created, id: left.logId } : created;
        stranded.set(key, { logId: entry.id, status: null });
        await writeLogs(day, withLog(entry));
        const status = createRoutineStatus(setup.id, day, 'taken', { linkedLogId: entry.id });
        try {
          await writeAnswers(day, withAnswer(status));
        } catch (error) {
          const stored = answersOn(day).peek();
          // It may have been saved after all; taking the dose out would leave it answering for nothing.
          if (!stored || stored.some((other) => other.id === status.id)) throw error;
          await undoAndThrow(error, () => writeLogs(day, () => recorded));
        }
        stranded.delete(key);
        return entry;
      }),

    /**
     * Recording that a scheduled day was deliberately skipped.
     *
     * **Never writes an administration**, and never sits on top of one: a day
     * recorded as taken has to be cleared first. No reason is asked for —
     * VITA has no business interrogating someone about their own body.
     */
    markSkipped: (setupId: string, day: LogDate) =>
      run(async () => {
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const answer = statusFor(answered, setupId, day);
        if (answer?.state === 'skipped') return;
        if (answer && administrationFor(answer, recorded)) {
          throw new RefusedError('This day is already recorded as taken. Nothing was changed.');
        }
        await writeAnswers(day, withAnswer(createRoutineStatus(setupId, day, 'skipped')));
        stranded.delete(dayOfRoutine(setupId, day));
      }),

    /**
     * Undoing a day's answer, returning what was removed so it can be put back.
     *
     * **Only an administration this answer created is removed with it.** One
     * logged by hand, or one the answer names by mistake, is never touched.
     */
    clearDay: (setupId: string, day: LogDate): Promise<ClearedDay> =>
      run(async () => {
        const key = dayOfRoutine(setupId, day);
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const stored = statusFor(answered, setupId, day);
        const status = stored ?? stranded.get(key)?.status;
        if (!status) throw new RefusedError('That day has no answer to clear. Nothing was changed.');
        const log = administrationFor(status, recorded);

        if (stored) await writeAnswers(day, (current) => current.filter((other) => other.setupId !== setupId));
        if (log) {
          try {
            await writeLogs(day, withoutLog(log.id));
          } catch (error) {
            stranded.set(key, { logId: log.id, status });
            if (!logsOn(day).peek()?.some((entry) => entry.id === log.id)) throw error;
            await undoAndThrow(error, () => writeAnswers(day, withAnswer(status)));
          }
        }
        stranded.delete(key);
        return log ? { status, log } : { status };
      }),

    /** Puts a cleared day back exactly as it was, administration included, unless it has been answered since. */
    restoreDay: (status: RoutineDayStatus, log?: PeptideLogEntry) =>
      run(async () => {
        const { setupId, logDate: day } = status;
        if (log && (log.id !== status.linkedLogId || log.setupId !== setupId || log.logDate !== day)) {
          throw new RefusedError("That dose doesn't belong to that day. Nothing was changed.");
        }
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const answer = statusFor(answered, setupId, day);
        if (answer?.id === status.id) return;
        if (answer) throw new RefusedError('That day has been answered again since. Nothing was changed.');

        const key = dayOfRoutine(setupId, day);
        if (log) {
          stranded.set(key, { logId: log.id, status });
          await writeLogs(day, withLog(log));
        }
        try {
          await writeAnswers(day, withAnswer(status));
        } catch (error) {
          const stored = answersOn(day).peek();
          if (!stored || stored.some((other) => other.id === status.id) || !log) throw error;
          await undoAndThrow(error, () => writeLogs(day, () => recorded));
        }
        stranded.delete(key);
      }),
  };
}
