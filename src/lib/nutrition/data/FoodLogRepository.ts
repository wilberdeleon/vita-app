/**
 * The persistence boundary for nutrition. AsyncStorage is the only
 * implementation; tests inject their own. Nothing above this interface knows
 * where the data lives.
 */

import type { LogDate } from '../../daily/dates';
import type { HeldListener } from '../../daily/storage';
import type { FavoriteFood } from '../model/favorites';
import type { FoodEntry, NutritionTargets, VitaFood } from '../model/types';

export interface FoodLogRepository {
  /** Entries for one day. Returns `[]` for a day that was never written. */
  getEntries(logDate: LogDate, onHeld?: HeldListener): Promise<FoodEntry[]>;

  /** Replaces the day wholesale. Callers pass the full post-mutation array. */
  saveEntries(logDate: LogDate, entries: FoodEntry[]): Promise<void>;

  /**
   * `null` when the user has never set goals — a first-class state, not a
   * cue to substitute defaults. Slice 5.6A removed the synthetic figures
   * that were being applied above this layer.
   */
  getTargets(): Promise<NutritionTargets | null>;

  /** `null` clears them, restoring *no goal* rather than any default. */
  saveTargets(targets: NutritionTargets | null): Promise<void>;

  /**
   * Entries across recent days, newest first — the minimal history read
   * Recents needs, deliberately not a full history API. One storage key per
   * day is what makes this cheap: only the most recent days are read.
   */
  getRecentEntries(maxDays: number): Promise<FoodEntry[]>;
}

/**
 * The user's own foods ("My Foods").
 *
 * Separate from the log on purpose: a custom food is a *definition*, the
 * log is a record of eating it. Logging the same custom breakfast every
 * day creates one food and many entries — never a duplicate food per log,
 * which is what makes it reusable instead of accumulating clutter.
 */
export interface CustomFoodRepository {
  getCustomFoods(onHeld?: HeldListener): Promise<VitaFood[]>;
  /** Replaces the whole collection. Callers pass the full post-mutation array. */
  saveCustomFoods(foods: VitaFood[]): Promise<void>;
}

/** What `NutritionProvider` needs. One implementation satisfies all of it. */
export interface NutritionRepository extends FoodLogRepository, CustomFoodRepository, FavoritesRepository {}

/** Persisted favorites, keyed by normalized food identity. */
export interface FavoritesRepository {
  getFavorites(onHeld?: HeldListener): Promise<FavoriteFood[]>;
  saveFavorites(favorites: FavoriteFood[]): Promise<void>;
}
