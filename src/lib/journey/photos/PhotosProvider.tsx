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
 *    that will not go is reported, and tried again before the next change or load.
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
 * ## When the app closes halfway
 *
 * Both leave a note first (`daily/unfinished.ts`). At the next launch a photo
 * that never got its record is not in VITA, so its copy is deleted and the
 * person is asked to add it again: whether the copy is complete cannot be
 * known. A photo whose image is already gone loses its record. If the image
 * is still there, nothing had been deleted, and the photo stays.
 *
 * ## Whose an image is
 *
 * Its name does not say, nor does a note, nor that its place was empty before:
 * another image can be there by now. So every cleanup, at once, later or at
 * launch, goes through `clearCopy`, which looks again each time. It deletes an
 * image only if no record may mean it **and** its contents are those of the
 * picked image, which the note recorded before the copy began. Anything else
 * stays, and so does the note. *Whether a file is there* has three answers:
 * yes, no, and could not be told, which never counts as either.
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
import {
  RefusedError,
  SaveFailedError,
  createSafeList,
  failureMessage,
} from '../../daily/safeList';
import { useSession } from '../../daily/useSession';
import { RecordConflictError, asStored, parseStored, sameStored } from '../../daily/storage';
import { createNotes, tellPerson } from '../../daily/unfinished';
import { isRecord } from '../../daily/guards';
import { JOURNEY_RECORDS } from '../data/keys';
import { useJourneys } from '../state/JourneyProvider';
import { FileTakenError, documentPhotoFileStore, type PhotoFileStore } from './fileStore';
import { isValidPhotoTime, newProgressPhoto, photoExtension, photosForJourney, type ProgressPhoto } from './model';
import { asyncStoragePhotoRepository, parsePhoto, type PhotoRepository } from './repository';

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

type UnfinishedPhoto = {
  kind: 'adding' | 'deleting';
  photo: ProgressPhoto;
  /** Adding: the fingerprint of the picked image. Without it, nothing shows that what is at `photo.file` is its copy. */
  contents?: string;
  /** Never stored: the person already knows this photo was not saved. */
  told?: boolean;
};
/** A photo being added or deleted, under its own id. */
const notes = createNotes<UnfinishedPhoto>('photos', (value, id) => {
  const photo = parseStored(parsePhoto, value.photo);
  const { kind } = value;
  if (photo?.id !== id || (kind !== 'adding' && kind !== 'deleting')) return null;
  return { kind, photo, contents: typeof value.contents === 'string' ? value.contents : undefined };
});
/** Whether a record may be this photo, or mean its image. One VITA cannot read may be either. */
const mayMean = (photo: ProgressPhoto) => (other: unknown) =>
  !isRecord(other) || other.id === photo.id || other.file === photo.file;

