import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import { Button, Screen } from '../../components/ui';
import { deviceBackupFiles, recoverInterruptedRestore, reloadEverything, type BackupFiles } from '../../lib/backup';
import { useSession } from '../../lib/daily';
import { spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';

/**
 * Shown in place of the whole app while a restore is unresolved: its journal
 * can still replace what is stored, so nothing may be recorded until it is
 * settled. No provider is mounted behind it.
 *
 * It offers no way to give up. That would discard photos that can still be put
 * back, or leave records beside the wrong ones.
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
          <Text style={[styles.body, { color: surfaces.textSecondary }]}>Trying again…</Text>
        </View>
      ) : null}
      <Button label="Try Again" variant="neutral" disabled={busy} onPress={() => void retry()} />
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
