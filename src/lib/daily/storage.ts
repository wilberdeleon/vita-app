/**
 * Reading and writing VITA's records on the device.
 *
 * One rule matters more than the rest: **a read that did not succeed is never
 * treated as an empty result.** "Nothing stored", "stored but unreadable" and
 * "the read failed" are three different answers, and confusing them is how a
 * new entry once replaced a whole history.
 *
 *   never written          → `undefined` / no records
 *   stored, not readable   → throws `UnreadableDataError` (a stored `null` included)
 *   storage itself failed  → throws whatever AsyncStorage threw
 *   some records unusable  → usable ones returned, the others *held*
 *
 * Held records are kept on disk by every save. They are never shown as
 * ordinary records, and nothing that shares an id with one can be changed or
 * deleted: which of the two was meant is not VITA's to guess, and deleting
 * one would let the other appear in its place.
 *
 * ## What iOS's storage does not say
 *
 * AsyncStorage keeps one index file with every short value in it, and each
 * value over 1,024 characters in a file of its own. From its source
 * (`ios/RNCAsyncStorage.mm`, 2.2.0), and so handled here:
 *
 * - **A value whose file cannot be read is dropped from the index in memory.**
 *   Asked again, it is "never written", and the next write of anything stores
 *   the index without it. So a value that was listed and then could not be
 *   read is remembered as *lost*: it stays unreadable, and nothing is written
 *   until the app has been opened again, when it may well be readable.
 * - **If the index could not be written, trying again can report success
 *   without writing it.** So after any failure the index is written on purpose
 *   before a save counts (`flushIndex`).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { isRecord } from './guards';
import { guardWrite, setStorageAtRisk } from './writeGate';

/** Something is stored under `key`, but not in a form VITA can read. Never carries the contents. */
export class UnreadableDataError extends Error {
  constructor(readonly key: string) {
    super(`Stored data could not be read: ${key}`);
    this.name = 'UnreadableDataError';
  }
}

/** The change touched a record whose id a held record shares. Nothing was written. */
export class RecordConflictError extends Error {
  constructor(readonly key: string) {
    super(`More than one stored record has this id: ${key}`);
    this.name = 'RecordConflictError';
  }
}

/* ── values that were there and could not be read ─────────────────────── */

/** By key: whether a later launch might still read it, so nothing may be written before that. */
const lost = new Map<string, boolean>();
/** Keys whose read failed since the app opened: their file may be there after all. */
const failed = new Set<string>();
/** When VITA last deleted each key, so that is never mistaken for losing it. */
const removed = new Map<string, number>();
let clock = 0;

type Watch = {
  /** Stores which keys are lost, outside this storage. Resolves whether that worked. */
  lost(keys: readonly string[]): Promise<boolean>;
  /** A value was stored. */
  stored(): void;
};
let watch: Watch | null = null;
export function watchStorage(next: Watch | null) {
  watch = next;
}

const updateRisk = () => setStorageAtRisk([...lost.values()].some(Boolean));

function noteLost(keys: readonly string[]) {
  const found = keys.filter((key) => !lost.has(key));
  if (found.length === 0) return;
  for (const key of found) lost.set(key, true);
  updateRisk();
  // Where there is nothing to come back, only remembering it matters.
  void watch?.lost([...lost.keys()]).then((stored) => {
    if (!stored) return;
    for (const key of found) if (lost.has(key) && !failed.has(key)) lost.set(key, false);
    updateRisk();
  });
}
function noteFound(key: string) {
  failed.delete(key);
  if (lost.delete(key)) updateRisk();
}
/** Keys an earlier launch lost and this one could not read either. They stay locked; the rest may be used. */
export function lockLost(keys: readonly string[]) {
  for (const key of keys) lost.set(key, false);
  updateRisk();
}
/** Once these were deleted or replaced on purpose, so that nothing of them is missing. */
export function forgetLost(which: (key: string) => boolean = () => true) {
  for (const key of [...lost.keys(), ...failed]) {
    if (!which(key)) continue;
    lost.delete(key);
    failed.delete(key);
  }
  updateRisk();
}

