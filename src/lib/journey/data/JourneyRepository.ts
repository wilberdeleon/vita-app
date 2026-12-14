/**
 * The persistence boundary for Journeys (slice 6.5) — the same all-async swap
 * point every VITA repository is.
 */

import type { HeldListener } from '../../daily/storage';
import type { Journey } from '../model/journeys';

export interface JourneyRepository {
  /**
   * Every usable stored Journey, with at most one active. `[]` on first run —
   * nothing is ever created for the user.
   *
   * `onHeld` is told of stored Journeys that are kept but not returned: ones
   * VITA cannot read, and unfinished ones that another Journey came after.
   * While there are any, an empty list does not mean the user has none.
   */
  getJourneys(onHeld?: HeldListener): Promise<Journey[]>;

  /**
   * Stores new and changed Journeys. **Never deletes one**: a stored Journey
   * missing from `journeys` is kept, because VITA has no way to delete a
   * Journey and so a missing one is a mistake. Rejects, writing nothing,
   * rather than make a completed Journey active or drop extension history.
   *
   * Deleting a Journey will need its own operation.
   */
  saveJourneys(journeys: readonly Journey[]): Promise<void>;
}
