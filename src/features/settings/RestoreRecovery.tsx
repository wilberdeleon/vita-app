import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import { Button, Screen } from '../../components/ui';
import { deviceBackupFiles, keepRecordsAsTheyAre, recoverInterruptedRestore, reloadEverything, type BackupFiles } from '../../lib/backup';
import { spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';

/**
 * Shown in place of the whole app while a restore is unresolved: its journal
 * can still replace what is stored, so nothing may be recorded until it is
 * settled. No provider is mounted behind it.
 */
export function RestoreRecovery({ files = deviceBackupFiles }: { files?: BackupFiles }) {
  const { surfaces } = useTheme();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const retry = async () => {
    setBusy(true);
    setMessage(null);
    const outcome = await recoverInterruptedRestore(files).catch(() => 'unresolved' as const);
    setBusy(false);
    if (outcome === 'unchanged') {
      Alert.alert('Restore undone', 'Your records and photos are back exactly as they were before the restore started.');
    } else if (outcome === 'unresolved' || outcome === 'untrusted') {
      setMessage(
        outcome === 'untrusted'
          ? "VITA can't use what it recorded about the restore, so it hasn't changed anything."
          : 'It still didn’t work. Nothing else was changed. You can try again later; closing VITA is safe.',
      );
      return;
    }
    // Settled: the app comes back with what is stored now.
    reloadEverything();
  };

  const keep = () =>
    Alert.alert(
      'Keep everything as it is now?',
      'VITA will stop trying to undo the restore. Your records and photos stay exactly as they are now, which may be partly from the backup and partly from before. Anything VITA set aside to put back will be deleted. This can’t be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Keep as It Is',
          style: 'destructive',
          onPress: () =>
            void keepRecordsAsTheyAre(files).then((kept) => {
              if (kept) reloadEverything();
              else setMessage("VITA couldn't do that. Nothing was changed. Try again later.");
            }),
        },
      ],
    );

  return (
    <Screen contentGap={spacing.l}>
      <Text style={[styles.title, { color: surfaces.text }]} accessibilityRole="header">
        A restore isn’t finished
      </Text>
      <Text style={[styles.body, { color: surfaces.textSecondary }]}>
        VITA couldn’t finish restoring a backup, or put your records back as they were. Until it does, nothing can be
        recorded, so nothing you add can be lost. Your records are kept on this iPhone. Please don’t delete VITA.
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
      <Button label="Keep Everything as It Is" variant="outline" disabled={busy} onPress={keep} />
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
