import Constants from 'expo-constants';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import { Button, Card, Screen, ScreenHeader, SectionHeader } from '../../../components/ui';
import { RefusedError, formatLogDateWithYear, toLogDate } from '../../../lib/daily';
import {
  BackupNotMadeError,
  InvalidBackupError,
  checkBackup,
  createBackup,
  deviceBackupFiles,
  discardCheckedBackup,
  discardPickedBackup,
  pickBackupFile,
  reloadEverything,
  restoreBackup,
  shareBackup,
  summarizeDevice,
  type BackupSummary,
  type CheckedBackup,
} from '../../../lib/backup';
import { palette, spacing, typography } from '../../../theme/tokens';
import { useTheme } from '../../../theme/ThemeProvider';

const files = deviceBackupFiles;

/** What a summary says, in the order people think about their records. Empty kinds are left out. */
function describe(summary: BackupSummary): [string, string][] {
  const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const rows: [string, number, string][] = [
    ['Journeys', summary.journeys, summary.activeJourneys ? `${summary.journeys} · ${summary.activeJourneys} active` : ''],
    ['Weigh-ins', summary.weighIns, ''],
    ['Progress photos', summary.photoFiles, ''],
    ['Food entries', summary.foodEntries, ''],
    ['Water entries', summary.waterEntries, ''],
    ['Peptide routines', summary.routines + summary.customPeptides, ''],
    ['Peptide doses', summary.administrations, ''],
    ['Taken and skipped answers', summary.routineAnswers, ''],
    ['Goals', summary.goals, ''],
    ['Display settings', summary.settings, ''],
  ];
  const shown = rows.filter(([, count]) => count > 0).map(([label, count, text]): [string, string] => [label, text || String(count)]);
  if (summary.unreadable > 0) shown.push(['Records VITA can’t read', `${plural(summary.unreadable, 'item')}, kept as they are`]);
  return shown;
}

function SummaryList({ summary }: { summary: BackupSummary }) {
  const { surfaces } = useTheme();
  const rows = describe(summary);
  if (rows.length === 0) {
    return <Text style={[styles.note, { color: surfaces.textSecondary }]}>Nothing recorded yet.</Text>;
  }
  return (
    <View>
      {rows.map(([label, value], index) => (
        <View
          key={label}
          style={[styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: surfaces.border }]}
          accessible
          accessibilityLabel={`${label}: ${value}`}
        >
          <Text style={[styles.rowLabel, { color: surfaces.textSecondary }]}>{label}</Text>
          <Text style={[styles.rowValue, { color: surfaces.text }]}>{value}</Text>
        </View>
      ))}
    </View>
  );
}

type Busy = null | 'creating' | 'checking' | 'restoring';

/**
 * Backup and Restore.
 *
 * A backup is one file the person keeps: every record, every progress photo,
 * and the display settings. Restoring replaces everything with what a backup
 * holds — after showing what that is, and asking. Nothing leaves the phone
 * unless the person chooses where to send the file.
 */
