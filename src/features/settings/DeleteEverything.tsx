import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import { Button, Screen, SectionHeader } from '../../components/ui';
import {
  deleteEverything,
  deviceBackupFiles,
  keepRecords,
  reloadEverything,
  resumeDeletion,
  type BackupFiles,
  type DeletionOutcome,
} from '../../lib/backup';
import { RefusedError, type DeletionState } from '../../lib/daily';
import { palette, spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';

/** Says that it is done, and only when it is. */
export function tellDeleted(outcome: DeletionOutcome | 'unclear' | 'unknown' | null) {
  if (outcome !== 'deleted' && outcome !== 'copies-left') return;
  Alert.alert(
    'Everything was deleted',
    `VITA no longer keeps any of your records, photos or settings on this iPhone. Backups you saved are still where you put them.${
      outcome === 'copies-left'
        ? ' If you ever chose a backup to restore, iOS may still hold a temporary copy of it that VITA couldn’t check.'
        : ''
    }`,
  );
}

const GOES = [
  'Journeys, weigh-ins and progress photos',
  'Food, water, favorites and goals',
  'Peptide routines, doses and answers',
  'Records VITA can’t read or show, and anything left from an unfinished change or restore',
  'Your display and unit settings',
];
const STAYS = [
  'Backups you saved or shared. They can still hold everything above, so delete them yourself if you want them gone',
  'The original photos in your photo library',
  'Backups of your whole iPhone, in iCloud or on a computer',
];

function List({ items }: { items: string[] }) {
  const { surfaces } = useTheme();
  return (
    <View style={styles.list}>
      {items.map((item) => (
        <Text key={item} style={[styles.body, { color: surfaces.textSecondary }]}>
          {`•  ${item}`}
        </Text>
      ))}
    </View>
  );
}

/** What deleting everything means, then the button that asks. */
export function DeleteEverything({ files = deviceBackupFiles, onBackUp }: { files?: BackupFiles; onBackUp: () => void }) {
  const { surfaces } = useTheme();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setMessage(null);
    let outcome: DeletionOutcome;
    try {
      outcome = await deleteEverything(files);
    } catch (error) {
      setBusy(false);
      setMessage(error instanceof RefusedError ? error.message : "VITA couldn't start deleting. Nothing was deleted.");
      return;
    }
    // By now the app shows only the deletion screen, unless nothing was deleted.
    setBusy(false);
    if (outcome === 'unchanged') setMessage("VITA couldn't start deleting. Nothing was deleted, and you can try again.");
    if (outcome === 'deleted' || outcome === 'copies-left') {
      tellDeleted(outcome);
      reloadEverything();
    }
  };

  const confirm = () =>
    Alert.alert(
      'Delete everything in VITA?',
      `Every record, photo and setting VITA keeps on this iPhone will be deleted. This can’t be undone. Only a backup you have already saved can bring them back.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete Everything', style: 'destructive', onPress: () => void run() },
      ],
    );

  return (
    <>
      <SectionHeader title="What will be deleted" />
      <List items={GOES} />
      <SectionHeader title="What VITA can’t delete" />
      <List items={STAYS} />
      {message ? (
        <Text style={[styles.message, { color: surfaces.text }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}
      <Button label="Create a Backup First" variant="outline" disabled={busy} onPress={onBackUp} />
      <Button label="Delete Everything" variant="soft" color={palette.fat} disabled={busy} onPress={confirm} />
    </>
  );
}

/**
 * Shown in place of the whole app from the moment deletion begins until all of
 * it is seen to be gone. No provider is mounted behind it, so nothing can be
 * recorded only to be deleted with the rest.
 */
export function DeletionProgress({ state, files = deviceBackupFiles }: { state: NonNullable<DeletionState>; files?: BackupFiles }) {
  const { surfaces } = useTheme();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const attempt = async (task: () => Promise<DeletionOutcome | 'unclear' | 'unknown' | null>) => {
    setBusy(true);
    setMessage(null);
    const outcome = await task().catch(() => 'unresolved' as const);
    setBusy(false);
    if (outcome === 'unresolved' || outcome === 'unknown') setMessage('It still didn’t work. You can try again later; closing VITA is safe.');
    tellDeleted(outcome);
    if (outcome === 'deleted' || outcome === 'copies-left') reloadEverything();
  };
  const keep = async () => {
    setBusy(true);
    setMessage(null);
    const kept = await keepRecords(files);
    setBusy(false);
    if (!kept) setMessage('It didn’t work. Nothing was deleted, and you can try again.');
  };
  const confirm = () =>
    Alert.alert('Delete everything in VITA?', 'Every record, photo and setting VITA keeps on this iPhone will be deleted. This can’t be undone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete Everything', style: 'destructive', onPress: () => void attempt(() => deleteEverything(files)) },
    ]);

  const running = state === 'running';
  const [title, body] = {
    running: ['Deleting everything', 'If VITA closes before this is done, it carries on the next time you open it.'],
    unfinished: [
      'Deleting isn’t finished',
      'VITA hasn’t been able to confirm that everything is gone. Some of your records or photos may still be on this iPhone. Until it is done, nothing can be recorded. What has been deleted can’t be brought back.',
    ],
    unclear: [
      'Did you ask to delete everything?',
      'VITA found a damaged note that may be a request to delete everything. Because it can’t be sure, it hasn’t acted on it. You can keep whatever is stored, or delete everything.',
    ],
    unknown: [
      'VITA couldn’t check its storage',
      'VITA can’t tell whether you had asked to delete everything, so it hasn’t deleted or opened anything. Trying again only checks, and finishes deleting if you had asked for it.',
    ],
  }[state];

  return (
    <Screen contentGap={spacing.l}>
      <Text style={[styles.title, { color: surfaces.text }]} accessibilityRole="header">
        {title}
      </Text>
      <Text style={[styles.body, { color: surfaces.textSecondary }]}>{body}</Text>
      {message ? (
        <Text style={[styles.message, { color: surfaces.text }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}
      {running || busy ? (
        <View style={styles.busy} accessibilityLiveRegion="polite">
          <ActivityIndicator color={surfaces.textSecondary} />
          <Text style={[styles.body, { color: surfaces.textSecondary }]}>{running ? 'Deleting…' : 'Trying again…'}</Text>
        </View>
      ) : null}
      {state === 'unfinished' ? (
        <Button label="Try Again" variant="neutral" disabled={busy} onPress={() => void attempt(() => deleteEverything(files))} />
      ) : null}
      {state === 'unknown' ? (
        <Button label="Try Again" variant="neutral" disabled={busy} onPress={() => void attempt(() => resumeDeletion(files))} />
      ) : null}
      {state === 'unclear' ? (
        <>
          <Button label="Keep My Records" variant="neutral" disabled={busy} onPress={() => void keep()} />
          <Button label="Delete Everything" variant="soft" color={palette.fat} disabled={busy} onPress={confirm} />
        </>
      ) : null}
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
  list: {
    gap: spacing.s,
  },
  busy: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s,
  },
});
