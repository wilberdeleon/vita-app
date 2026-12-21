/**
 * Progress-photo state (slice 6.6) — inside `JourneyProvider`, because every
 * change is checked against the Journey it belongs to.
 *
 * ## Saving keeps file and record consistent
 *
 * 1. The Journey must exist and be **active**; the moment must be on or
 *    after its start and not in the future.
 * 2. The picked/captured image is **copied** into VITA's own folder. If that
 *    fails, nothing is recorded.
 * 3. The record is written. If that fails, the copy is deleted again. A copy
 *    that will not go is reported, and tried again at the next change or load.
 *
 * A picker's temporary URI is never stored — only the owned copy's relative
 * path. The source (camera temp file or Photo Library asset) is never
 * modified or deleted.
 *
 * ## Deleting
 *
 * **The image goes first, then its record.** A private photo must never be
 * called deleted while it is still on the phone, and a file with no record
 * would be one nobody could find to delete. So if the file will not go,
 * nothing changes and the photo is still there to try again; if it is the
 * record that stays, the image is already gone and a retry clears the rest.
 *
 * After the app closes, a copy left by step 3 is a file in VITA's own photo
 * folder that no record names, which is how Phase 2 will find it.
 *
 * Completed Journeys are read-only: add, re-date and delete all refuse them.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { RefusedError, SaveFailedError, createSafeList, failureMessage, rememberForSession } from '../../daily/safeList';
import { RecordConflictError } from '../../daily/storage';
import { isRecord } from '../../daily/guards';
import { JOURNEY_RECORDS } from '../data/keys';
import { useJourneys } from '../state/JourneyProvider';
import { documentPhotoFileStore, type PhotoFileStore } from './fileStore';
import { isValidPhotoTime, newProgressPhoto, photoExtension, photosForJourney, type ProgressPhoto } from './model';
import { asyncStoragePhotoRepository, type PhotoRepository } from './repository';

export type AddPhotoInput = {
  journeyId: string;
  /** The picker's temporary URI. Copied, never stored. */
  sourceUri: string;
  mimeType?: string | null;
  takenAt: Date;
};

export type PhotosContextValue = {
  status: 'loading' | 'ready';
  /** One Journey's photos, newest first. The only way consumers read photos. */
  photosFor: (journeyId: string) => ProgressPhoto[];
  /** Renderable URI for a stored photo. */
  uriFor: (photo: ProgressPhoto) => string;
  error: string | null;
  /** The photo records could not be read. Not the same as having no photos. */
  loadFailed: boolean;
  /** Some stored photo records are kept but not shown. */
  someHeld: boolean;
  /** Why the last change did not go through, in words for the person. */
  lastFailure: () => string | null;
  reload: () => Promise<void>;
  addPhoto: (input: AddPhotoInput) => Promise<ProgressPhoto | null>;
  /** Re-dates one photo. Its Journey never changes. */
  updateTakenAt: (id: string, takenAt: Date) => Promise<boolean>;
  /** `true` only when both the image file and its record are gone. */
  removePhoto: (id: string) => Promise<boolean>;
};

const PhotosContext = createContext<PhotosContextValue | null>(null);

type Props = PropsWithChildren<{
  repository?: PhotoRepository;
  files?: PhotoFileStore;
}>;

function stillThere(photos: readonly ProgressPhoto[], id: string): ProgressPhoto {
  const photo = photos.find((candidate) => candidate.id === id);
  if (!photo) throw new RefusedError('That photo is no longer there. Nothing was changed.');
  return photo;
}

/**
 * Owned copies whose photo was never saved and that could not be deleted yet,
 * by the place they are in. Shared by the whole app, so mounting the provider
 * again does not forget a private image.
 */
let leftoverFiles = new WeakMap<PhotoFileStore, Set<string>>();
rememberForSession(() => (leftoverFiles = new WeakMap()));
function leftoversIn(files: PhotoFileStore): Set<string> {
  const known = leftoverFiles.get(files) ?? new Set<string>();
  leftoverFiles.set(files, known);
  return known;
}