let listing: Promise<readonly string[]> | null = null;
/** What the index lists now. Reads that start together share one. */
function listed(): Promise<readonly string[]> {
  if (!listing) {
    const mine = AsyncStorage.getAllKeys().finally(() => {
      if (listing === mine) listing = null;
    });
    listing = mine;
  }
  return listing;
}

/** Values by key, `null` for one never written. Throws `UnreadableDataError` for one that was there. */
async function read(keys: readonly string[]): Promise<Map<string, string | null>> {
  const began = clock;
  const wasListed = await listed();
  const kept = (key: string) => (removed.get(key) ?? -1) <= began;
  let pairs: readonly (readonly [string, string | null])[];
  try {
    pairs =
      keys.length === 1 ? [[keys[0], await AsyncStorage.getItem(keys[0])]] : await AsyncStorage.multiGet([...keys]);
  } catch (error) {
    for (const key of keys) if (wasListed.includes(key)) failed.add(key);
    // Not a listing that began before this.
    const now = await AsyncStorage.getAllKeys().catch(() => null);
    const dropped = now ? keys.filter((key) => wasListed.includes(key) && !now.includes(key) && kept(key)) : [];
    noteLost(dropped);
    throw dropped.length > 0 ? new UnreadableDataError(dropped[0]) : error;
  }
  const values = new Map<string, string | null>(pairs);
  const gone = keys.filter((key) => typeof values.get(key) !== 'string' && wasListed.includes(key) && kept(key));
  noteLost(gone);
  let missing: string | undefined;
  for (const key of keys) {
    if (typeof values.get(key) === 'string') noteFound(key);
    else if (lost.has(key)) missing ??= key;
  }
  if (missing !== undefined) throw new UnreadableDataError(missing);
  return values;
}

/** Every one of these as stored. Throws rather than leave one out. */
export async function readTexts(keys: readonly string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const values = await read(keys);
  for (const key of keys) if (typeof values.get(key) !== 'string') throw new UnreadableDataError(key);
  return values as Map<string, string>;
}

/* ── writes ───────────────────────────────────────────────────────────── */

const CHECK = 'vita:deletion-check';
/** Makes iOS write its index, with everything it holds in memory. Rejects if it could not. */
export async function flushIndex(): Promise<void> {
  await AsyncStorage.setItem(CHECK, '1');
  await AsyncStorage.removeItem(CHECK);
}

let failures = 0;
let settledFailures = 0;
/** Once the index is known to be written: everything was just replaced or deleted. */
export function forgetFailures() {
  settledFailures = failures;
}
async function saved(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
    const seen = failures;
    if (seen !== settledFailures) {
      await flushIndex();
      settledFailures = seen;
    }
  } catch (error) {
    failures += 1;
    throw error;
  }
}
async function remove(key: string): Promise<void> {
  removed.set(key, (clock += 1));
  try {
    await AsyncStorage.removeItem(key);
  } finally {
    removed.set(key, (clock += 1));
  }
}

/** `undefined` only for a key that was never written. Throws if the value is not readable. */
export async function readJson(key: string): Promise<unknown> {
  return parsed(key, await readText(key));
}

function parsed(key: string, raw: string | null): unknown {
  if (raw === null) return undefined;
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
    // Not `read`: losing one of these is no reason to stop saving records.
    return parsed(key, await AsyncStorage.getItem(key));
  } catch (error) {
    if (error instanceof UnreadableDataError) return undefined;
    throw error;
  }
}

/** Refused while a restore runs or is unresolved (see `writeGate.ts`). */
export function writeJson(key: string, value: unknown): Promise<void> {
  return guardWrite(async () => {
    await saved(() => AsyncStorage.setItem(key, JSON.stringify(value)));
    watch?.stored();
  });
}

export function removeKey(key: string): Promise<void> {
  return guardWrite(() => saved(() => remove(key)));
}

