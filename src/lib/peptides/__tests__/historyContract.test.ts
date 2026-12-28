/**
 * The integrity contract of peptide history, checked over generated sequences
 * rather than chosen ones: two app copies that go out of date, remounts, and
 * writes that fail, or land and report failure, at any step.
 *
 * After every action:
 *  1. whatever its screen was not showing, exactly as stored, is untouched,
 *     except that what was said to be uncertain may turn out not to be saved;
 *  2. "Nothing was changed" is true;
 *  3. a routine's day never gains a second dose from answering it;
 *  4. no dose gains a second copy, except from its own move when that move
 *     says it did not finish;
 *  5. after the app closes and opens, no dose is on two days, and no dose is
 *     gone or changed that was there before it closed.
 *
 * Seeds are fixed, so a failure names the sequence that caused it.
 */

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { shiftLogDate, todayLogDate } from '../../daily';
import { failureMessage, forgetSession, openSession } from '../../daily/safeList';
import { forgetLost } from '../../daily/storage';
import { asyncStoragePeptideRepository as repository } from '../data/asyncStorageRepository';
import type { RoutineDayStatus } from '../model/routine';
import { createPeptideSetup } from '../model/setups';
import type { PeptideLogDraft, PeptideLogEntry } from '../model/types';
import { createPeptideHistory, type ClearedDay } from '../state/history';

type History = ReturnType<typeof createPeptideHistory>;
type Snapshot = { logs: PeptideLogEntry[]; answers: RoutineDayStatus[]; text: string };

const DAYS = [todayLogDate(), shiftLogDate(todayLogDate(), -1)];
const LOG = (day: string) => `vita:v1:peptides:log:${day}`;
const ANSWERS = (day: string) => `vita:v1:peptides:routine:log:${day}`;

/** A small repeatable generator (mulberry32). */
function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return (((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * below | 0;
  };
}

/** Compared here by its own means, not with the code under test. */
const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => [key, sorted(inner)]))
      : value;
const textOf = (record: unknown) => JSON.stringify(sorted(record));

async function onDisk(): Promise<Snapshot> {
  // In id order: putting a record back may move it within its list, which means nothing.
  const read = async <T extends { id: string }>(key: string) =>
    (JSON.parse((await AsyncStorage.getItem(key)) ?? '[]') as T[]).sort((a, b) => a.id.localeCompare(b.id));
  const logs = (await Promise.all(DAYS.map((day) => read<PeptideLogEntry>(LOG(day))))).flat();
  const answers = (await Promise.all(DAYS.map((day) => read<RoutineDayStatus>(ANSWERS(day))))).flat();
  return { logs, answers, text: JSON.stringify([logs, answers]) };
}

/** Makes writes fail from the `from`th to the `to`th; when `lands`, they are stored and still report failure. */
function breakWrites(from: number, to: number, lands: boolean) {
  let count = 0;
  const repairs = (['setItem', 'removeItem'] as const).map((method) => {
    const mock = AsyncStorage[method] as jest.Mock;
    const working = mock.getMockImplementation()!;
    mock.mockImplementation(async (...args: unknown[]) => {
      count += 1;
      const fails = count >= from && count <= to;
      if (!fails || lands) await working(...args);
      if (fails) throw new Error('storage failed');
    });
    return () => mock.mockImplementation(working);
  });
  return () => repairs.forEach((repair) => repair());
}

/** `only` draws from fewer actions, so that ones which matter together meet often. */
type Options = { moves: boolean; failures: boolean; closes?: boolean; only?: readonly string[] };

/** How often opening the app changed something, so the sequences are known to need it. */
let putRight = 0;

