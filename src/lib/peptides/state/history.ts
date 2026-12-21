/**
 * Administrations and routine-day answers: every change to either.
 *
 * They are separate records that refer to each other — *Taken* is an answer
 * that names the administration it created — and an administration can move
 * between days. Two records cannot be written at once, so every change here
 * runs alone (`PEPTIDE_HISTORY`), starts from what is stored, and either
 * finishes, puts back what it did, or says that it could do neither.
 *
 * ## What an action is based on
 *
 * Someone acts on what their screen shows. So every change here also carries
 * **what was seen**: the day's answer and its administration, or the dose as it
 * was opened. Inside the queue that is compared, contents included, with what
 * is stored. If it differs, the stored records are newer: they stay, the view
 * is refreshed, and the change is refused. An id alone proves nothing, because
 * the record behind it may have been edited. Asking again for what is already
 * stored succeeds and writes nothing.
 *
 * Screens that stay open pass what they opened with. Otherwise it is what this
 * provider was showing when the change was asked for, not when its turn came.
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
 * ## When a change stops halfway
 *
 * If the second step fails and the first cannot be undone, a dose may be left
 * on a day that has no answer. What survived is a record like any other, so
 * **nothing may rewrite it**: not a new *Taken*, not *Skipped*, not an Undo.
 * The same dose confirmed again is answered for as it stands; anything else is
 * refused until the person deletes that dose or confirms it.
 *
 * Each such dose is remembered by itself, whatever answer the day has or gets,
 * and only a change that settles that very dose lets go of it. It is remembered
 * for as long as the app runs, whichever provider asked, and always checked
 * against what is stored. It is gone when the app closes;
 * finding half-finished changes after that is Phase 2.
 */

import { toLogDate, type LogDate } from '../../daily';
import type { DayProblemListener } from '../../daily/dayStore';
import { isRecord } from '../../daily/guards';
import { RefusedError, createSafeList, exclusive, rememberForSession, undoAndThrow, type SafeList } from '../../daily/safeList';
import { RecordConflictError, sameRecord, type HeldListener } from '../../daily/storage';
import { PEPTIDE_HISTORY } from '../data/keys';
import type { PeptideRepository } from '../data/PeptideRepository';
import { applyLogChanges, createLogEntry, sortLogsNewestFirst } from '../model/logs';
import {
  createRoutineStatus,
  isAnswerUnknown,
  statusFor,
  unknownFromHeld,
  type RoutineDayStatus,
  type UnknownAnswers,
} from '../model/routine';
import type { PeptideLogDraft, PeptideLogEntry, PeptideSetup } from '../model/types';

export type ClearedDay = { status: RoutineDayStatus; log?: PeptideLogEntry };

/** One routine's day as a screen showed it: its answer, and the dose that answer created. */
export type SeenDay = { status?: RoutineDayStatus; log?: PeptideLogEntry };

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

/**
 * A change to one routine's day that has begun and is not known to have
 * finished. `taking` made the dose; `clearing` and `restoring` found it there.
 */
type UnfinishedDay = { kind: 'taking' | 'clearing' | 'restoring'; log: PeptideLogEntry; status: RoutineDayStatus | null };

/*
 * Shared by the whole app, like the queue: the providers can be mounted again
 * while what they left behind is still on disk.
 */
const unfinishedDays = new Map<string, Map<string, UnfinishedDay>>();
/** Doses that may be on two days, with each copy as it was written. */
const halfMoved = new Map<string, readonly PeptideLogEntry[]>();
/**
 * Every day a move has tried to put a dose on, so an old Undo cannot add a
 * second copy elsewhere. Noted before the move writes and never withdrawn: a
 * move that reports failure may have worked. It only says where to look;
 * storage says whether the dose is there.
 */
const triedDays = new Map<string, Set<LogDate>>();

rememberForSession(() => {
  unfinishedDays.clear();
  halfMoved.clear();
  triedDays.clear();
});

const dayOfRoutine = (setupId: string, day: LogDate) => `${setupId} ${day}`;
/** Remembers a dose whose change has begun. */
function begin(unfinished: UnfinishedDay) {
  const key = dayOfRoutine(unfinished.log.setupId, unfinished.log.logDate);
  const others = unfinishedDays.get(key) ?? new Map<string, UnfinishedDay>();
  unfinishedDays.set(key, others.set(unfinished.log.id, unfinished));
}
/** Lets go of one dose, because the change it was part of is complete. Any other stays remembered. */
function settle(log: PeptideLogEntry) {
  unfinishedDays.get(dayOfRoutine(log.setupId, log.logDate))?.delete(log.id);
}