export function PhotosProvider({ children, repository = asyncStoragePhotoRepository, files = documentPhotoFileStore }: Props) {
  const { findStoredJourney } = useJourneys();
  const session = useSession();
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [photos, setPhotos] = useState<ProgressPhoto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [someHeld, setSomeHeld] = useState(false);
  const list = useMemo(() => createSafeList(session, JOURNEY_RECORDS, repository.getPhotos, repository.savePhotos), [session, repository]);
  const mounted = useRef(true);
  const failure = useRef<string | null>(null);
  const lastFailure = useCallback(() => failure.current, []);

  const show = useCallback(() => {
    const known = list.peek();
    if (known === null || !mounted.current) return;
    setPhotos(known);
    setSomeHeld(list.held().length > 0);
    setLoadFailed(false);
  }, [list]);

  /**
   * Deletes the copy of a photo that has no record, if it is still that copy.
   * Resolves whether nothing is left to do; `false` leaves what is there, as it
   * may be someone else's. Rejects if that could not be told, or it would not go.
   */
  const clearCopy = useCallback(
    async ({ photo, contents }: UnfinishedPhoto): Promise<boolean> => {
      const current = await list.loadNow();
      if (!(await files.exists(photo.file))) return true;
      if (contents === undefined || [...list.held(), ...current].some(mayMean(photo))) return false;
      if ((await files.fingerprintOf(files.uriFor(photo.file))) !== contents) return false;
      await files.remove(photo.file);
      return true;
    },
    [list, files],
  );

  /** Every task here, so an interrupted change is settled before anything else happens. */
  const run = useCallback(
    <R,>(task: () => Promise<R>, settled: (ready: Promise<void>) => Promise<void> = (ready) => ready): Promise<R> =>
      session.exclusive(JOURNEY_RECORDS, async () => {
        const ready = notes.ready(async (note) => {
          const { kind, photo } = note;
          const current = await list.loadNow();
          const record = current.find((other) => other.id === photo.id);
          if (kind === 'adding') {
            if (record?.file === photo.file) return true;
            if (!(await clearCopy(note))) return false;
            if (!note.told) tellPerson("A photo you were adding wasn't completely saved last time, so it isn't in VITA. Please add it again.");
            return true;
          }
          if (!record || (await files.exists(photo.file))) return true;
          const others: readonly unknown[] = [...list.held(), ...current.filter((other) => other !== record)];
          if (others.some(mayMean(photo)) || !sameStored(record, photo)) return false;
          await list.updateNow((stored) => stored.filter((other) => other.id !== photo.id));
          tellPerson("Deleting a photo didn't finish last time. It is completely deleted now.");
          return true;
        });
        await settled(ready);
        return task();
      }),
    [session, list, files, clearCopy],
  );

  const reload = useCallback(async () => {
    setStatus('loading');
    try {
      // If an interrupted change cannot be settled, photos are still shown.
      await run(list.loadNow, (ready) => ready.catch(() => undefined));
      if (!mounted.current) return;
      show();
      setError(null);
    } catch {
      if (!mounted.current) return;
      setLoadFailed(true);
      setError("We couldn't load your progress photos.");
    } finally {
      if (mounted.current) setStatus('ready');
    }
  }, [list, run, show]);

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

  /** Stores a change; throws if it was not stored. `after` runs before anything else can change, with the error if there was one. */
  const commit = useCallback(
    async (
      change: (current: ProgressPhoto[]) => Promise<ProgressPhoto[]>,
      after: (error?: unknown) => Promise<void> = async () => undefined,
    ) => {
      try {
        await run(async () => {
          try {
            await list.updateNow(change);
          } catch (error) {
            await after(error);
            throw error;
          }
          await after();
        });
        setError(null);
      } finally {
        show();
      }
    },
    [list, run, show],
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
      let note: UnfinishedPhoto | null = null;
      let outcome = '';
      const tidy = async (error?: unknown) => {
        if (!note) return;
        if (error === undefined) return notes.finish(photo.id);
        if (error instanceof FileTakenError) {
          // Nothing was copied, so the note may not say what the copy would have been, should it outlive this.
          await notes.begin(photo.id, { kind: 'adding', photo }).catch(() => undefined);
          return notes.finish(photo.id);
        }
        const stored = list.peek();
        if (error instanceof SaveFailedError && (!stored || stored.some((other) => other.id === photo.id))) return;
        try {
          if (await clearCopy(note)) {
            outcome = "We couldn't save that photo. Nothing was saved.";
            await notes.finish(photo.id);
          } else outcome = "We couldn't save that photo. VITA can't tell whether the image left in its place is a copy of it, so it was kept.";
        } catch {
          notes.retry(photo.id, { ...note, told: true });
          outcome = "We couldn't save that photo, and a copy of it is still inside VITA. VITA will keep trying to delete the copy.";
        }
      };
      try {
        await commit(async (current) => {
          const journey = await activeJourney(journeyId);
          if (!isValidPhotoTime(takenAt, journey)) throw new RefusedError("That date doesn't fit this Journey. Nothing was saved.");
          // Copied only now, once the records it belongs with are known.
          if ([...current, ...list.held()].some(mayMean(photo)) || (await notes.has(photo.id)) || (await files.exists(photo.file))) {
            throw new RefusedError("We couldn't save that photo. Nothing was saved. Please add it again.");
          }
          // If it cannot be read twice it can still be added, but a copy left behind could not be recognized.
          const contents = await files.fingerprintOf(sourceUri).catch(() => undefined);
          const adding: UnfinishedPhoto = { kind: 'adding', photo, contents };
          await notes.begin(photo.id, adding);
          note = adding;
          await files.copyIn(sourceUri, photo.file);
          return [...current, photo];
        }, tidy);
        return photo;
      } catch (error) {
        explain(outcome || failureMessage(error, "We couldn't save that photo. Nothing was saved."));
        return null;
      }
    },
    [files, list, commit, activeJourney, explain, clearCopy],
  );

  const updateTakenAt = useCallback(
    async (id: string, takenAt: Date) => {
      try {
        await commit(async (current) => {
          const photo = stillThere(current, id);
          const journey = await activeJourney(photo.journeyId);
          // Only a new date can be a wrong one.
          if (takenAt.toISOString() !== photo.takenAt && !isValidPhotoTime(takenAt, journey)) {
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
          const takeBack = await notes.begin(id, { kind: 'deleting', photo: asStored(photo) as ProgressPhoto });
          try {
            await files.remove(photo.file);
          } catch {
            // It may be gone all the same. If that cannot be told either, the note stays, to be checked at the next launch.
            const there = await files.exists(photo.file).catch(() => null);
            if (there === null) {
              throw new RefusedError(
                "VITA can't tell whether that photo's image was deleted. Its place in this Journey was kept. You can try again, and VITA will check the next time it opens.",
              );
            }
            if (there) {
              await takeBack();
              throw new RefusedError("The photo couldn't be deleted. It is still in VITA; nothing was removed.");
            }
          }
          imageGone = true;
          return current.filter((candidate) => candidate.id !== id);
        }, async (error) => {
          if (error === undefined) await notes.finish(id);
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
