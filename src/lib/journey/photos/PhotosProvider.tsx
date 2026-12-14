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
 * 3. The record is written. If that fails, the copy is deleted again, so no
 *    orphan file is left behind.
 *
 * A picker's temporary URI is never stored — only the owned copy's relative
 * path. The source (camera temp file or Photo Library asset) is never
 * modified or deleted.
 *
 * ## Deleting
 *
 * The record goes first (so nothing ever shows a photo whose file is gone),
 * then the owned file. A file that fails to delete is unreachable — no record
 * points at it.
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
import { createSafeList } from '../../daily/safeList';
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
  reload: () => Promise<void>;
  addPhoto: (input: AddPhotoInput) => Promise<ProgressPhoto | null>;
  /** Re-dates one photo. Its Journey never changes. */
  updateTakenAt: (id: string, takenAt: Date) => Promise<boolean>;
  removePhoto: (id: string) => Promise<boolean>;
};

const PhotosContext = createContext<PhotosContextValue | null>(null);

type Props = PropsWithChildren<{
  repository?: PhotoRepository;
  files?: PhotoFileStore;
}>;

export function PhotosProvider({ children, repository = asyncStoragePhotoRepository, files = documentPhotoFileStore }: Props) {
  const journeys = useJourneys();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [photos, setPhotos] = useState<ProgressPhoto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const list = useMemo(() => createSafeList(repository.getPhotos, repository.savePhotos), [repository]);
  const mounted = useRef(true);
  const journeysRef = useRef(journeys.journeys);
  journeysRef.current = journeys.journeys;

  const reload = useCallback(async () => {
    setStatus('loading');
    try {
      await list.load();
      if (!mounted.current) return;
      setPhotos(list.peek() ?? []);
      setLoadFailed(false);
      setError(null);
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your progress photos.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const commit = useCallback(
    async (change: (current: ProgressPhoto[]) => ProgressPhoto[] | null) => {
      try {
        const next = await list.update(change);
        if (next === null) return false;
        setPhotos(next);
        setLoadFailed(false);
        setError(null);
        return true;
      } catch {
        setError("We couldn't save that photo change.");
        return false;
      }
    },
    [list],
  );

  const activeJourney = (id: string) =>
    journeysRef.current.find((journey) => journey.id === id && journey.status === 'active') ?? null;

  const addPhoto = useCallback(
    async ({ journeyId, sourceUri, mimeType, takenAt }: AddPhotoInput) => {
      const journey = activeJourney(journeyId);
      if (!journey || !isValidPhotoTime(takenAt, journey)) return null;
      try {
        // Nothing is copied until the records it belongs with are known.
        await list.current();
      } catch {
        setError("We couldn't load your progress photos.");
        return null;
      }
      const photo = newProgressPhoto({ journeyId, takenAt, extension: photoExtension(sourceUri, mimeType) });
      try {
        await files.copyIn(sourceUri, photo.file);
      } catch {
        setError("We couldn't save that photo.");
        return null;
      }
      if (!(await commit((current) => [...current, photo]))) {
        try {
          await files.remove(photo.file);
        } catch {
          // An unreferenced owned file is invisible; nothing else to do.
        }
        return null;
      }
      return photo;
    },
    [files, list, commit],
  );

  const updateTakenAt = useCallback(
    async (id: string, takenAt: Date) => {
      const isTarget = (candidate: ProgressPhoto) => candidate.id === id;
      return commit((current) => {
        const photo = current.find(isTarget);
        const journey = photo && activeJourney(photo.journeyId);
        if (!journey || !isValidPhotoTime(takenAt, journey)) return null;
        return current.map((candidate) => (isTarget(candidate) ? { ...candidate, takenAt: takenAt.toISOString() } : candidate));
      });
    },
    [commit],
  );

  const removePhoto = useCallback(
    async (id: string) => {
      let photo: ProgressPhoto | undefined;
      const removed = await commit((current) => {
        photo = current.find((candidate) => candidate.id === id);
        if (!photo || !activeJourney(photo.journeyId)) return null;
        return current.filter((candidate) => candidate.id !== id);
      });
      if (!removed || !photo) return false;
      try {
        await files.remove(photo.file);
      } catch {
        // The record is gone, so nothing can show the file; it is unreachable.
      }
      return true;
    },
    [files, commit],
  );

  const value = useMemo<PhotosContextValue>(
    () => ({
      status,
      photosFor: (journeyId: string) => photosForJourney(photos, journeyId),
      uriFor: (photo: ProgressPhoto) => files.uriFor(photo.file),
      error,
      loadFailed,
      reload,
      addPhoto,
      updateTakenAt,
      removePhoto,
    }),
    [status, photos, files, error, loadFailed, reload, addPhoto, updateTakenAt, removePhoto],
  );

  return <PhotosContext.Provider value={value}>{children}</PhotosContext.Provider>;
}

export function usePhotos(): PhotosContextValue {
  const context = useContext(PhotosContext);
  if (!context) throw new Error('usePhotos must be used inside a PhotosProvider (mounted in src/app/_layout.tsx).');
  return context;
}
