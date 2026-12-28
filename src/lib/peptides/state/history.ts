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
 * against what is stored.
 *
 * ## When the app closes halfway
 *
 * Each of these changes leaves a note first (`daily/unfinished.ts`). At the
 * next launch nobody is waiting for an answer, so `settle` puts it right
 * without ever deleting a dose someone recorded:
 *
 * - a dose left without its answer gets that answer: the *Taken* that was
 *   confirmed, or the one that was being cleared or put back;
 * - a dose left on two days stays on the day it came from, and only the copy
 *   the move wrote is removed, if it is still exactly that copy.
 *
 * Whatever does not fit stays as it is, remembered as above.
 *
 * If the note itself cannot be read, what the change was is not known. A dose
 * it names that answers nothing makes its routine's day *unknown*, at every
 * launch, until the person deletes that dose: it may be the one they would be
 * confirming again. Never guessed from a dose that merely looks alike.
 */

import { formatLogDateLong, isValidLogDate, toLogDate, type LogDate } from '../../daily';
import type { DayProblemListener } from '../../daily/dayStore';
import { isRecord } from '../../daily/guards';
import {
  RefusedError,
  SaveFailedError,
  UnfinishedError,
  createSafeList,
  rememberForSession,
  undoAndThrow,
  type SafeList,
  type Session,
} from '../../daily/safeList';
import { RecordConflictError, asStored, editOf, parseStored, sameRecord, sameStored, type HeldListener } from '../../daily/storage';
import { createNotes, isAbout, tellPerson, type DamagedNote } from '../../daily/unfinished';
import { PEPTIDE_HISTORY } from '../data/keys';
import type { PeptideRepository } from '../data/PeptideRepository';
import { applyLogChanges, createLogEntry, parseLogEntry, sortLogsNewestFirst, whenChanged } from '../model/logs';
import {
  createRoutineStatus,
  isAnswerUnknown,
  parseRoutineStatus,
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
type UnfinishedDay = {
  kind: 'taking' | 'clearing' | 'restoring';
  log: PeptideLogEntry;
  /** The answer this dose had, or was getting. */
  status: RoutineDayStatus;
  /** The answer that one was replacing. */
  replaces?: RoutineDayStatus;
};
/** Every copy a move found or wrote, oldest first, so the first is the dose as it was. */
type UnfinishedMove = { kind: 'moving'; copies: readonly PeptideLogEntry[] };

const parseOn = <T extends object>(parse: (value: unknown, day: LogDate) => T | null, raw: unknown): T | null => {
  const day = isRecord(raw) ? raw.logDate : null;
  return isValidLogDate(day) ? parseStored((value) => parse(value, day), raw) : null;
};

/** One note per dose, stored under its id: a later change to the same dose replaces it. */
const notes = createNotes<UnfinishedDay | UnfinishedMove>('peptides', (value, id) => {
  if (value.kind === 'moving') {
    if (!Array.isArray(value.copies) || value.copies.length < 2) return null;
    const copies = value.copies.map((raw) => parseOn(parseLogEntry, raw));
    if (!copies.every((copy): copy is PeptideLogEntry => copy?.id === id && isSameEntry(copy, copies[0]!))) return null;
    return { kind: 'moving', copies };
  }
  const { kind } = value;
  if (kind !== 'taking' && kind !== 'clearing' && kind !== 'restoring') return null;
  const log = parseOn(parseLogEntry, value.log);
  const status = parseOn(parseRoutineStatus, value.status);
  const replaces = value.replaces === undefined ? undefined : parseOn(parseRoutineStatus, value.replaces);
  if (log?.id !== id || !status || replaces === null || status.state !== 'taken' || status.linkedLogId !== id) return null;
  const sameDay = (one: RoutineDayStatus) => one.setupId === log.setupId && one.logDate === log.logDate;
  if (!sameDay(status) || (replaces && !sameDay(replaces))) return null;
  return { kind, log, status, replaces };
}, "VITA couldn't read its note about a dose that may not have finished saving. It left your records as they are. The day it is on can't be answered until you check that dose; if it shouldn't be there, delete it.");
/** As stored, so that nothing VITA does not know is lost on the way back. */
const noteDay = ({ kind, log, status, replaces }: UnfinishedDay) =>
  notes.begin(log.id, {
    kind,
    log: asStored(log),
    status: asStored(status),
    ...(replaces ? { replaces: asStored(replaces) } : {}),
  } as UnfinishedDay);
const noteMove = (id: string, copies: readonly PeptideLogEntry[]) =>
  notes.begin(id, { kind: 'moving', copies: copies.map(asStored) } as UnfinishedMove);

/** Whether a failed save is known to have left what was stored alone. */
const wroteNothing = (error: unknown) => !(error instanceof SaveFailedError) || error.unchanged;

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
/** Remembers a dose whose change is about to begin. */
async function begin(unfinished: UnfinishedDay) {
  await noteDay(unfinished);
  remember(unfinished);
}
function remember(unfinished: UnfinishedDay) {
  const key = dayOfRoutine(unfinished.log.setupId, unfinished.log.logDate);
  const others = unfinishedDays.get(key) ?? new Map<string, UnfinishedDay>();
  unfinishedDays.set(key, others.set(unfinished.log.id, unfinished));
}
/** Lets go of one dose, because the change it was part of is complete. Any other stays remembered. */
async function settle(log: PeptideLogEntry) {
  unfinishedDays.get(dayOfRoutine(log.setupId, log.logDate))?.delete(log.id);
  await notes.finish(log.id);
}
/** The second write failed: undoes the first, and lets go if that leaves nothing half done. */
async function undoBegun(error: unknown, log: PeptideLogEntry, undo: () => Promise<unknown>): Promise<never> {
  try {
    return await undoAndThrow(error, undo);
  } catch (outcome) {
    if (!(outcome instanceof UnfinishedError)) await settle(log);
    throw outcome;
  }
}
/** Makes the first write, and lets go if it certainly did not happen. */
async function firstWrite(log: PeptideLogEntry, write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error) {
    if (wroteNothing(error)) await settle(log);
    throw error;
  }
}

