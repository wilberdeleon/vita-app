/**
 * Local-day rollover.
 *
 * Someone who logs breakfast, backgrounds the app, and comes back the next
 * morning must not be shown yesterday's totals under "Today", and neither must
 * someone who has it open at midnight or lands in another time zone. React
 * Native gives no day-change event, so VITA looks for itself.
 *
 * Written inside `NutritionProvider` in Sprint 2 and promoted here in slice
 * 3.1 with its semantics intact, because Water and Peptides need exactly the
 * same behavior and a second copy would be a second thing to get subtly
 * wrong. `NutritionProvider` now consumes this hook rather than its own copy.
 *
 * Both state reads are functions, not values. The clock is started once
 * and would otherwise close over the day and the follow-flag as they were at
 * registration time — reading them at event time is what makes the check
 * correct hours later.
 */

import { useCallback, useEffect, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { todayLogDate, type LogDate } from './dates';

export type DayRolloverOptions = {
  /** The day currently on screen. Read at each look. */
  getCurrentDate: () => LogDate;
  /**
   * False once the user has deliberately navigated to a day other than today.
   * Someone reviewing last Tuesday should stay on last Tuesday.
   */
  getIsFollowingToday: () => boolean;
  /** Called only when following today and the day changed. */
  onRollover: (today: LogDate) => void;
};

/** Often enough to notice a new time zone as well. */
const LOOK_EVERY_MS = 60_000;

/** Calls `look` when the app becomes active, at midnight, and every minute while it is open. */
function useClock(look: () => void): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      const now = new Date();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      timer = setTimeout(() => {
        look();
        wait();
      }, Math.max(1, Math.min(LOOK_EVERY_MS, midnight - now.getTime())));
    };
    wait();
    const subscription = AppState.addEventListener('change', (status: AppStateStatus) => {
      if (status === 'active') look();
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, [look]);
}

export function useDayRollover({ getCurrentDate, getIsFollowingToday, onRollover }: DayRolloverOptions): void {
  useClock(
    useCallback(() => {
      if (!getIsFollowingToday()) return;
      const today = todayLogDate();
      if (today !== getCurrentDate()) onRollover(today);
    }, [getCurrentDate, getIsFollowingToday, onRollover]),
  );
}

/** Today, for a screen that shows it and has no provider that follows it. */
export function useToday(): LogDate {
  const [today, setToday] = useState(todayLogDate);
  useClock(useCallback(() => setToday(todayLogDate()), []));
  return today;
}