/** A stored value exactly as it is, readable or not. `null` when there is none. */
export async function readText(key: string): Promise<string | null> {
  return (await read([key])).get(key) ?? null;
}

/** Keeps a value exactly as it is under another name. The first is deleted only once the second is stored. */
export function setAside(key: string, under: string): Promise<void> {
  return guardWrite(async () => {
    const text = await readText(key);
    await saved(async () => {
      if (text !== null) await AsyncStorage.setItem(under, text);
      await remove(key);
    });
  });
}

/** Every key there is, those that can no longer be read included. */
export async function allKeys(): Promise<readonly string[]> {
  const keys = await AsyncStorage.getAllKeys();
  return lost.size === 0 ? keys : [...new Set([...keys, ...lost.keys()])];
}

/** How one stored list is read. */
export type RecordRules<T> = {
  /** `null` for a record VITA cannot use. */
  parse: (value: unknown) => T | null;
  /** The field that edits and deletes find a record by. Defaults to `id`. */
  idField?: string;
  /** Hold every version of a contradicted record, for a fact where showing the wrong one would mislead. */
  holdAllVersions?: boolean;
  /** Usable records that must be held anyway. */
  alsoHold?: (records: readonly T[]) => readonly T[];
  /** Removes what must not be kept from a stored record before any of it is carried forward. */
  strip?: (raw: Record<string, unknown>) => unknown;
};

/** Told what was held, as stored. */
export type HeldListener = (held: readonly unknown[]) => void;