/** The same dose rather than another that has its id. What it says may have been edited. */
const isSameEntry = (a: PeptideLogEntry, b: PeptideLogEntry) =>
  a.id === b.id && a.setupId === b.setupId && a.createdAt === b.createdAt;

export function createPeptideHistory(repository: PeptideRepository, session: Session) {
  function byDay<T>(
    read: (day: LogDate, onHeld: HeldListener) => Promise<T[]>,
    write: (day: LogDate, next: T[]) => Promise<void>,
  ) {
    const days = new Map<LogDate, SafeList<T>>();
    return (day: LogDate): SafeList<T> => {
      const existing = days.get(day);
      if (existing) return existing;
      const list = createSafeList<T>(session, PEPTIDE_HISTORY, (onHeld) => read(day, onHeld), (next) => write(day, next));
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

  /** Looks once for the dose each damaged note is about, on every day there is. */
  const lookedFor = new Set<DamagedNote>();
  async function locateDamaged() {
    const wanted = notes.damaged().filter((note) => !note.located && !lookedFor.has(note));
    if (wanted.length === 0) return;
    const all = await repository.getRecentLogs(Infinity, () => undefined).catch(() => null);
    for (const note of all ? wanted : []) {
      lookedFor.add(note);
      if (all!.some((entry) => isAbout(note, entry.id))) await notes.locate(note);
    }
  }
  /**
   * Routines whose day may hold a dose that a damaged note is about. That is a
   * dose it names, not accounted for by the day's answer. If it names none
   * that was ever found, any unaccounted dose, or one that cannot be read, may be it.
   */
  function unsureOn(recorded: readonly PeptideLogEntry[], held: readonly unknown[] | null, answered: readonly RoutineDayStatus[]) {
    const damaged = notes.damaged();
    if (damaged.length === 0) return new Set<string>();
    const lost = damaged.some((note) => !note.located);
    const mayBe = (id: unknown) => lost || (typeof id === 'string' && damaged.some((note) => isAbout(note, id)));
    if (held === null) return 'all';
    const loose = recorded.filter(
      (entry) => !answered.some((status) => status.linkedLogId === entry.id && status.setupId === entry.setupId) && mayBe(entry.id),
    );
    const hidden = unknownFromHeld(held.filter((raw) => mayBe(idOf(raw, 'id'))));
    return hidden === 'all' ? hidden : new Set([...hidden, ...loose.map((entry) => entry.setupId)]);
  }
  /** Adds the days damaged notes leave in doubt to what a range of history says is unknown. */
  function addUnsure(
    entries: readonly PeptideLogEntry[],
    heldLogs: ReadonlyMap<LogDate, readonly unknown[] | null>,
    statuses: readonly RoutineDayStatus[],
    unknown: Map<LogDate, 'all' | ReadonlySet<string>>,
  ) {
    if (notes.damaged().length === 0) return;
    for (const day of new Set([...entries.map((entry) => entry.logDate), ...heldLogs.keys()])) {
      const held = heldLogs.get(day);
      const on = <T extends { logDate: LogDate }>(records: readonly T[]) => records.filter((record) => record.logDate === day);
      const unsure = unsureOn(on(entries), held === undefined ? [] : held, on(statuses));
      const known = unknown.get(day) ?? new Set<string>();
      if (unsure === 'all' || known === 'all') unknown.set(day, 'all');
      else if (unsure.size > 0) unknown.set(day, new Set([...known, ...unsure]));
    }
  }
  function markUnknown(day: LogDate, held: readonly unknown[], unsure: 'all' | ReadonlySet<string>) {
    const unread = held.length > 0 ? unknownFromHeld(held) : new Set<string>();
    if (unread === 'all' || unsure === 'all') unknownDays.set(day, 'all');
    else if (unread.size + unsure.size > 0) unknownDays.set(day, new Set([...unread, ...unsure]));
    else unknownDays.delete(day);
  }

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
    // A dose that was deleted, or put back, may be what made the day unknown.
    if (notes.damaged().length > 0 && answersOn(day).peek()) showAnswers(day);
  }
  function showAnswers(day: LogDate) {
    const stored = answersOn(day).peek();
    if (stored === null) return;
    answers = [...answers.filter((status) => status.logDate !== day), ...stored];
    const held = answersOn(day).held();
    // What the day's doses say is only as current as the last time they were read, which `read` does first.
    const recorded = logsOn(day).peek() ?? logs.filter((entry) => entry.logDate === day);
    markUnknown(day, held, unsureOn(recorded, logsOn(day).held(), stored));
  }

  /* ── writing one record ── */

  async function writeLogs(day: LogDate, change: (current: PeptideLogEntry[]) => PeptideLogEntry[]) {
    try {
      await logsOn(day).updateNow(change);
    } finally {
      // Whether the day is in doubt depends on its answers too.
      if (notes.damaged().length > 0 && !answersOn(day).peek()) await answersOn(day).loadNow().catch(() => undefined);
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
      const damaged = notes.damaged().length > 0 && !answersOn(day).held().length;
      throw new RefusedError(damaged ? UNSURE : "This day's saved answer can't be read, so it can't be changed yet. Nothing was changed.");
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
      return [{ ...unfinished, log, untouched: sameStored(log, unfinished.log) }];
    });
  }
  /** Throws unless the day still has the answer, and the dose behind it, that was seen. */
  function requireAsSeen(seen: SeenDay, answer: RoutineDayStatus | undefined, recorded: readonly PeptideLogEntry[]) {
    if (!sameRecord(seen.status, answer) || !sameRecord(seen.log, answer && administrationFor(answer, recorded))) {
      throw new RefusedError(DAY_CHANGED);
    }
  }
  const UNSURE =
    "A dose saved on this day may be from a change that didn't finish, and VITA can't tell. Nothing was changed. If that dose shouldn't be there, delete it first.";
  const DAY_CHANGED = 'This day has changed since you opened it. Nothing was changed. Check it before trying again.';
  const LOG_CHANGED =
    'This log has changed since you opened it. Nothing was changed. Go back and open it again to see the latest.';
  const UNRESOLVED =
    "A dose from an unfinished change is still saved on this day, so nothing was changed. Confirm Taken with that dose's details, or delete it first.";
  const GONE = 'That log is no longer there. Nothing was changed.';

  /** What was deleted here last, by id, as it was stored. */
  const deleted = new Map<string, PeptideLogEntry>();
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

  const run = <R>(task: () => Promise<R>) =>
    session.exclusive(PEPTIDE_HISTORY, async () => {
      await notes.ready(putRight);
      await locateDamaged();
      return task();
    });

  /* ── after the app closed halfway ── */

  /** Puts one interrupted change right, if what is stored is what it would have left. `true` when nothing is left to do. */
  async function putRight(note: UnfinishedDay | UnfinishedMove): Promise<boolean> {
    if (note.kind === 'moving') return putMoveRight(note.copies);
    const { log, status, replaces, kind } = note;
    const { setupId, logDate: day } = log;
    remember(note);
    const { recorded, answered } = await read(day);
    requireKnownAnswer(setupId, day);
    if (holds(logsOn(day), 'id', log.id)) return false;
    // Its details may have been corrected since. It is still the dose that was meant.
    const there = recorded.find((entry) => isSameEntry(entry, log));
    // It may be the one that cannot be read.
    if (!there && logsOn(day).held().length > 0) return false;
    const answer = statusFor(answered, setupId, day);
    if (there && !(answer?.state === 'taken' && answer.linkedLogId === log.id)) {
      // Only while the day still has the answer this change found: anything else was decided since.
      if (!sameStored(answer, replaces)) return false;
      // An answer being replaced had no dose behind it. If it has one again, it stands.
      if (answer && administrationFor(answer, recorded)) return false;
      await writeAnswers(day, withAnswer(status));
      const on = formatLogDateLong(day);
      tellPerson(
        kind === 'taking'
          ? `A dose you marked as taken on ${on} wasn't completely saved last time. It is saved now, and that day says Taken.`
          : kind === 'clearing'
            ? `Clearing ${on} didn't finish last time. Nothing was removed: that day still says Taken, with its dose.`
            : `Putting back ${on} didn't finish last time. It is back now: that day says Taken, with its dose.`,
      );
    }
    unfinishedDays.get(dayOfRoutine(setupId, day))?.delete(log.id);
    return true;
  }

  async function putMoveRight(copies: readonly PeptideLogEntry[]): Promise<boolean> {
    const { id, setupId } = copies[0];
    halfMoved.set(id, copies);
    const found: PeptideLogEntry[] = [];
    for (const day of new Set(copies.map((copy) => copy.logDate))) {
      const { recorded, answered } = await read(day);
      requireKnownAnswer(setupId, day);
      if (holds(logsOn(day), 'id', id) || holds(answersOn(day), 'linkedLogId', id)) return false;
      const entry = recorded.find((one) => one.id === id);
      if (entry && answered.some((status) => status.linkedLogId === id)) return false;
      if (entry) found.push(entry);
    }
    if (found.length > 1) {
      // Anything edited since, or not written by this move, is not VITA's to remove.
      if (!found.every((entry) => copies.some((copy) => sameStored(copy, entry)))) return false;
      const keep = found.find((entry) => sameStored(entry, copies[0])) ?? found.find((entry) => sameStored(entry, copies[copies.length - 1]));
      if (!keep) return false;
      for (const extra of found) if (extra !== keep) await writeLogs(extra.logDate, withoutLog(id));
      tellPerson(
        `Changing the date of a dose didn't finish last time. It is saved once, on ${formatLogDateLong(keep.logDate)}. If that isn't the right day, change it again.`,
      );
    }
    halfMoved.delete(id);
    return true;
  }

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

    addUnsure,

    /** What is shown for one day now, for a screen that will act on it later. */
    shownDay,

    /** Reads the recent window. A day that cannot be read is reported in the view, not thrown. */
    load: (maxDays: number) =>
      session.exclusive(PEPTIDE_HISTORY, async () => {
        // If this cannot be done, history is still shown; no change is accepted until it can.
        await notes.ready(putRight).catch(() => undefined);
        await locateDamaged();
        const badLogDays = new Map<LogDate, readonly unknown[] | null>();
        const badAnswerDays = new Map<LogDate, 'all' | ReadonlySet<string>>();
        const onLogProblem: DayProblemListener = (day, held) => badLogDays.set(day, held);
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
          badLogDays.forEach((_held, day) => incompleteLogDays.add(day));
        }
        if (answered.status === 'fulfilled') {
          answers = answered.value;
          unknownDays.clear();
          badAnswerDays.forEach((unknown, day) => unknownDays.set(day, unknown));
        }
        addUnsure(logs, badLogDays, answers, unknownDays);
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
        const target = seen ? whenChanged(seen, draft.loggedAt).logDate : toLogDate(new Date(draft.loggedAt));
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
        const ours = found.length === 1 || found.every((entry) => left.some((copy) => sameStored(copy, entry)));
        if (!ours || found.some((entry) => !isSameEntry(entry, seen))) throw new RecordConflictError(target);
        if (!found.some((entry) => sameRecord(entry, seen))) {
          // Already saved exactly as asked, by this change or the same one elsewhere.
          if (found.length > 1 || !sameDose(found[0], applyLogChanges(found[0], draft))) throw new RefusedError(LOG_CHANGED);
          if (halfMoved.delete(id)) await notes.finish(id);
          return;
        }

        const updated = editOf(found[0], applyLogChanges(found[0], draft));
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
        let takeBack: (() => Promise<void>) | undefined;
        if (leaving.length > 0) {
          const copies = [...left, ...found, updated];
          takeBack = await noteMove(id, copies);
          halfMoved.set(id, copies);
          triedDays.set(id, new Set([...(triedDays.get(id) ?? []), target]));
        }
        /** This move left nothing behind. An earlier one that did is still remembered. */
        const letGo = async () => {
          if (left.length > 0) halfMoved.set(id, left);
          else halfMoved.delete(id);
          await takeBack?.();
        };
        try {
          await writeLogs(target, withLog(updated));
        } catch (error) {
          if (wroteNothing(error)) await letGo();
          throw error;
        }
        for (const day of leaving) {
          try {
            await writeLogs(day, withoutLog(id));
          } catch (error) {
            // Put the new day back only if the old one is certain to have kept it.
            if (!logsOn(day).peek()?.some((entry) => entry.id === id)) throw error;
            try {
              await undoAndThrow(error, () => writeLogs(target, () => before));
            } catch (outcome) {
              if (!(outcome instanceof UnfinishedError)) await letGo();
              throw outcome;
            }
          }
        }
        if (halfMoved.delete(id)) await notes.finish(id);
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
        deleted.set(id, found[0]);
        await writeLogs(seen.logDate, withoutLog(id));
      }),

    /** Puts a deleted entry back exactly as it was stored, whatever the screen remembers — no new id, no new dates. */
    restore: (shown: PeptideLogEntry) =>
      run(async () => {
        const entry = deleted.get(shown.id) ?? shown;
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
        if (recorded.some((entry) => entry.id === created.id) || holds(logsOn(day), 'id', created.id)) throw new RecordConflictError(day);
        const answer = statusFor(answered, setup.id, day);
        const already = answer && administrationFor(answer, recorded);
        if (already && sameDose(already, created)) return already;
        requireAsSeen(seen, answer, recorded);
        if (already) throw new RefusedError('This day is already recorded as taken. Nothing was changed.');

        const left = leftBehind(setup.id, day, recorded, answer);
        if (left.length > 1 || (left[0] && !sameDose(left[0].log, created))) throw new RefusedError(UNRESOLVED);
        const entry = left[0]?.log ?? created;
        const status = createRoutineStatus(setup.id, day, 'taken', { linkedLogId: entry.id });
        if (left.length === 0) {
          await begin({ kind: 'taking', log: entry, status, replaces: answer });
          await firstWrite(entry, () => writeLogs(day, (current) => [...current, entry]));
        }
        try {
          await writeAnswers(day, withAnswer(status));
        } catch (error) {
          const stored = answersOn(day).peek();
          // It may have been saved after all; taking the dose out would leave it answering for nothing.
          if (left.length > 0 || !stored || stored.some((other) => other.id === status.id)) throw error;
          await undoBegun(error, entry, () => writeLogs(day, withoutLog(entry.id)));
        }
        await settle(entry);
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
        if (log && !left) await begin({ kind: 'clearing', log, status });
        const clearAnswer = () => writeAnswers(day, (current) => current.filter((other) => other.setupId !== setupId));
        if (stored) await (log ? firstWrite(log, clearAnswer) : clearAnswer());
        if (log) {
          try {
            await writeLogs(day, withoutLog(log.id));
          } catch (error) {
            if (!stored || !logsOn(day).peek()?.some((entry) => entry.id === log.id)) throw error;
            await undoBegun(error, log, () => writeAnswers(day, withAnswer(status)));
          }
        }
        if (log) await settle(log);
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
          if (!answer) await begin({ kind: 'restoring', log, status });
          await firstWrite(log, () => writeLogs(day, (current) => [...current, log]));
        }
        if (!answer) {
          try {
            await writeAnswers(day, withAnswer(status));
          } catch (error) {
            const stored = answersOn(day).peek();
            if (!stored || stored.some((other) => other.id === status.id) || !log || occupant) throw error;
            await undoBegun(error, log, () => writeLogs(day, withoutLog(log.id)));
          }
        }
        if (log) await settle(log);
      }),
  };
}
