import { useRef, useState } from 'react';
import { Alert, StyleSheet, Text } from 'react-native';
import { Button, Screen } from '../../components/ui';
import { deviceBackupFiles, findRecords, openWithoutRecords, type BackupFiles, type RecordsState } from '../../lib/backup';
import { useSession } from '../../lib/daily';
import { palette, spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { useDeleteEverything } from './DeleteEverything';

type Props = {
  state: Exclude<RecordsState, 'here'>;
  /** Told what VITA found, whenever it looked again. */
  onLooked: (state: RecordsState) => void;
  files?: BackupFiles;
};

/**
 * Shown in place of the whole app when records were kept on this iPhone and
 * cannot be found, or VITA cannot look. Nothing is mounted behind it, because
 * the first thing saved could destroy what might still be repaired. Damage can
 * be for good, so everything can be deleted from here too, by the same means as
 * in Settings. Once that begins, its own screen stands in for this one.
 */
export function MissingRecords({ state, onLooked, files = deviceBackupFiles }: Props) {
  const { surfaces } = useTheme();
  const session = useSession();
  /** Set at once, unlike `looking`: two presses can come before the screen is drawn again. */
  const trying = useRef(false);
  const [looking, setLooking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const deletion = useDeleteEverything(files);
  const busy = looking || deletion.busy;
  const message = failed ?? deletion.message;

  const look = async (task: () => Promise<RecordsState>) => {
    if (trying.current) return;
    trying.current = true;
    setLooking(true);
    setFailed(null);
    const found = await task().catch(() => 'unknown' as const);
    trying.current = false;
    setLooking(false);
    if (found !== 'here') setFailed('That didn’t work. VITA has changed none of your records.');
    onLooked(found);
  };
  const confirm = () =>
    Alert.alert(
      'Open VITA without your records?',
      'VITA will start empty. Once it does, records that might still be on this iPhone can’t be recovered. Only a backup you saved can bring them back.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Open Without Them', style: 'destructive', onPress: () => void look(() => openWithoutRecords(files, session)) },
      ],
    );

  const missing = state === 'missing';
  const body = { color: surfaces.textSecondary };
  return (
    <Screen contentGap={spacing.l}>
      <Text style={[styles.title, { color: surfaces.text }]} accessibilityRole="header">
        {missing ? 'VITA can’t find your records' : 'VITA couldn’t open its storage'}
      </Text>
      {missing ? (
        <>
          <Text style={[styles.body, body]}>
            VITA has kept records on this iPhone, but can’t find them now. Its storage may be damaged. This also happens
            on an iPhone set up from an iCloud or computer backup, because those leave VITA’s records out.
          </Text>
          <Text style={[styles.body, body]}>
            VITA hasn’t changed anything. First close it completely and open it again. If that doesn’t help and you saved a
            VITA backup, open VITA without them, then restore the backup in Settings.
          </Text>
        </>
      ) : (
        <Text style={[styles.body, body]}>
          VITA can’t tell what is stored on this iPhone, so it hasn’t opened or changed anything. Try again, or close VITA
          completely and open it again.
        </Text>
      )}
      {message ? (
        <Text style={[styles.message, { color: surfaces.text }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}
      <Button label={missing ? 'Check Again' : 'Try Again'} variant="neutral" disabled={busy} onPress={() => void look(() => findRecords(files))} />
      {missing ? <Button label="Open Without Them" variant="outline" disabled={busy} onPress={confirm} /> : null}
      <Text style={[styles.body, body]}>
        If nothing else helps, you can delete everything and start over. That includes any records that are still on this
        iPhone. Backups you saved outside VITA stay where they are, and you can restore one afterwards.
      </Text>
      <Button
        label="Delete Everything"
        variant="soft"
        color={palette.fat}
        disabled={busy}
        onPress={() => {
          // Not while VITA looks: it may be about to find them.
          if (trying.current) return;
          setFailed(null);
          deletion.confirm();
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: {
    ...typography.title,
  },
  body: {
    ...typography.body,
  },
  message: {
    ...typography.bodyMedium,
  },
});
