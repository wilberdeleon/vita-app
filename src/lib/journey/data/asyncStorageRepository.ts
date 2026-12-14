/**
 * AsyncStorage implementation of `WeightRepository`.
 *
 * Validated on read, on the principle every VITA store holds: a malformed
 * record is left out, never repaired. A guessed weight in someone's history
 * is worse than a missing one, and invisible. Left-out records stay on disk,
 * and a history that cannot be read at all rejects rather than reading as
 * empty — see `lib/daily/storage.ts`.
 */

import { isNonEmptyString, isRecord } from '../../daily/guards';
import { readPreference, readRecords, saveRecords, writeJson, type RecordRules } from '../../daily/storage';
import { sortNewestFirst } from '../model/entries';
import type { WeightEntry, WeightPreferences } from '../model/types';
import { isValidWeight, isWeightUnit } from '../model/units';
import type { WeightRepository } from './WeightRepository';
import { JourneyKeys } from './keys';

/** A stored weigh-in survives only if every field is usable. Unknown fields are not read, but stay on disk. */
export function parseWeightEntry(value: unknown): WeightEntry | null {
  if (!isRecord(value)) return null;
  const { id, loggedAt, weightKg, enteredUnit, journeyId } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(loggedAt)) return null;
  if (Number.isNaN(Date.parse(loggedAt))) return null;
  if (!isValidWeight(weightKg) || !isWeightUnit(enteredUnit)) return null;
  // Absent = a legacy 6.4 entry, kept as it is. Present but not a usable id
  // is a shape VITA never wrote.
  if (journeyId !== undefined && !isNonEmptyString(journeyId)) return null;
  return { id, loggedAt, weightKg, enteredUnit, ...(journeyId ? { journeyId } : {}) };
}

function parsePreferences(value: unknown): WeightPreferences | null {
  if (!isRecord(value) || !isWeightUnit(value.unit)) return null;
  return { unit: value.unit };
}

const RULES: RecordRules<WeightEntry> = { parse: parseWeightEntry };

export const asyncStorageWeightRepository: WeightRepository = {
  async getEntries(onHeld) {
    return sortNewestFirst(await readRecords(JourneyKeys.weight, RULES, onHeld));
  },

  saveEntries: (entries) => saveRecords(JourneyKeys.weight, entries, RULES),

  async getPreferences() {
    return parsePreferences(await readPreference(JourneyKeys.preferences));
  },

  async savePreferences(preferences) {
    await writeJson(JourneyKeys.preferences, preferences);
  },
};
