/**
 * AsyncStorage implementation of `FoodLogRepository`.
 *
 * Everything read back is validated before use. Persisted JSON is only as
 * trustworthy as the last write — a half-finished write, a hand-edited dev
 * build, or data from an older entry shape would otherwise surface as
 * `NaN` calories propagating silently into the day's totals. A malformed
 * record is dropped rather than repaired, because a guessed value in a food
 * log is worse than a missing one. Left-out records stay on disk.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { isValidLogDate, type LogDate } from '../../daily/dates';
import { UnreadableDataError, readJson, readRecords, saveRecords, sortWith } from '../../daily/storage';
import { canPersistDefinition, type FavoriteFood } from '../model/favorites';
import {
  MEAL_SLOTS,
  OPTIONAL_NUTRIENTS,
  type FoodEntry,
  type MealSlot,
  type NutritionFacts,
  GOAL_FIELDS,
  hasAnyGoal,
  type NutritionTargets,
  type ServingOption,
  type VitaFood,
} from '../model/types';
import type { NutritionRepository } from './FoodLogRepository';
import { FOOD_LOG_KEY_PREFIX, StorageKeys } from './keys';

/* ── validation ─────────────────────────────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rejects NaN and Infinity, which `typeof === 'number'` alone lets through. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * A stored image reference is only trusted if it is an http(s) URL.
 *
 * Persisted JSON is as trustworthy as the last write, and an image field is
 * the one value here that gets handed straight to a network-loading view.
 * Restricting the scheme keeps a corrupted or hand-edited record from
 * turning into a `file:`/`data:` reference the renderer would try to honor.
 */
function isImageUrl(value: unknown): value is string {
  return isNonEmptyString(value) && (value.startsWith('https://') || value.startsWith('http://'));
}

function parseNutrition(value: unknown): NutritionFacts | null {
  if (!isRecord(value)) return null;
  if (
    !isFiniteNumber(value.calories) ||
    !isFiniteNumber(value.protein) ||
    !isFiniteNumber(value.carbs) ||
    !isFiniteNumber(value.fat)
  ) {
    return null;
  }

  const nutrition: NutritionFacts = {
    calories: value.calories,
    protein: value.protein,
    carbs: value.carbs,
    fat: value.fat,
  };

  // Optional nutrients survive only if they're valid numbers; a corrupted
  // one is dropped rather than zeroed, preserving "unknown" as distinct
  // from "none".
  for (const key of OPTIONAL_NUTRIENTS) {
    const optional = value[key];
    if (isFiniteNumber(optional)) nutrition[key] = optional;
  }

  return nutrition;
}

function isMealSlot(value: unknown): value is MealSlot {
  return typeof value === 'string' && (MEAL_SLOTS as readonly string[]).includes(value);
}

function parseEntry(value: unknown): FoodEntry | null {
  if (!isRecord(value)) return null;

  const { id, logDate, loggedAt, meal, foodRef, name, brand, serving } = value;

  if (!isNonEmptyString(id) || !isValidLogDate(logDate) || !isNonEmptyString(loggedAt)) return null;
  if (!isMealSlot(meal) || !isNonEmptyString(name)) return null;

  if (!isRecord(foodRef) || !isNonEmptyString(foodRef.source) || !isNonEmptyString(foodRef.vitaFoodId)) {
    return null;
  }

  if (!isRecord(serving) || !isNonEmptyString(serving.label) || !isFiniteNumber(serving.quantity)) return null;
  if (!isNonEmptyString(serving.unit)) return null;

  const nutrition = parseNutrition(value.nutrition);
  if (!nutrition) return null;

  return {
    id,
    logDate,
    loggedAt,
    meal,
    foodRef: {
      source: foodRef.source as FoodEntry['foodRef']['source'],
      sourceId: typeof foodRef.sourceId === 'string' ? foodRef.sourceId : '',
      vitaFoodId: foodRef.vitaFoodId,
    },
    name,
    ...(isNonEmptyString(brand) ? { brand } : {}),
    ...(isImageUrl(value.imageUrl) ? { imageUrl: value.imageUrl } : {}),
    serving: {
      label: serving.label,
      quantity: serving.quantity,
      unit: serving.unit,
      ...(isFiniteNumber(serving.gramWeight) ? { gramWeight: serving.gramWeight } : {}),
    },
    nutrition,
  };
}

function parseServing(value: unknown): ServingOption | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.label) || !isFiniteNumber(value.quantity) || !isNonEmptyString(value.unit)) {
    return null;
  }
  const nutrition = parseNutrition(value.nutrition);
  if (!nutrition) return null;

  return {
    label: value.label,
    quantity: value.quantity,
    unit: value.unit,
    ...(isFiniteNumber(value.gramWeight) ? { gramWeight: value.gramWeight } : {}),
    nutrition,
  };
}