export default function BackupAndRestore() {
  const { surfaces } = useTheme();
  const [current, setCurrent] = useState<BackupSummary | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [checked, setChecked] = useState<{ backup: CheckedBackup; uri: string } | null>(null);
  const pending = useRef(checked);
  pending.current = checked;

  const refresh = useCallback(() => {
    summarizeDevice(files).then(setCurrent, () => setCurrent(null));
  }, []);
  useEffect(() => {
    refresh();
    // Leaving mid-way discards the staged images and the picked copy.
    return () => {
      const left = pending.current;
      if (left) {
        void discardCheckedBackup(files, left.backup).catch(() => undefined);
        void discardPickedBackup(left.uri);
      }
    };
  }, [refresh]);

  const create = async () => {
    setBusy('creating');
    setMessage(null);
    let uri: string | null = null;
    try {
      const made = await createBackup(files, Constants.expoConfig?.version ?? 'unknown');
      uri = made.uri;
      setBusy(null);
      await shareBackup(made.uri);
      setMessage(`${made.name} was created. VITA can’t see where you saved it, so check that it is there.`);
    } catch (error) {
      setMessage(
        uri
          ? "The backup was created, but couldn't be shared. Try again."
          : error instanceof BackupNotMadeError || error instanceof RefusedError
            ? error.message
            : "VITA couldn't create a backup. Nothing was changed.",
      );
    } finally {
      setBusy(null);
      // The file holds health records: once handed over, VITA's own copy goes.
      if (uri) void files.discardBackup(uri).catch(() => undefined);
      refresh();
    }
  };

  const confirmCreate = () =>
    Alert.alert(
      'Your backup holds private health records',
      'It includes everything you have recorded and your progress photos. It is not encrypted: anyone who has the file can open it. Save it somewhere only you can reach.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Create Backup', onPress: () => void create() },
      ],
    );

  const choose = async () => {
    setMessage(null);
    let uri: string | null;
    try {
      uri = await pickBackupFile();
    } catch {
      setMessage("VITA couldn't open that file. Nothing was changed.");
      return;
    }
    if (!uri) return;
    setBusy('checking');
    try {
      setChecked({ backup: await checkBackup(files, uri), uri });
    } catch (error) {
      void discardPickedBackup(uri);
      setMessage(error instanceof InvalidBackupError ? error.message : "VITA couldn't read this file. Nothing was changed.");
    } finally {
      setBusy(null);
    }
  };

  const cancel = () => {
    if (!checked) return;
    void discardCheckedBackup(files, checked.backup).catch(() => undefined);
    void discardPickedBackup(checked.uri);
    setChecked(null);
  };

  const restore = async () => {
    if (!checked) return;
    setBusy('restoring');
    let outcome: Awaited<ReturnType<typeof restoreBackup>> | 'refused';
    try {
      outcome = await restoreBackup(files, checked.backup);
    } catch (error) {
      // Refused before it began: nothing was changed.
      setMessage(error instanceof RefusedError ? error.message : "The backup couldn't be restored. Nothing was changed.");
      outcome = 'refused';
    }
    void discardPickedBackup(checked.uri);
    if (outcome !== 'unresolved') void discardCheckedBackup(files, checked.backup).catch(() => undefined);
    setChecked(null);
    setBusy(null);
    if (outcome === 'restored') {
      Alert.alert('Backup restored', 'VITA now holds exactly what the backup holds.', [
        { text: 'OK', onPress: reloadEverything },
      ]);
      return;
    }
    // Unresolved: the app has already switched to the recovery screen.
    if (outcome === 'unchanged') setMessage("The backup couldn't be restored. Your records and photos are exactly as they were.");
    refresh();
  };

  const confirmRestore = () =>
    Alert.alert(
      'Replace everything in VITA?',
      'Everything recorded on this iPhone will be replaced by this backup, including photos. This can’t be undone. If you might want what is here now, create a backup of it first.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Replace', style: 'destructive', onPress: () => void restore() },
      ],
    );

  const working = busy !== null;

  return (
    <Screen contentGap={spacing.l}>
      <ScreenHeader title="Backup & Restore" back />

      <Text style={[styles.intro, { color: surfaces.textSecondary }]}>
        A backup is one file holding everything you have recorded in VITA, including progress photos. Keep it
        somewhere private, such as iCloud Drive or your computer. It is how your records move to another iPhone.
      </Text>

      {message ? (
        <Text style={[styles.message, { color: surfaces.text }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}

      {working ? (
        <View style={styles.busy} accessibilityLiveRegion="polite">
          <ActivityIndicator color={surfaces.textSecondary} />
          <Text style={[styles.note, { color: surfaces.textSecondary }]}>
            {busy === 'creating' ? 'Creating backup…' : busy === 'checking' ? 'Checking backup…' : 'Restoring…'}
          </Text>
        </View>
      ) : null}

      {checked ? (
        <>
          <SectionHeader title="Backup to restore" />
          <Card style={styles.card}>
            <Text style={[styles.cardTitle, { color: surfaces.text }]}>
              {`Made ${formatLogDateWithYear(toLogDate(new Date(checked.backup.createdAt)))}`}
            </Text>
            <Text style={[styles.note, { color: surfaces.textSecondary }]}>Checked in full. It holds:</Text>
            <SummaryList summary={checked.backup.summary} />
            {checked.backup.summary.missingPhotoFiles > 0 ? (
              <Text style={[styles.note, { color: surfaces.textSecondary }]}>
                {`${checked.backup.summary.missingPhotoFiles} progress photo records have no image in this backup; they were already missing when it was made.`}
              </Text>
            ) : null}
          </Card>
          <Text style={[styles.note, { color: surfaces.textSecondary }]}>
            Restoring replaces everything VITA holds now with this backup. Nothing is combined.
          </Text>
          <Button
            label="Replace with This Backup"
            variant="soft"
            color={palette.fat}
            disabled={working}
            onPress={confirmRestore}
            accessibilityLabel="Replace everything with this backup"
          />
          <Button label="Cancel" variant="outline" disabled={working} onPress={cancel} />
        </>
      ) : (
        <>
          <SectionHeader title="On this iPhone" />
          {current ? <SummaryList summary={current} /> : null}
          <Button label="Create Backup" variant="neutral" disabled={working} onPress={confirmCreate} />

          <SectionHeader title="Restore" />
          <Text style={[styles.note, { color: surfaces.textSecondary }]}>
            Choose a VITA backup file. VITA checks all of it and shows you what it holds before anything changes.
          </Text>
          <Button
            label="Restore from a Backup"
            variant="outline"
            disabled={working}
            onPress={() => void choose()}
          />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  intro: {
    ...typography.caption,
    marginTop: -spacing.s,
  },
  message: {
    ...typography.bodyMedium,
  },
  busy: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s,
  },
  note: {
    ...typography.caption,
  },
  card: {
    gap: spacing.s,
  },
  cardTitle: {
    ...typography.bodyMedium,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: spacing.m,
    paddingVertical: spacing.s,
  },
  rowLabel: {
    ...typography.body,
    flexShrink: 1,
  },
  rowValue: {
    ...typography.bodyMedium,
    textAlign: 'right',
  },
});