export function PhotosProvider({ children, repository = asyncStoragePhotoRepository, files = documentPhotoFileStore }: Props) {
  const { findStoredJourney } = useJourneys();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [photos, setPhotos] = useState<ProgressPhoto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [someHeld, setSomeHeld] = useState(false);
  const list = useMemo(() => createSafeList(JOURNEY_RECORDS, repository.getPhotos, repository.savePhotos), [repository]);
  const mounted = useRef(true);
  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);
  const leftovers = leftoversIn(files);

  const show = useCallback(() => {
    const known = list.peek();
    if (known === null || !mounted.current) return;
    setPhotos(known);
    setSomeHeld(list.held().length > 0);
    setLoadFailed(false);
  }, [list]);

  const clearLeftovers = useCallback(async () => {
    for (const file of leftovers) {
      try {
        await files.remove(file);
        leftovers.delete(file);
      } catch {
        // Still there; the next change or load tries again.
      }
    }
  }, [files, leftovers]);

  const reload = useCallback(async () => {
    setStatus('loading');
    try {
      await list.load();
      if (!mounted.current) return;
      show();
      setError(null);
      void clearLeftovers();
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your progress photos.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list, show, clearLeftovers]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const explain = useCallback((message: string) => {
    failure.current = message;
    setError(message);
  }, []);

  /** Stores a change; throws if it was not stored. */
  const commit = useCallback(
    async (change: (current: ProgressPhoto[]) => Promise<ProgressPhoto[]>) => {
      try {
        await list.update(change);
        setError(null);
      } finally {
        show();
      }
      void clearLeftovers();
    },
    [list, show, clearLeftovers],
  );

  /** The photo's Journey as stored now. Throws unless it is active. */
  const activeJourney = useCallback(
    async (id: string) => {
      const journey = await findStoredJourney(id);
      if (journey?.status !== 'active') throw new RefusedError('That Journey is not active. Nothing was changed.');
      return journey;
    },
    [findStoredJourney],
  );

  const addPhoto = useCallback(
    async ({ journeyId, sourceUri, mimeType, takenAt }: AddPhotoInput) => {
      const photo = newProgressPhoto({ journeyId, takenAt, extension: photoExtension(sourceUri, mimeType) });
      let copied = false;
      try {
        await commit(async (current) => {
          const journey = await activeJourney(journeyId);
          if (!isValidPhotoTime(takenAt, journey)) throw new RefusedError("That date doesn't fit this Journey. Nothing was saved.");
          // Copied only now, once the records it belongs with are known.
          copied = true;
          await files.copyIn(sourceUri, photo.file);
          return [...current, photo];
        });
        return photo;
      } catch (error) {
        const stored = list.peek();
        const mayBeSaved = error instanceof SaveFailedError && (!stored || stored.some((other) => other.id === photo.id));
        if (!copied || mayBeSaved) {
          explain(failureMessage(error, "We couldn't save that photo. Nothing was saved."));
          return null;
        }
        try {
          await files.remove(photo.file);
          explain("We couldn't save that photo. Nothing was saved.");
        } catch {
          leftovers.add(photo.file);
          explain("We couldn't save that photo, and a copy of it is still inside VITA. VITA will keep trying to delete the copy while it is open.");
        }
        return null;
      }
    },
    [files, leftovers, list, commit, activeJourney, explain],
  );

  const updateTakenAt = useCallback(
    async (id: string, takenAt: Date) => {
      try {
        await commit(async (current) => {
          const photo = stillThere(current, id);
          if (!isValidPhotoTime(takenAt, await activeJourney(photo.journeyId))) {
            throw new RefusedError("That date doesn't fit this Journey. Nothing was changed.");
          }
          return current.map((candidate) => (candidate.id === id ? { ...candidate, takenAt: takenAt.toISOString() } : candidate));
        });
        return true;
      } catch (error) {
        explain(failureMessage(error, "We couldn't save that photo change. Nothing was changed."));
        return false;
      }
    },
    [commit, activeJourney, explain],
  );

  const removePhoto = useCallback(
    async (id: string) => {
      let imageGone = false;
      try {
        await commit(async (current) => {
          const photo = stillThere(current, id);
          await activeJourney(photo.journeyId);
          // Another record may be the same photo, or mean this same file.
          const others = [...list.held(), ...current.filter((candidate) => candidate.id !== id)];
          if (others.some((other) => isRecord(other) && (other.id === id || other.file === photo.file))) {
            throw new RecordConflictError('photos');
          }
          try {
            await files.remove(photo.file);
          } catch {
            throw new RefusedError("The photo couldn't be deleted. It is still in VITA; nothing was removed.");
          }
          imageGone = true;
          return current.filter((candidate) => candidate.id !== id);
        });
        return true;
      } catch (error) {
        explain(
          imageGone
            ? "The image was deleted, but its place in this Journey couldn't be cleared. You can try deleting it again."
            : failureMessage(error, "The photo couldn't be deleted. It is still in VITA; nothing was removed."),
        );
        return false;
      }
    },
    [files, list, commit, activeJourney, explain],
  );

  const value = useMemo<PhotosContextValue>(
    () => ({
      status,
      photosFor: (journeyId: string) => photosForJourney(photos, journeyId),
      uriFor: (photo: ProgressPhoto) => files.uriFor(photo.file),
      error,
      loadFailed,
      someHeld,
      lastFailure,
      reload,
      addPhoto,
      updateTakenAt,
      removePhoto,
    }),
    [status, photos, files, error, loadFailed, someHeld, lastFailure, reload, addPhoto, updateTakenAt, removePhoto],
  );

  return <PhotosContext.Provider value={value}>{children}</PhotosContext.Provider>;
}

export function usePhotos(): PhotosContextValue {
  const context = useContext(PhotosContext);
  if (!context) throw new Error('usePhotos must be used inside a PhotosProvider (mounted in src/app/_layout.tsx).');
  return context;
}
