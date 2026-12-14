import { LoadFailure } from '../../../components/ui';

/** A Journey is stored that VITA cannot use, so it can neither show it nor let another be started over it. */
export function JourneyHeld({ onRetry }: { onRetry: () => void }) {
  return (
    <LoadFailure
      title="A saved Journey can't be shown"
      body="VITA has kept it on this device. A new Journey can't be started until it can be read or resolved."
      onRetry={onRetry}
    />
  );
}
