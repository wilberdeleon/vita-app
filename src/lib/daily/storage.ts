/**
 * Reading and writing VITA's records on the device.
 *
 * One rule matters more than the rest: **a read that did not succeed is never
 * treated as an empty result.** "Nothing stored", "stored but unreadable" and
 * "the read failed" are three different answers, and confusing them is how a
 * new entry once replaced a whole history.
 *
 *   never written          → `null` / no records
 *   stored, not readable   → throws `UnreadableDataError`
 *   storage itself failed  → throws whatever AsyncStorage threw
 *   some records invalid   → valid ones returned, the others *held*
 *
 * Held records are kept on disk by every save, so dropping one from view never
 * deletes it.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

/** Something is stored under `key`, but not in a form VITA can read. Never carries the contents. */
export class UnreadableDataError extends Error {
  constructor(readonly key: string) {
    super(`Stored data could not be read: ${key}`);
    this.name = 'UnreadableDataError';
  }
}

/** `null` only for a key that was never written. Throws if the value is not readable. */
export async function readJson(key: string): Promise<unknown> {
  const raw = await AsyncStorage.getItem(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new UnreadableDataError(key);
  }
}

/**
 * For display preferences only: an unreadable one counts as never chosen.
 * Losing a theme costs a tap. Never use this for something the user recorded.
 */
export async function readPreference(key: string): Promise<unknown> {
  try {
    return await readJson(key);
  } catch (error) {
    if (error instanceof UnreadableDataError) return null;
    throw error;
  }
}

export async function writeJson(key: string, value: unknown): Promise<void> {
  await AsyncStorage.setItem(key, JSON.stringify(value));
}

export async function removeKey(key: string): Promise<void> {
  await AsyncStorage.removeItem(key);
}

export async function allKeys(): Promise<readonly string[]> {
  return AsyncStorage.getAllKeys();
}

/** A stored list, split into what VITA can use and what it must only keep. */
export type SortedRecords<T> = { records: T[]; held: unknown[] };
export type RecordSorter<T> = (stored: readonly unknown[]) => SortedRecords<T>;

/** The usual sorter: whatever `parse` refuses is held. */
export function sortWith<T>(parse: (value: unknown) => T | null): RecordSorter<T> {
  return (stored) => {
    const records: T[] = [];
    const held: unknown[] = [];
    for (const candidate of stored) {
      const record = parse(candidate);
      if (record === null) held.push(candidate);
      else records.push(record);
    }
    return { records, held };
  };
}

/**
 * As `sortWith`, for lists edited by id. A second record with an id already
 * seen would make edit and delete ambiguous, so the first is used and the
 * other held — unless it is an exact copy, which holds nothing new.
 */
export function sortUniqueWith<T extends { id: string }>(parse: (value: unknown) => T | null): RecordSorter<T> {
  return (stored) => {
    const seen = new Map<string, string>();
    const records: T[] = [];
    const held: unknown[] = [];
    for (const candidate of stored) {
      const record = parse(candidate);
      if (record === null) {
        held.push(candidate);
        continue;
      }
      const raw = JSON.stringify(candidate);
      const first = seen.get(record.id);
      if (first === undefined) {
        seen.set(record.id, raw);
        records.push(record);
      } else if (first !== raw) {
        held.push(candidate);
      }
    }
    return { records, held };
  };
}

async function readSorted<T>(key: string, sort: RecordSorter<T>): Promise<SortedRecords<T>> {
  const stored = await readJson(key);
  if (stored === null) return { records: [], held: [] };
  if (!Array.isArray(stored)) throw new UnreadableDataError(key);
  return sort(stored);
}

export async function readRecords<T>(key: string, sort: RecordSorter<T>): Promise<T[]> {
  return (await readSorted(key, sort)).records;
}

/**
 * Replaces the usable records under `key`, keeping any held ones.
 *
 * Reads first, and lets that read's failure stop the save: if what is there
 * cannot be read, it is not VITA's to overwrite. An empty result removes the
 * key, so clearing a list leaves no residue.
 */
export async function saveRecords<T>(key: string, records: readonly T[], sort: RecordSorter<T>): Promise<void> {
  const { held } = await readSorted(key, sort);
  const next = [...records, ...held];
  if (next.length === 0) await removeKey(key);
  else await writeJson(key, next);
}
