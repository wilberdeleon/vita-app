/**
 * A day-keyed collection in local storage.
 *
 * The shape every daily log in VITA has: records grouped by the calendar day
 * the user experienced them on, one storage key per day, read and written as
 * a whole day at a time. Nutrition proved the pattern in Sprint 2; water
 * entries and peptide administrations are the same shape, so slice 3.1
 * promotes the mechanics rather than writing them a third time.
 *
 * What it deliberately does NOT know: what a record is, what its fields mean,
 * how to sort them, or what "recent" means for a given feature. It moves
 * arrays of already-validated records in and out of keys. Everything
 * domain-specific lives in the caller's parser and repository.
 *
 * `src/lib/nutrition` predates this and keeps its own day keys.
 */

import { isValidLogDate, type LogDate } from './dates';
import { dayKey, dayKeyPrefix, type StorageDomain } from './keys';
import { UnreadableDataError, allKeys, readRecords, saveRecords, type HeldListener, type RecordRules } from './storage';

/**
 * Validates one stored record.
 *
 * Receives the day it was read from so a domain can reject a record whose own
 * date contradicts its key — keeping it would double-count it the moment its
 * real day is opened. Returns `null` to leave the record out: it is not
 * repaired, because a guessed value in a health log is worse than a missing
 * one, and it stays on disk (see `saveRecords`).
 */
export type RecordParser<T> = (value: unknown, logDate: LogDate) => T | null;

/** One day's worth of records, as returned by a history read. */
export type DayRecords<T> = {
  logDate: LogDate;
  records: T[];
};

/** Told of a day VITA could not read completely: the records held, or `null` when none of it could be read. */
export type DayProblemListener = (logDate: LogDate, held: readonly unknown[] | null) => void;

export type DayKeyedStore<T> = {
  /** One day's records. `[]` for a day that was never written. */
  getDay(logDate: LogDate, onHeld?: HeldListener): Promise<T[]>;
  /** Replaces the day wholesale. Callers pass the full post-mutation array. */
  saveDay(logDate: LogDate, records: T[]): Promise<void>;
  /**
   * The most recent written days, newest day first, up to `maxDays`.
   *
   * Keys are enumerated rather than counted backwards from today: gaps are
   * normal — nobody logs every day — and walking dates would read nothing on
   * every skipped one. Days are returned grouped and unflattened, because how
   * to order records *within* a day is a domain question, not this one's.
   *
   * One damaged day must not hide the others: it is skipped and reported
   * through `onProblem`, as is a day with held records. A failure of storage
   * itself still rejects.
   */
  getRecentDays(maxDays: number, onProblem?: DayProblemListener): Promise<DayRecords<T>[]>;
  /**
   * Every written day between two dates, inclusive, oldest first.
   *
   * **Read-only, and bounded by the range rather than by a count** — which is
   * the difference from `getRecentDays`. Sprint 5 slice 5.5B added it for the
   * monthly activity view: a provider keeps a warm window of recent history
   * for the everyday screens, and a month older than that window needs the
   * days it actually covers rather than "the most recent sixty".
   *
   * Nothing is written, nothing is migrated, and no key is touched. Days with
   * no records are simply absent, exactly as in `getRecentDays`. A day that
   * cannot be read rejects the whole range, so a gap is never mistaken for a
   * day with nothing in it. Held records are reported through `onProblem`.
   */
  getDaysInRange(startDate: LogDate, endDate: LogDate, onProblem?: DayProblemListener): Promise<DayRecords<T>[]>;
  /**
   * The oldest day this store holds anything for, or `null` when it holds
   * nothing. Lets a caller stop offering history it does not have.
   */
  getEarliestDay(): Promise<LogDate | null>;
};

export function createDayKeyedStore<T>(
  domain: StorageDomain,
  parse: RecordParser<T>,
  rules: Omit<RecordRules<T>, 'parse'> = {},
): DayKeyedStore<T> {
  const prefix = dayKeyPrefix(domain);

  const rulesFor = (logDate: LogDate): RecordRules<T> => ({ ...rules, parse: (value) => parse(value, logDate) });

  async function getDay(logDate: LogDate, onHeld?: HeldListener): Promise<T[]> {
    return readRecords(dayKey(domain, logDate), rulesFor(logDate), onHeld);
  }

  const reportHeld = (logDate: LogDate, onProblem?: DayProblemListener): HeldListener => (held) => {
    if (held.length > 0) onProblem?.(logDate, held);
  };

  return {
    getDay,

    async saveDay(logDate: LogDate, records: T[]): Promise<void> {
      await saveRecords(dayKey(domain, logDate), records, rulesFor(logDate));
    },

    async getDaysInRange(startDate: LogDate, endDate: LogDate, onProblem?: DayProblemListener): Promise<DayRecords<T>[]> {
      // ISO dates sort and compare lexicographically, so this is a real date
      // range with no parsing and no timezone to get wrong.
      if (startDate > endDate) return [];

      const keys = await allKeys();
      const logDates = keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter(isValidLogDate)
        .filter((logDate) => logDate >= startDate && logDate <= endDate)
        .sort((a, b) => a.localeCompare(b));

      const days = await Promise.all(
        logDates.map(async (logDate) => ({ logDate, records: await getDay(logDate, reportHeld(logDate, onProblem)) })),
      );

      // A day whose records all failed validation is not a day with history.
      return days.filter((day) => day.records.length > 0);
    },

    async getEarliestDay(): Promise<LogDate | null> {
      const keys = await allKeys();
      const logDates = keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter(isValidLogDate);

      if (logDates.length === 0) return null;
      return logDates.reduce((oldest, day) => (day < oldest ? day : oldest));
    },

    async getRecentDays(maxDays, onProblem) {
      if (maxDays <= 0) return [];

      const keys = await allKeys();
      const logDates = keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter(isValidLogDate)
        // ISO dates sort lexicographically, so this is a real date sort.
        .sort((a, b) => b.localeCompare(a))
        .slice(0, maxDays);

      const days = await Promise.all(
        logDates.map(async (logDate) => {
          try {
            return { logDate, records: await getDay(logDate, reportHeld(logDate, onProblem)) };
          } catch (error) {
            if (!(error instanceof UnreadableDataError)) throw error;
            onProblem?.(logDate, null);
            return { logDate, records: [] };
          }
        }),
      );

      // A day whose records all failed validation is not a day with history.
      return days.filter((day) => day.records.length > 0);
    },
  };
}
