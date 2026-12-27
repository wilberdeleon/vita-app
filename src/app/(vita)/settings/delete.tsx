import { router } from 'expo-router';
import { Screen, ScreenHeader } from '../../../components/ui';
import { DeleteEverything } from '../../../features/settings/DeleteEverything';
import { spacing } from '../../../theme/tokens';

/** Settings › Delete Everything. */
export default function DeleteEverythingScreen() {
  return (
    <Screen contentGap={spacing.l}>
      <ScreenHeader title="Delete Everything" back />
      <DeleteEverything onBackUp={() => router.push('/settings/backup')} />
    </Screen>
  );
}
