import { useRef, useState } from 'react';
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
import { RefusedError, useSession, type DeletionState } from '../../lib/daily';
import { palette, spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';

const DONE = 'VITA no longer keeps any of your records, photos or settings on this iPhone. Backups you saved are still where you put them.';

/** Says that it is done, and only when it is, and only as much as was seen. Whether it was. */
export function tellDeleted(outcome: DeletionOutcome | 'unclear' | 'unknown' | null): boolean {
  if (outcome === 'deleted') Alert.alert('Everything was deleted', DONE);
  else if (outcome === 'copies-left') {
    Alert.alert(
      'Your records were deleted, but a backup copy remains',
      `${DONE}\n\niOS still has a temporary copy of a VITA backup on this iPhone. VITA can’t tell whether it is yours, so it left it there. It can hold health records.`,
    );
  } else if (outcome === 'copies-unknown') {
    Alert.alert(
      'Your records were deleted',
      `${DONE}\n\nVITA couldn’t check iOS’s temporary files. If you ever chose a backup to restore, a copy of it may still be there.`,
    );
  } else if (outcome === 'values-unknown' || outcome === 'values-unknown-copies-left') {
    Alert.alert(
      'VITA can’t confirm that everything is gone',
      `VITA deleted every record, photo and setting it could find. But this iPhone’s storage lost track of VITA’s records once, so parts of older ones may still be on it where VITA can’t see them. ${
        outcome === 'values-unknown'
          ? 'If you ever chose a backup to restore, check that no copy of it is left either.'
          : 'iOS also still has a temporary copy of a VITA backup, which can hold health records.'
      }\n\nBackups you saved are still where you put them.`,
    );
  } else return false;
  return true;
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
  'A temporary copy iOS made of a backup you chose, if VITA can’t reach it or can’t tell whose it is. VITA says so if that happens',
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

/** Asks, and deletes everything only once that is confirmed. `message` says why it could not begin. */
export function useDeleteEverything(files: BackupFiles) {
  const session = useSession();
  /** Set at once, unlike `busy`: two presses can come before the screen is drawn again. */
  const trying = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const run = async () => {
    if (trying.current) return;
    trying.current = true;
    setBusy(true);
    setMessage(null);
    let outcome: DeletionOutcome;
    try {
      outcome = await deleteEverything(files, session);
    } catch (error) {
      trying.current = false;
      setBusy(false);
      setMessage(error instanceof RefusedError ? error.message : "VITA couldn't start deleting. Nothing was deleted.");
      return;
    }
    // By now the app shows only the deletion screen, unless nothing was deleted.
    setBusy(false);
    if (outcome === 'unchanged') {
      trying.current = false;
      setMessage("VITA couldn't start deleting. Nothing was deleted, and you can try again.");
    }
    if (tellDeleted(outcome)) reloadEverything();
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
  return { busy, message, confirm };
}

/** What deleting everything means, then the button that asks. */
export function DeleteEverything({ files = deviceBackupFiles, onBackUp }: { files?: BackupFiles; onBackUp: () => void }) {
  const { surfaces } = useTheme();
  const { busy, message, confirm } = useDeleteEverything(files);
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
  const session = useSession();
  /** As above. Once it has worked it stays set: this screen has nothing more to do. */
  const trying = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const attempt = async (task: () => Promise<DeletionOutcome | 'unclear' | 'unknown' | null>) => {
    if (trying.current) return;
    trying.current = true;
    setBusy(true);
    setMessage(null);
    const outcome = await task().catch(() => 'unresolved' as const);
    setBusy(false);
    if (outcome === 'unresolved' || outcome === 'unknown') setMessage('It still didn’t work. You can try again later; closing VITA is safe.');
    if (tellDeleted(outcome)) reloadEverything();
    else if (outcome !== null) trying.current = false;
  };
  const keep = async () => {
    if (trying.current) return;
    trying.current = true;
    setBusy(true);
    setMessage(null);
    const kept = await keepRecords(files);
    setBusy(false);
    trying.current = kept;
    if (!kept) setMessage('It didn’t work. Nothing was deleted, and you can try again.');
  };
  const confirm = () =>
    Alert.alert('Delete everything in VITA?', 'Every record, photo and setting VITA keeps on this iPhone will be deleted. This can’t be undone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete Everything', style: 'destructive', onPress: () => void attempt(() => deleteEverything(files, session)) },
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
        <Button label="Try Again" variant="neutral" disabled={busy} onPress={() => void attempt(() => deleteEverything(files, session))} />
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