/** The same dose rather than another that has its id. What it says may have been edited. */
const isSameEntry = (a: PeptideLogEntry, b: PeptideLogEntry) =>
  a.id === b.id && a.setupId === b.setupId && a.createdAt === b.createdAt;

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

  /* ── checks ── */

  /** The same rule the screens use, so a day shown as unknown is also one that cannot be changed. */
  function requireKnownAnswer(setupId: string, day: LogDate) {
    if (isAnswerUnknown({ everything: false, days: unknownDays }, setupId, day)) {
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
  /** Doses that unfinished changes left on this day and that its answer does not account for, as stored now. */
  function leftBehind(setupId: string, day: LogDate, recorded: readonly PeptideLogEntry[], answer?: RoutineDayStatus) {
    return [...(unfinishedDays.get(dayOfRoutine(setupId, day))?.values() ?? [])].flatMap((unfinished) => {
      const log = recorded.find((entry) => isSameEntry(entry, unfinished.log));
      if (!log || (answer?.state === 'taken' && answer.linkedLogId === log.id)) return [];
      return [{ ...unfinished, log, untouched: sameRecord(log, unfinished.log) }];
    });
  }
  /** Throws unless the day still has the answer, and the dose behind it, that was seen. */
  function requireAsSeen(seen: SeenDay, answer: RoutineDayStatus | undefined, recorded: readonly PeptideLogEntry[]) {
    if (!sameRecord(seen.status, answer) || !sameRecord(seen.log, answer && administrationFor(answer, recorded))) {
      throw new RefusedError(DAY_CHANGED);
    }
  }
  const DAY_CHANGED = 'This day has changed since you opened it. Nothing was changed. Check it before trying again.';
  const LOG_CHANGED =
    'This log has changed since you opened it. Nothing was changed. Go back and open it again to see the latest.';
  const UNRESOLVED =
    "A dose from an unfinished change is still saved on this day, so nothing was changed. Confirm Taken with that dose's details, or delete it first.";
  const GONE = 'That log is no longer there. Nothing was changed.';

  const shownLog = (id: string) => logs.find((entry) => entry.id === id);
  function shownDay(setupId: string, day: LogDate): SeenDay {
    const status = statusFor(answers, setupId, day);
    const log =
      status?.state === 'taken'
        ? logs.find((entry) => entry.id === status.linkedLogId && entry.setupId === setupId && entry.logDate === day)
        : undefined;
    return { status, log };
  }
  /** An Undo may come after the dose was already put back, and then moved. */
  async function requireNotElsewhere(log: PeptideLogEntry) {
    const days = new Set([...shownDays(log.id), ...(triedDays.get(log.id) ?? [])]);
    days.delete(log.logDate);
    for (const day of days) {
      const stored = await logsOn(day).loadNow();
      showLogs(day);
      if (stored.some((entry) => entry.id === log.id)) throw new RefusedError(LOG_CHANGED);
    }
  }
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

    /** What is shown for one day now, for a screen that will act on it later. */
    shownDay,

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

    /** Changes the dose that was `seen`, which may move it to another day. */
    update: (id: string, draft: PeptideLogDraft, seen: PeptideLogEntry | undefined = shownLog(id)) =>
      run(async () => {
        const target = toLogDate(new Date(draft.loggedAt));
        const left = halfMoved.get(id) ?? [];
        const places = new Set([...shownDays(id), ...(seen ? [seen.logDate] : []), target, ...left.map((entry) => entry.logDate)]);
        const found: PeptideLogEntry[] = [];
        for (const day of places) {
          const entry = (await logsOn(day).loadNow()).find((candidate) => candidate.id === id);
          showLogs(day);
          if (entry) found.push(entry);
          if (holds(logsOn(day), 'id', id)) throw new RecordConflictError(day);
        }
        if (found.length === 0 || !seen) throw new RefusedError(GONE);
        // A second copy is this dose's own only if an unfinished move wrote it.
        const ours = found.length === 1 || found.every((entry) => left.some((copy) => sameRecord(copy, entry)));
        if (!ours || found.some((entry) => !isSameEntry(entry, seen))) throw new RecordConflictError(target);
        if (!found.some((entry) => sameRecord(entry, seen))) {
          // Already saved exactly as asked, by this change or the same one elsewhere.
          if (found.length > 1 || !sameDose(found[0], applyLogChanges(found[0], draft))) throw new RefusedError(LOG_CHANGED);
          halfMoved.delete(id);
          return;
        }

        const updated = applyLogChanges(found[0], draft);
        const leaving = found.map((entry) => entry.logDate).filter((day) => day !== target);
        for (const day of leaving) {
          const answered = await answersOn(day).loadNow();
          showAnswers(day);
          requireKnownAnswer(found[0].setupId, day);
          if (answered.some((status) => status.linkedLogId === id) || holds(answersOn(day), 'linkedLogId', id)) {
            throw new RefusedError(
              "This dose answers a planned day, so its date can't change. To move it, clear that day and log it on the right one.",
            );
          }
        }

        // The new day first, so an interruption leaves it on both days rather than on neither.
        const before = logsOn(target).peek() ?? [];
        if (leaving.length > 0) {
          halfMoved.set(id, [...left, ...found, updated]);
          triedDays.set(id, new Set([...(triedDays.get(id) ?? []), target]));
        }
        await writeLogs(target, withLog(updated));
        for (const day of leaving) {
          try {
            await writeLogs(day, withoutLog(id));
          } catch (error) {
            // Put the new day back only if the old one is certain to have kept it.
            if (!logsOn(day).peek()?.some((entry) => entry.id === id)) throw error;
            await undoAndThrow(error, () => writeLogs(target, () => before));
          }
        }
        halfMoved.delete(id);
      }),

    /** Deletes the dose that was `seen`, and only if it is still what was seen. */
    remove: (id: string, seen: PeptideLogEntry | undefined = shownLog(id)) =>
      run(async () => {
        if (!seen) throw new RefusedError(GONE);
        // All the days it may be on, including ones only another provider knows of.
        const places = new Set([seen.logDate, ...shownDays(id), ...(halfMoved.get(id) ?? []).map((copy) => copy.logDate)]);
        const found: PeptideLogEntry[] = [];
        for (const day of places) {
          found.push(...(await logsOn(day).loadNow()).filter((entry) => entry.id === id));
          showLogs(day);
        }
        if (found.length === 0) throw new RefusedError(GONE);
        // Which of two was meant is not clear, so neither goes.
        if (found.length > 1 || !isSameEntry(found[0], seen)) throw new RecordConflictError(seen.logDate);
        if (!sameRecord(found[0], seen)) throw new RefusedError(LOG_CHANGED);
        await writeLogs(seen.logDate, withoutLog(id));
      }),

    /** Puts a deleted entry back exactly as it was — no new id, no new dates. */
    restore: (entry: PeptideLogEntry) =>
      run(async () => {
        await requireNotElsewhere(entry);
        await writeLogs(entry.logDate, (current) => {
          const occupant = current.find((other) => other.id === entry.id);
          if (occupant && !sameRecord(occupant, entry)) throw new RecordConflictError(entry.logDate);
          return occupant ? current : [...current, entry];
        });
      }),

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
     * what is already recorded, and with a different one is refused. A dose an
     * unfinished change left here is treated the same way. It may replace a
     * *Skipped* that was seen, never one recorded since.
     */
    markTaken: (
      setup: PeptideSetup,
      draft: PeptideLogDraft,
      seen: SeenDay = shownDay(setup.id, toLogDate(new Date(draft.loggedAt))),
    ) =>
      run(async () => {
        const created = createLogEntry(setup, draft);
        const day = created.logDate;
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setup.id, day);
        const answer = statusFor(answered, setup.id, day);
        const already = answer && administrationFor(answer, recorded);
        if (already && sameDose(already, created)) return already;
        requireAsSeen(seen, answer, recorded);
        if (already) throw new RefusedError('This day is already recorded as taken. Nothing was changed.');

        const left = leftBehind(setup.id, day, recorded, answer);
        if (left.length > 1 || (left[0] && !sameDose(left[0].log, created))) throw new RefusedError(UNRESOLVED);
        const entry = left[0]?.log ?? created;
        if (left.length === 0) {
          begin({ kind: 'taking', log: entry, status: null });
          await writeLogs(day, (current) => [...current, entry]);
        }
        const status = createRoutineStatus(setup.id, day, 'taken', { linkedLogId: entry.id });
        try {
          await writeAnswers(day, withAnswer(status));
        } catch (error) {
          const stored = answersOn(day).peek();
          // It may have been saved after all; taking the dose out would leave it answering for nothing.
          if (left.length > 0 || !stored || stored.some((other) => other.id === status.id)) throw error;
          await undoAndThrow(error, () => writeLogs(day, withoutLog(entry.id)));
        }
        settle(entry);
        return entry;
      }),

    /**
     * Recording that a scheduled day was deliberately skipped.
     *
     * **Never writes an administration**, and never sits on top of one: a day
     * recorded as taken has to be cleared first. No reason is asked for —
     * VITA has no business interrogating someone about their own body.
     */
    markSkipped: (setupId: string, day: LogDate, seen: SeenDay = shownDay(setupId, day)) =>
      run(async () => {
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const answer = statusFor(answered, setupId, day);
        if (answer?.state === 'skipped') return;
        requireAsSeen(seen, answer, recorded);
        if (answer && administrationFor(answer, recorded)) {
          throw new RefusedError('This day is already recorded as taken. Nothing was changed.');
        }
        if (leftBehind(setupId, day, recorded, answer).length > 0) throw new RefusedError(UNRESOLVED);
        await writeAnswers(day, withAnswer(createRoutineStatus(setupId, day, 'skipped')));
      }),

    /**
     * Undoing a day's answer, returning what was removed so it can be put back.
     *
     * **Only an administration this answer created is removed with it.** One
     * logged by hand, or one the answer names by mistake, is never touched.
     * Both must still be what was seen. Clearing an answer says nothing about a
     * dose an unfinished change left beside it, so that one stays remembered.
     */
    clearDay: (setupId: string, day: LogDate, seen: SeenDay = shownDay(setupId, day)): Promise<ClearedDay> => {
      const viewed = logs;
      return run(async () => {
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const stored = statusFor(answered, setupId, day);
        // Only a clear that began may be finished: on the answer and the dose it meant, by a screen that shows that dose.
        const beside = leftBehind(setupId, day, recorded, stored);
        const left = stored
          ? undefined
          : beside.find(
              (one) =>
                one.kind === 'clearing' &&
                one.untouched &&
                (!seen.status || sameRecord(one.status, seen.status)) &&
                viewed.some((entry) => sameRecord(entry, one.log)),
            );
        if (!left) requireAsSeen(seen, stored, recorded);
        if (!stored && !left && beside.length > 0) throw new RefusedError(UNRESOLVED);
        const status = stored ?? left?.status;
        if (!status) throw new RefusedError('That day has no answer to clear. Nothing was changed.');
        const log = left?.log ?? administrationFor(status, recorded);

        // Before the first write: if that one's outcome is unclear, the dose may already be without its answer.
        if (log) begin({ kind: 'clearing', log, status });
        if (stored) await writeAnswers(day, (current) => current.filter((other) => other.setupId !== setupId));
        if (log) {
          try {
            await writeLogs(day, withoutLog(log.id));
          } catch (error) {
            if (!stored || !logsOn(day).peek()?.some((entry) => entry.id === log.id)) throw error;
            await undoAndThrow(error, () => writeAnswers(day, withAnswer(status)));
          }
        }
        if (log) settle(log);
        return log ? { status, log } : { status };
      });
    },

    /**
     * Puts a cleared day back exactly as it was, administration included.
     * Doing it twice is the same as once. Refused if the day has been answered
     * since, or if a different record now has that dose's id: an old Undo is
     * no authority over anything recorded after it.
     */
    restoreDay: (status: RoutineDayStatus, log?: PeptideLogEntry) =>
      run(async () => {
        const { setupId, logDate: day } = status;
        if (log && (log.id !== status.linkedLogId || log.setupId !== setupId || log.logDate !== day)) {
          throw new RefusedError("That dose doesn't belong to that day. Nothing was changed.");
        }
        const { recorded, answered } = await read(day);
        requireKnownAnswer(setupId, day);
        const answer = statusFor(answered, setupId, day);
        if (answer && !sameRecord(answer, status)) {
          throw new RefusedError('That day has been answered again since. Nothing was changed.');
        }
        if (log) await requireNotElsewhere(log);
        const occupant = log && recorded.find((entry) => entry.id === log.id);
        if (occupant && !sameRecord(occupant, log)) {
          throw new RefusedError('A different dose has taken its place. Nothing was changed.');
        }

        if (log && leftBehind(setupId, day, recorded, status).length > 0) throw new RefusedError(UNRESOLVED);

        if (log && !occupant) {
          if (!answer) begin({ kind: 'restoring', log, status });
          await writeLogs(day, (current) => [...current, log]);
        }
        if (!answer) {
          try {
            await writeAnswers(day, withAnswer(status));
          } catch (error) {
            const stored = answersOn(day).peek();
            if (!stored || stored.some((other) => other.id === status.id) || !log || occupant) throw error;
            await undoAndThrow(error, () => writeLogs(day, withoutLog(log.id)));
          }
        }
        if (log) settle(log);
      }),
  };
}