function parseCustomFoodShape(value: unknown, source: VitaFood['source']): VitaFood | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.vitaId) || !isNonEmptyString(value.sourceId) || !isNonEmptyString(value.name)) {
    return null;
  }
  if (!Array.isArray(value.servings)) return null;

  const servings: ServingOption[] = [];
  for (const candidate of value.servings) {
    const serving = parseServing(candidate);
    if (serving) servings.push(serving);
  }
  // A food with no usable serving cannot be logged, so it is not a food.
  if (servings.length === 0) return null;

  const defaultIndex = isFiniteNumber(value.defaultServingIndex) ? value.defaultServingIndex : 0;

  /**
   * Every field of `VitaFood` that the app can still use must be listed
   * here. This function is the *only* way a stored food comes back, so a
   * field omitted below is a field silently deleted on read — which is
   * exactly what happened to `imageUrl`: favorites were written with the
   * product image and reconstructed without it, so favoriting a food (or
   * relaunching) replaced its real photo with a generic glyph. `restaurant`
   * and `dataQuality` were being lost the same way.
   */
  return {
    vitaId: value.vitaId,
    source,
    sourceId: value.sourceId,
    name: value.name,
    ...(isNonEmptyString(value.brand) ? { brand: value.brand } : {}),
    ...(isNonEmptyString(value.restaurant) ? { restaurant: value.restaurant } : {}),
    ...(isNonEmptyString(value.barcode) ? { barcode: value.barcode } : {}),
    ...(isImageUrl(value.imageUrl) ? { imageUrl: value.imageUrl } : {}),
    servings,
    defaultServingIndex: defaultIndex >= 0 && defaultIndex < servings.length ? defaultIndex : 0,
    isCustom: source === 'vita-custom',
    ...(isFiniteNumber(value.dataQuality) ? { dataQuality: value.dataQuality } : {}),
    fetchedAt: isNonEmptyString(value.fetchedAt) ? value.fetchedAt : new Date(0).toISOString(),
  };
}

function parseFavorite(value: unknown): FavoriteFood | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.vitaId) || !isNonEmptyString(value.source)) return null;

  const source = value.source as FavoriteFood['source'];
  const food = parseCustomFoodShape(value.food, source);

  return {
    vitaId: value.vitaId,
    source,
    favoritedAt: isNonEmptyString(value.favoritedAt) ? value.favoritedAt : new Date(0).toISOString(),
    // A stored definition is dropped on read if its source is no longer
    // one we may retain, so a terms change takes effect without a migration.
    ...(food && canPersistDefinition(source) ? { food } : {}),
  };
}

/**
 * Goals as the user authored them — **any subset, or none**.
 *
 * Until slice 5.6A this demanded all four macros and returned `null` if any
 * was missing, so a calories-only goal was unreadable and the provider
 * substituted invented figures above it. Now each field is read
 * independently: a record with a calorie goal and no macro goals round-trips
 * as exactly that.
 *
 * Only positive finite numbers are accepted. A zero or negative goal is not
 * a goal, and nothing here judges the *size* of one — there is no range
 * check, because "2,000 is healthier than 5,000" is a nutrition
 * recommendation and VITA makes none.
 */
function parseTargets(value: unknown): NutritionTargets | null {
  if (!isRecord(value)) return null;

  const targets: NutritionTargets = {};
  for (const field of GOAL_FIELDS) {
    const candidate = value[field];
    if (isFiniteNumber(candidate) && candidate > 0) targets[field] = candidate;
  }

  // An empty record is indistinguishable from never having set one.
  return hasAnyGoal(targets) ? targets : null;
}

/* ── storage helpers ────────────────────────────────────────────────── */

const sortFoodDay = (logDate: LogDate) =>
  sortWith((value) => {
    const entry = parseEntry(value);
    // An entry whose logDate contradicts its key belongs to another day;
    // counting it here would double-count it once that day is opened.
    return entry?.logDate === logDate ? entry : null;
  });
const sortCustomFoods = sortWith((value) => parseCustomFoodShape(value, 'vita-custom'));
const sortFavorites = sortWith(parseFavorite);

/* ── implementation ─────────────────────────────────────────────────── */

export const asyncStorageNutritionRepository: NutritionRepository = {
  getEntries(logDate) {
    return readRecords(StorageKeys.foodLog(logDate), sortFoodDay(logDate));
  },

  saveEntries(logDate, entries) {
    return saveRecords(StorageKeys.foodLog(logDate), entries, sortFoodDay(logDate));
  },

  async getTargets(): Promise<NutritionTargets | null> {
    return parseTargets(await readJson(StorageKeys.targets));
  },

  async saveTargets(targets: NutritionTargets | null): Promise<void> {
    // Clearing removes the key, so "no goal" reloads as no goal rather than
    // as an empty record that later code might treat as configured.
    if (!hasAnyGoal(targets)) {
      await AsyncStorage.removeItem(StorageKeys.targets);
      return;
    }
    await AsyncStorage.setItem(StorageKeys.targets, JSON.stringify(targets));
  },

  getCustomFoods() {
    return readRecords(StorageKeys.myFoods, sortCustomFoods);
  },

  /**
   * Reads the most recent days' logs, newest first.
   *
   * Keys are enumerated and sorted rather than walking backwards from today
   * date by date: gaps are normal (a user doesn't log every day), and
   * scanning dates would read nothing on every skipped one. A day that cannot
   * be read is skipped: this only feeds suggestions.
   */
  async getRecentEntries(maxDays: number): Promise<FoodEntry[]> {
    const keys = await AsyncStorage.getAllKeys();
    const logDates = keys
      .filter((key) => key.startsWith(FOOD_LOG_KEY_PREFIX))
      .map((key) => key.slice(FOOD_LOG_KEY_PREFIX.length))
      .filter(isValidLogDate)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, maxDays);

    const days = await Promise.all(
      logDates.map((logDate) =>
        this.getEntries(logDate).catch((error: unknown) => {
          if (error instanceof UnreadableDataError) return [];
          throw error;
        }),
      ),
    );

    return days
      .flat()
      .sort((a, b) => b.loggedAt.localeCompare(a.loggedAt));
  },

  getFavorites() {
    return readRecords(StorageKeys.favorites, sortFavorites);
  },

  saveFavorites(favorites) {
    return saveRecords(StorageKeys.favorites, favorites, sortFavorites);
  },

  saveCustomFoods(foods) {
    return saveRecords(StorageKeys.myFoods, foods, sortCustomFoods);
  },
};
