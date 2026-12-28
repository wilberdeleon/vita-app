import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import { Button, Screen } from '../../components/ui';
import { deleteEverything, deviceBackupFiles, recoverInterruptedRestore, reloadEverything, type BackupFiles } from '../../lib/backup';
import { RefusedError, useSession } from '../../lib/daily';
import { palette, spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { tellDeleted } from './DeleteEverything';

/**
 * Shown in place of the whole app while a restore is unresolved: its journal
 * can still replace what is stored, so nothing may be recorded until it is
 * settled. No provider is mounted behind it.
 *
 * It offers no way to go on with what is stored: that would discard photos that
 * can still be put back, or leave records beside the wrong ones. The only other
 * way out is to delete everything, which takes its own confirmation each time.
 */
export function RestoreRecovery({ files = deviceBackupFiles }: { files?: BackupFiles }) {
  const { surfaces } = useTheme();
  const session = useSession();
  /** Set at once, unlike `busy`: two presses can come before the screen is drawn again. */
  const trying = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const retry = async () => {
    if (trying.current) return;
    trying.current = true;
    setBusy(true);
    setMessage(null);
    const outcome = await recoverInterruptedRestore(files, session).catch(() => 'unresolved' as const);
    setBusy(false);
    if (outcome === 'unchanged') {
      Alert.alert('Restore undone', 'Your records and photos are back exactly as they were before the restore started.');
    } else if (outcome === 'restored') {
      Alert.alert('Backup restored', 'VITA now holds exactly what the backup holds.');
    } else if (outcome === 'unresolved' || outcome === 'untrusted') {
      trying.current = false;
      setMessage(
        outcome === 'untrusted'
          ? "VITA can't use what it recorded about the restore, so it hasn't changed anything. Everything has been kept."
          : 'It still didn’t work. Everything has been kept. You can try again later; closing VITA is safe.',
      );
      return;
    }
    // Settled: the app comes back with what is stored now.
    reloadEverything();
  };

  const erase = async () => {
    if (trying.current) return;
    trying.current = true;
    setBusy(true);
    setMessage(null);
    // From here the deletion's own screen stands in for this one, unless it did not begin.
    const outcome = await deleteEverything(files, session).catch((error: unknown) => error);
    setBusy(false);
    if (outcome === 'unchanged' || outcome instanceof Error) {
      trying.current = false;
      setMessage(outcome instanceof RefusedError ? outcome.message : 'VITA couldn’t start deleting. Nothing was deleted, and you can try again.');
    } else if (tellDeleted(outcome as Parameters<typeof tellDeleted>[0])) reloadEverything();
  };
  const confirmErase = () =>
    Alert.alert(
      'Delete everything in VITA?',
      'This destroys every record and photo VITA still has on this iPhone, and everything it kept to finish or undo the restore, so neither will be possible any more. This can’t be undone. Only a backup you have saved outside VITA can bring records back.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete Everything', style: 'destructive', onPress: () => void erase() },
      ],
    );

  return (
    <Screen contentGap={spacing.l}>
      <Text style={[styles.title, { color: surfaces.text }]} accessibilityRole="header">
        A restore isn’t finished
      </Text>
      <Text style={[styles.body, { color: surfaces.textSecondary }]}>
        VITA couldn’t completely finish restoring a backup, or completely undo it. Until it does, nothing can be
        recorded, so nothing you add can be lost. Your records and photos are kept on this iPhone. Please don’t delete
        VITA.
      </Text>
      {message ? (
        <Text style={[styles.message, { color: surfaces.text }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}
      {busy ? (
        <View style={styles.busy} accessibilityLiveRegion="polite">
          <ActivityIndicator color={surfaces.textSecondary} />
          <Text style={[styles.body, { color: surfaces.textSecondary }]}>Please wait…</Text>
        </View>
      ) : null}
      <Button label="Try Again" variant="neutral" disabled={busy} onPress={() => void retry()} />
      <Text style={[styles.body, { color: surfaces.textSecondary }]}>
        If trying again never works, you can delete everything and start over. Backups you saved outside VITA stay where
        they are, and you can restore one afterwards.
      </Text>
      <Button label="Delete Everything" variant="soft" color={palette.fat} disabled={busy} onPress={confirmErase} />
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
  busy: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s,
  },
});
