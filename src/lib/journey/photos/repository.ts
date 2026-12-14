/**
 * Progress-photo metadata at `vita:v1:journey:photos` (6.6). Image bytes are
 * never stored here — only the facts and the owned file path.
 *
 * Validated on read like every VITA store: a malformed record is left out,
 * never repaired, and stays on disk.
 */

import { isNonEmptyString, isRecord } from '../../daily/guards';
import { readRecords, saveRecords, type HeldListener, type RecordRules } from '../../daily/storage';
import { JourneyKeys } from '../data/keys';
import { PHOTO_FILE_PATTERN, type ProgressPhoto } from './model';

export interface PhotoRepository {
  getPhotos(onHeld?: HeldListener): Promise<ProgressPhoto[]>;
  savePhotos(photos: readonly ProgressPhoto[]): Promise<void>;
}

export function parsePhoto(value: unknown): ProgressPhoto | null {
  if (!isRecord(value)) return null;
  const { id, journeyId, file, takenAt, createdAt } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(journeyId)) return null;
  if (!isNonEmptyString(file) || !PHOTO_FILE_PATTERN.test(file) || !file.startsWith(`${journeyId}/`)) return null;
  if (!isNonEmptyString(takenAt) || Number.isNaN(Date.parse(takenAt))) return null;
  if (!isNonEmptyString(createdAt) || Number.isNaN(Date.parse(createdAt))) return null;
  return { id, journeyId, file, takenAt, createdAt };
}

const RULES: RecordRules<ProgressPhoto> = { parse: parsePhoto };

export const asyncStoragePhotoRepository: PhotoRepository = {
  getPhotos: (onHeld) => readRecords(JourneyKeys.photos, RULES, onHeld),
  savePhotos: (photos) => saveRecords(JourneyKeys.photos, photos, RULES),
};