type Stored<T> = { id: unknown; raw: unknown; record: T };
type OpenedList<T> = { usable: Stored<T>[]; held: unknown[]; heldIds: Set<unknown> };

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** Whether two records say the same thing, whatever order their fields are in. An absent field and an `undefined` one are alike. */
export function sameRecord(a: unknown, b: unknown): boolean {
  if (isRecord(a) && isRecord(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((field) => sameRecord(a[field], b[field]));
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => sameRecord(item, b[index]));
  return a === b;
}

/**
 * What each record read from storage looked like there, fields VITA does not
 * know included. Kept by object, so a record put back after it was removed,
 * or written again on another day, does not lose them.
 */
const originals = new WeakMap<object, unknown>();
/** `record` as it was stored, or itself if it never was. */
export const asStored = (record: object): unknown => originals.get(record) ?? record;
/**
 * Whether two records are the same in everything that was stored, fields VITA
 * does not know included. `sameRecord` cannot see those, so only this may
 * decide that a record is one VITA wrote, and may be removed or replaced.
 */
export const sameStored = (a: object | undefined, b: object | undefined): boolean =>
  a && b ? sameRecord(asStored(a), asStored(b)) : a === b;
/** Reads one record kept outside its own list, such as in an unfinished change's note. */
export function parseStored<T extends object>(parse: (value: unknown) => T | null, raw: unknown): T | null {
  const record = parse(raw);
  if (record) originals.set(record, raw);
  return record;
}
/** Marks `next` as an edit of `before`, so it keeps what VITA did not understand in it wherever it is written. */
export function editOf<T extends object>(before: T, next: T): T {
  if (originals.has(before)) originals.set(next, carryForward(originals.get(before), before, next));
  return next;
}

const idIn = (value: unknown, field: string) => (isRecord(value) ? value[field] : undefined);

function sortStored<T>(stored: readonly unknown[], rules: RecordRules<T>): OpenedList<T> {
  const field = rules.idField ?? 'id';
  let usable: Stored<T>[] = [];
  const held: unknown[] = [];
  for (const raw of stored) {
    const record = rules.parse(raw);
    const id = idIn(raw, field);
    const first = record === null ? undefined : usable.find((other) => other.id === id);
    // An exact copy holds nothing new.
    if (first && same(first.raw, raw)) continue;
    if (record === null || first) held.push(raw);
    else {
      usable.push({ id, raw, record });
      if (isRecord(record)) originals.set(record, raw);
    }
  }

  const hold = (unwanted: (item: Stored<T>) => boolean) => {
    held.push(...usable.filter(unwanted).map((item) => item.raw));
    usable = usable.filter((item) => !unwanted(item));
  };
  if (rules.alsoHold) {
    const extra = new Set(rules.alsoHold(usable.map((item) => item.record)));
    hold((item) => extra.has(item.record));
  }
  const heldIds = new Set<unknown>(held.map((raw) => idIn(raw, field)).filter((id) => id !== undefined));
  if (rules.holdAllVersions) hold((item) => heldIds.has(item.id));
  return { usable, held, heldIds };
}

async function openList<T>(key: string, rules: RecordRules<T>): Promise<OpenedList<T>> {
  const stored = await readJson(key);
  if (stored === undefined) return { usable: [], held: [], heldIds: new Set() };
  if (!Array.isArray(stored)) throw new UnreadableDataError(key);
  return sortStored(stored, rules);
}

export async function readRecords<T>(key: string, rules: RecordRules<T>, onHeld?: HeldListener): Promise<T[]> {
  const { usable, held } = await openList(key, rules);
  onHeld?.(held);
  return usable.map((item) => item.record);
}

/**
 * `next`, plus whatever in the stored original VITA did not understand.
 *
 * `before` is what VITA made of `raw`. A field missing from it is one a later
 * version, or damage, put there; it is not this save's to drop. A field the
 * person cleared *is* in `before`, so it stays cleared. Inside a list this
 * works only where the items have ids.
 */
export function carryForward(raw: unknown, before: unknown, next: unknown): unknown {
  if (same(before, next)) return raw;
  if (isRecord(raw) && isRecord(before) && isRecord(next)) {
    const kept: Record<string, unknown> = { ...next };
    for (const field of Object.keys(raw)) {
      if (next[field] !== undefined) kept[field] = carryForward(raw[field], before[field], next[field]);
      else if (before[field] === undefined) kept[field] = raw[field];
    }
    return kept;
  }
  if (Array.isArray(raw) && Array.isArray(next)) {
    const known = Array.isArray(before) ? before : [];
    if (![...known, ...next].every((item) => typeof idIn(item, 'id') === 'string')) return next;
    const byId = (list: readonly unknown[], id: unknown) => list.find((item) => idIn(item, 'id') === id);
    const notUnderstood = raw.filter((item) => !byId(known, idIn(item, 'id')));
    return [
      ...next.map((item) => {
        const id = idIn(item, 'id');
        const was = byId(known, id);
        return was ? carryForward(byId(raw, id), was, item) : item;
      }),
      ...notUnderstood,
    ];
  }
  return next;
}

/**
 * Replaces the usable records under `key`, keeping any held ones.
 *
 * Reads first, and lets that read's failure stop the save: if what is there
 * cannot be read, it is not VITA's to overwrite. Throws `RecordConflictError`
 * rather than change a record whose id is contested. An empty result removes
 * the key, so clearing a list leaves no residue.
 *
 * This alone does not protect a change made by someone else since `records`
 * was read; `SafeList` does, by holding the list from read to write.
 */
export async function saveRecords<T>(key: string, records: readonly T[], rules: RecordRules<T>): Promise<void> {
  const { usable, held, heldIds } = await openList(key, rules);
  const field = rules.idField ?? 'id';
  for (const id of heldIds) {
    const was = usable.filter((item) => item.id === id).map((item) => item.record);
    const now = records.filter((record) => idIn(record, field) === id);
    if (!same(was, now)) throw new RecordConflictError(key);
  }
  const next = records.map((record) => {
    const was = usable.find((item) => item.id === idIn(record, field));
    const strip = (raw: unknown) => (rules.strip && isRecord(raw) ? rules.strip(raw) : raw);
    if (!was) return isRecord(record) ? strip(asStored(record)) : record;
    return carryForward(strip(was.raw), was.record, record);
  });
  const all = [...next, ...held];
  if (all.length === 0) await removeKey(key);
  else await writeJson(key, all);
}
