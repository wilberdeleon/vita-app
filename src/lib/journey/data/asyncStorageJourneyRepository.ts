/**
 * AsyncStorage implementation of `JourneyRepository`.
 *
 * Validated on read like every VITA store: a malformed Journey is left out,
 * never repaired, and kept on disk. A collection that cannot be read at all
 * rejects — it is never reported as "no Journey yet".
 *
 * **One active Journey.** A new one can only be started once the last has
 * finished, so an unfinished Journey that another came after is a
 * contradiction, however it got there. It is held: kept on disk, reported,
 * and never active — including after the newer one finishes, which is why
 * this is decided by comparing with *every* Journey and not only active ones.
 */

import { isValidLogDate } from '../../daily/dates';
import { isNonEmptyString, isRecord } from '../../daily/guards';
import { readRecords, saveRecords, type RecordRules } from '../../daily/storage';
import { JOURNEY_NAME_MAX, journeyExtensions, type Journey, type JourneyExtension } from '../model/journeys';
import type { JourneyRepository } from './JourneyRepository';
import { JourneyKeys } from './keys';

/** One stored extension, or `null` if it is not a shape VITA writes. */
export function parseExtension(value: unknown): JourneyExtension | null {
  if (!isRecord(value)) return null;
  const { id, extendedAt, previousPlannedEndDate, newPlannedEndDate } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(extendedAt) || Number.isNaN(Date.parse(extendedAt))) return null;
  if (!isValidLogDate(previousPlannedEndDate) || !isValidLogDate(newPlannedEndDate)) return null;
  if (newPlannedEndDate <= previousPlannedEndDate) return null;
  return { id, extendedAt, previousPlannedEndDate, newPlannedEndDate };
}

/**
 * Extension history (6.7 correction). Missing → none (every Journey written
 * before the field existed). A malformed entry is left out on its own — never
 * repaired, never invented — so one bad history entry cannot cost the user
 * their whole Journey, and it stays on disk. A non-array value is treated as
 * no history.
 */
function parseExtensions(value: unknown): JourneyExtension[] {
  if (!Array.isArray(value)) return [];
  return value.map(parseExtension).filter((extension): extension is JourneyExtension => extension !== null);
}

export function parseJourney(value: unknown): Journey | null {
  if (!isRecord(value)) return null;
  const { id, name, startDate, plannedEndDate, status, createdAt, completedAt } = value;
  const extensions = parseExtensions(value.extensions);
  const history = extensions.length ? { extensions } : {};
  if (!isNonEmptyString(id) || !isNonEmptyString(name) || name.trim() !== name || name.length > JOURNEY_NAME_MAX) return null;
  if (!isValidLogDate(startDate) || !isValidLogDate(plannedEndDate) || plannedEndDate < startDate) return null;
  if (!isNonEmptyString(createdAt) || Number.isNaN(Date.parse(createdAt))) return null;
  if (status === 'active') {
    if (completedAt !== undefined) return null;
    return { id, name, startDate, plannedEndDate, status, createdAt, ...history };
  }
  if (status === 'completed') {
    if (!isNonEmptyString(completedAt) || Number.isNaN(Date.parse(completedAt))) return null;
    return { id, name, startDate, plannedEndDate, status, createdAt, completedAt, ...history };
  }
  return null;
}

const startedAt = (journey: Journey) => Date.parse(journey.createdAt);

const RULES: RecordRules<Journey> = {
  parse: parseJourney,
  alsoHold: (journeys) =>
    journeys.filter(
      (journey) =>
        journey.status === 'active' &&
        journeys.some(
          (other) =>
            startedAt(other) > startedAt(journey) ||
            // Two unfinished ones from the same instant: neither is clearly the one.
            (other !== journey && other.status === 'active' && startedAt(other) === startedAt(journey)),
        ),
    ),
};

export const asyncStorageJourneyRepository: JourneyRepository = {
  getJourneys: (onHeld) => readRecords(JourneyKeys.journeys, RULES, onHeld),

  async saveJourneys(journeys) {
    const stored = await readRecords(JourneyKeys.journeys, RULES);
    const missing = stored.filter((journey) => !journeys.some((saving) => saving.id === journey.id));
    for (const was of stored) {
      const saving = journeys.find((journey) => journey.id === was.id);
      if (!saving) continue;
      const kept = new Set(journeyExtensions(saving).map((extension) => extension.id));
      const reopened = was.status === 'completed' && saving.status !== 'completed';
      if (reopened || journeyExtensions(was).some((extension) => !kept.has(extension.id))) {
        throw new Error('saveJourneys: an out-of-date Journey would replace a newer one');
      }
    }
    await saveRecords(JourneyKeys.journeys, [...journeys, ...missing], RULES);
  },
};
