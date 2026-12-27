import { useCallback, useEffect, useRef, useState } from 'react';
import { readPreference, writeJson } from '../daily/storage';
import { useSession } from '../daily/useSession';

/** A value, or a function of the current one — `useState`'s own shape. */
export type PrefsUpdate<T> = T | ((current: T) => T);

export type PersistedPrefs<T> = {
  value: T;
  /** True until the stored value has been read. */
  isLoading: boolean;
  setValue: (next: PrefsUpdate<T>) => void;
};

/**
 * One small persisted UI preference, read once and written as it changes.
 *
 * Shared by Home's two preferences — the widget layout and the Quick Tools
 * order — and by Fuel's two, the section layout and whether setup was waved
 * away. Four records that want identical behaviour; this is that behaviour,
 * written once. It lives here rather than in `src/features/dashboard` for the
 * reason rule 4 exists: **features never import each other**, and Fuel needed
 * what Home already had.
 *
 * ## Why each record keeps its own key
 *
 * `PreferencesRepository.save()` writes the **whole** shared preferences
 * record, and `ThemeProvider` calls it as `save({ themeMode })` — so anything
 * stored alongside would be erased the next time somebody changed their
 * theme. Each of these gets its own key under its own feature's namespace,
 * exactly as Water's display unit stays under `vita:v1:water:prefs`.
 *
 * ## Reads are guarded, writes are fire-and-forget
 *
 * Whatever comes back goes through the caller's `normalize`, so a stale,
 * partial or hand-edited record still produces something renderable. A failed
 * write is deliberately silent: the change already applies for this session,
 * and an alert about a preference that will re-apply on the next tap is more
 * alarming than the loss it describes — the same trade `ThemeProvider`
 * records.
 *
 * ## `setValue` accepts an updater
 *
 * Like `useState`, because Home's drag handler is a stable callback held for
 * the life of a gesture: taking the layout from the render that created it
 * would reorder a list that may already have changed. Reading the current
 * value through a ref keeps the setter's identity stable, which is what let
 * the handler be stable in the first place.
 */
export function usePersistedPrefs<T>(
  key: string,
  normalize: (stored: unknown) => T,
  fallback: T,
): PersistedPrefs<T> {
  const session = useSession();
  const [value, setValueState] = useState<T>(fallback);
  const [isLoading, setLoading] = useState(true);

  // Held in refs so the effect below never re-runs when a caller passes a new
  // function identity; the key is the only thing that identifies the record.
  const normalizeRef = useRef(normalize);
  normalizeRef.current = normalize;

  // Latest value, for resolving updaters without making `setValue` change
  // identity on every render.
  const valueRef = useRef(value);
  valueRef.current = value;
  /** A choice made before the stored value arrives wins over it. */
  const chosen = useRef(false);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const stored = await readPreference(key);
        // `null` means nothing was ever saved — a user who has not customised
        // anything, not an error. They get the fallback.
        if (!cancelled && !chosen.current && stored !== null) setValueState(normalizeRef.current(stored));
      } catch (error) {
        if (__DEV__) console.warn(`[prefs] could not read ${key}`, error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [key]);

  const setValue = useCallback(
    (update: PrefsUpdate<T>) => {
      const next =
        typeof update === 'function' ? (update as (current: T) => T)(valueRef.current) : update;

      // The UI changes immediately and does not wait on storage. A layout that
      // lagged a tap behind a disk write would feel broken.
      chosen.current = true;
      valueRef.current = next;
      setValueState(next);
      void (async () => {
        try {
          await session.write(() => writeJson(key, next));
        } catch (error) {
          if (__DEV__) console.warn(`[prefs] could not save ${key}`, error);
        }
      })();
    },
    [session, key],
  );

  return { value, isLoading, setValue };
}