async function play(seed: number, options: Options) {
  // The mock remembers every call it was given.
  for (const method of ['getItem', 'setItem', 'removeItem', 'getAllKeys', 'clear'] as const) (AsyncStorage[method] as jest.Mock).mockClear();
  // Another phone: nothing is remembered of the one before.
  await AsyncStorage.clear();
  forgetLost();
  forgetSession();
  const pick = randomFrom(seed);
  const setups = [0, 1].map(() => createPeptideSetup('catalog:semaglutide', { schedule: { kind: 'daily' } }, new Date(), 'active'));
  const open = async () => {
    const history = createPeptideHistory(repository, openSession());
    await history.load(60);
    return history;
  };
  const screens: History[] = [await open(), await open()];
  const cleared: ClearedDay[] = [];
  const deleted: PeptideLogEntry[] = [];
  /** What reached storage in a change that was said to be uncertain. No screen shows it. */
  const uncertain = new Set<string>();
  const trail: string[] = [];

  for (let step = 0; step < 14; step += 1) {
    const which = pick(2);
    if (options.closes && pick(4) === 0) {
      const closed = await onDisk();
      forgetSession();
      screens[0] = await open();
      screens[1] = await open();
      const opened = await onDisk();
      trail.push('the app closes and opens');
      const story = () => `seed ${seed}\n${trail.join('\n')}\nbefore ${closed.text}\nafter ${opened.text}`;
      const texts = closed.logs.map(textOf);
      if (!opened.logs.every((log) => texts.includes(textOf(log)))) throw new Error(`Invented or changed a dose.\n${story()}`);
      if (closed.logs.some((log) => !opened.logs.some((now) => now.id === log.id))) throw new Error(`Lost a dose.\n${story()}`);
      // Only an answer with no dose behind it may give way, to the Taken that was replacing it.
      const mayGiveWay = (one: RoutineDayStatus) => one.state === 'skipped' || !closed.logs.some((log) => log.id === one.linkedLogId);
      const kept = (one: RoutineDayStatus) =>
        opened.answers.some(
          (now) => textOf(now) === textOf(one) || (now.setupId === one.setupId && now.logDate === one.logDate && now.state === 'taken' && mayGiveWay(one)),
        );
      if (!closed.answers.every(kept)) {
        throw new Error(`Lost an answer.\n${story()}`);
      }
      if (closed.text !== opened.text) putRight += 1;
      continue;
    }
    if (pick(7) === 0) {
      screens[which] = await open();
      trail.push(`screen ${which} reopens`);
      continue;
    }
    const screen = screens[which];
    const view = screen.view();
    const setup = setups[pick(2)];
    const day = DAYS[pick(2)];
    const dose = (on: string, notes?: string): PeptideLogDraft => ({
      authoredAmount: 2 + pick(2),
      authoredUnit: 'mg',
      loggedAt: new Date(`${on}T00:00:01`).toISOString(),
      notes,
    });
    const shown = view.logs[pick(Math.max(view.logs.length, 1))];
    const actions: [string, (() => Promise<unknown>) | null][] = [
      ['taken', () => screen.markTaken(setup, dose(day))],
      ['taken', () => screen.markTaken(setup, dose(day))],
      ['skipped', () => screen.markSkipped(setup.id, day)],
      ['clear', async () => cleared.push(await screen.clearDay(setup.id, day))],
      ['clear', async () => cleared.push(await screen.clearDay(setup.id, day))],
      ['undo clear', cleared.length ? () => screen.restoreDay(cleared[pick(cleared.length)].status, undefined) : null],
      ['edit', shown ? () => screen.update(shown.id, dose(shown.logDate, shown.notes)) : null],
      ['by hand', () => screen.add(setup, dose(day, 'by hand'))],
    ];
    if (cleared.length) {
      const one = cleared[pick(cleared.length)];
      actions[5] = ['undo clear', () => screen.restoreDay(one.status, one.log)];
    }
    if (options.moves && shown) {
      actions.push(
        ['move', () => screen.update(shown.id, dose(DAYS[pick(2)], shown.notes))],
        ['delete', async () => (await screen.remove(shown.id), deleted.push(shown))],
      );
      if (deleted.length) {
        const one = deleted[pick(deleted.length)];
        actions.push(['undo delete', () => screen.restore(one)]);
      }
    }
    const drawn = options.only && view.logs.length > 0 ? actions.filter(([name]) => options.only!.includes(name)) : actions;
    const [name, act] = drawn[pick(drawn.length)];
    if (!act) continue;

    const before = await onDisk();
    // The focused mix fails as often as not, and mostly at the second of two writes.
    const first = options.only ? 2 : 1 + pick(3);
    const repair = options.failures && pick(options.only ? 2 : 3) === 0 ? breakWrites(first, first + pick(3), pick(2) === 0) : null;
    let refusal: string | null = null;
    try {
      await act();
    } catch (error) {
      refusal = failureMessage(error, 'Nothing was changed.');
    } finally {
      repair?.();
    }
    const after = await onDisk();
    trail.push(`screen ${which} ${name} ${day}${repair ? ' (writes fail)' : ''}: ${refusal ?? 'done'}`);
    const story = () => `seed ${seed}\n${trail.join('\n')}\nbefore ${before.text}\nafter ${after.text}`;

    if (refusal?.includes('Nothing was changed') && after.text !== before.text) throw new Error(`Said nothing changed.\n${story()}`);

    const kept = (record: object, list: object[]) => list.some((other) => textOf(other) === textOf(record));
    const copies = (id: string, { logs }: Snapshot) => logs.filter((log) => log.id === id).length;
    if (refusal?.includes("can't tell")) {
      for (const log of after.logs) if (!kept(log, before.logs)) uncertain.add(textOf(log));
    }
    const changing = shown && (name === 'move' || name === 'edit') ? shown.id : null;
    for (const log of before.logs) {
      // Two copies are an unfinished move. Either screen may finish it, but nothing else may touch them.
      const halfMoved = copies(log.id, before) > 1 && log.id === changing;
      const takenBack = uncertain.has(textOf(log)) && copies(log.id, after) === 0;
      if (!halfMoved && !takenBack && !kept(log, view.logs) && !kept(log, after.logs)) throw new Error(`Changed an unseen dose.\n${story()}`);
    }
    for (const { id } of after.logs) {
      if (copies(id, after) < 2 || copies(id, after) <= copies(id, before)) continue;
      if (!(id === changing && refusal && copies(id, after) === 2)) throw new Error(`Made a second copy.\n${story()}`);
    }
    for (const answer of before.answers) {
      if (!kept(answer, view.routineStatuses) && !kept(answer, after.answers)) throw new Error(`Changed an unseen answer.\n${story()}`);
    }
    if (!options.moves) {
      for (const { id } of setups) {
        for (const on of DAYS) {
          const doses = after.logs.filter((log) => log.setupId === id && log.logDate === on && log.notes !== 'by hand');
          if (doses.length > 1) throw new Error(`Answered one day with two doses.\n${story()}`);
          if (after.answers.filter((status) => status.setupId === id && status.logDate === on).length > 1) {
            throw new Error(`Two answers for one day.\n${story()}`);
          }
        }
      }
    }
  }
}

it.each([
  ['answering and editing', { moves: false, failures: false }],
  ['answering and editing, with failing writes', { moves: false, failures: true }],
  ['everything', { moves: true, failures: false }],
  ['everything, with failing writes', { moves: true, failures: true }],
  ['answering, with failing writes and the app closing', { moves: false, failures: true, closes: true }],
  ['everything, with failing writes and the app closing', { moves: true, failures: true, closes: true }],
  ['deleting, undoing and moving, with failing writes', { moves: true, failures: true, only: ['move', 'delete', 'undo delete'] }],
] as [string, Options][])('%s: holds over generated sequences', async (_name, options) => {
  putRight = 0;
  for (let seed = 1; seed <= 1000; seed += 1) await play(seed, options);
  if (options.closes) expect(putRight).toBeGreaterThan(20);
});
