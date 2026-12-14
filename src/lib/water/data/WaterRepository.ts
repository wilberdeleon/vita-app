/**
 * The persistence boundary for Water.
 *
 * AsyncStorage is the only implementation; tests inject their own. Nothing
 * above this interface knows where the data lives.
 */

import type { LogDate } from '../../daily/dates';
import type { DayProblemListener } from '../../daily/dayStore';
import type { HeldListener } from '../../daily/storage';
import type { WaterEntry, WaterGoal, WaterPreferences } from '../model/types';

export interface WaterRepository {
  /** One day's drinks. `[]` for a day that was never written. */
  getEntries(logDate: LogDate, onHeld?: HeldListener): Promise<WaterEntry[]>;

  /** Replaces the day wholesale. Callers pass the full post-mutation array. */
  saveEntries(logDate: LogDate, entries: WaterEntry[]): Promise<void>;

  /**
   * `null` when the user has never set a goal — which is a real state with
   * its own UI, not a signal to substitute a default. VITA does not invent a
   * hydration recommendation.
   */
  getGoal(): Promise<WaterGoal | null>;

  saveGoal(goal: WaterGoal): Promise<void>;

  /** `null` before the user has expressed a preference; callers apply the default. */
  getPreferences(): Promise<WaterPreferences | null>;

  savePreferences(preferences: WaterPreferences): Promise<void>;

  /**
   * The most recent written days, newest first — what a short history view
   * needs, deliberately not a full history API. One storage key per day is
   * what makes it cheap.
   *
   * Present now because the day store already provides it and the repository
   * interface is the thing later slices code against; slice 3.4's 7-day view
   * is its first consumer.
   */
  getRecentDays(
    maxDays: number,
    onProblem?: DayProblemListener,
  ): Promise<{ logDate: LogDate; entries: WaterEntry[] }[]>;
}
