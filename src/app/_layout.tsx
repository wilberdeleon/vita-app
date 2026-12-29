import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { ToastProvider } from '../components/ui';
import { AuthProvider } from '../features/auth/AuthProvider';
import { DeletionProgress, tellDeleted } from '../features/settings/DeleteEverything';
import { MissingRecords } from '../features/settings/MissingRecords';
import { RestoreRecovery } from '../features/settings/RestoreRecovery';
import {
  deviceBackupFiles,
  findRecords,
  recoverInterruptedRestore,
  resumeDeletion,
  useDataGeneration,
  useDeletionState,
  useRestoreUnresolved,
  type RecordsState,
} from '../lib/backup';
import { onSettled } from '../lib/daily/unfinished';
import { JourneyProvider, PhotosProvider, WeightProvider } from '../lib/journey';
import { NutritionProvider } from '../lib/nutrition';
import { PeptideProvider } from '../lib/peptides';
import { WaterProvider } from '../lib/water';
import { ThemeProvider, useTheme } from '../theme/ThemeProvider';

function RootStack() {
  const { scheme } = useTheme();
  return (
    <AuthProvider>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(vita)" />
        <Stack.Screen name="(auth)" />
      </Stack>
    </AuthProvider>
  );
}

/**
 * The domain providers sit at the root rather than inside their features,
 * because more than one screen reads each of them — Home and Fuel both read
 * nutrition, and Fuel's Hydration module reads the same water state the Water
 * screen does. The whole point is that there is one day's data, not one copy
 * per screen.
 *
 * They are siblings, not nested for any reason: neither domain reads the
 * other, and ordering them here implies a dependency that does not exist.
 */
/**
 * Before anything reads a record, and in this order: a deletion that never
 * finished is finished, so no journal can bring back what was deleted; then a
 * restore that never finished is undone; then VITA looks whether records that
 * were kept here are missing. The person is told. Until each is settled,
 * nothing renders but its own screen.
 */
function useUnfinishedBusiness(deleting: boolean, unresolved: boolean, generation: number) {
  const [checked, setChecked] = useState(false);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    void resumeDeletion(deviceBackupFiles).then((outcome) => {
      tellDeleted(outcome);
      setChecked(true);
    });
  }, []);
  const ready = checked && !deleting;
  useEffect(() => {
    if (!ready || settled) return;
    void recoverInterruptedRestore(deviceBackupFiles)
      // Not knowing is treated as unresolved; recovery marks it so.
      .catch(() => 'unresolved' as const)
      .then((outcome) => {
        setSettled(true);
        if (outcome === 'unchanged') {
          Alert.alert('A restore did not finish', 'Your records have been put back as they were before it started.');
        } else if (outcome === 'restored') {
          // Its journal was still there, so the person was never told it finished.
          Alert.alert('Backup restored', 'VITA now holds exactly what the backup holds.');
        }
      });
  }, [ready, settled]);
  const [records, setRecords] = useState<RecordsState | null>(null);
  const mayLook = settled && !deleting && !unresolved && records === null;
  useEffect(() => {
    if (mayLook) void findRecords(deviceBackupFiles).then(setRecords);
  }, [mayLook]);
  // Everything may have been deleted from the screen that said what was found, so that is no longer so.
  useEffect(() => setRecords((found) => (found === 'here' ? found : null)), [generation]);
  return { settled, records, setRecords };
}

export default function RootLayout() {
  // After a restore every provider mounts again, so nothing shows the old records.
  const generation = useDataGeneration();
  const unresolved = useRestoreUnresolved();
  // A change the app closed in the middle of is put right as its records load; say so.
  useEffect(() => onSettled((message) => Alert.alert("An earlier change didn't finish", message)), []);
  const deletion = useDeletionState();
  const { settled, records, setRecords } = useUnfinishedBusiness(deletion !== null, unresolved, generation);
  if (deletion) {
    return (
      <ThemeProvider key={generation}>
        <StatusBar style="auto" />
        <DeletionProgress state={deletion} />
      </ThemeProvider>
    );
  }
  if (!settled) return null;
  // A restore's journal can still replace the records: nothing that writes them is mounted.
  if (unresolved) {
    return (
      <ThemeProvider key={generation}>
        <StatusBar style="auto" />
        <RestoreRecovery />
      </ThemeProvider>
    );
  }
  if (records === null) return null;
  if (records !== 'here') {
    return (
      <ThemeProvider key={generation}>
        <StatusBar style="auto" />
        <MissingRecords state={records} onLooked={setRecords} />
      </ThemeProvider>
    );
  }
  return (
    <ThemeProvider key={generation}>
      <NutritionProvider>
        <WaterProvider>
          <PeptideProvider>
            {/* Journey (6.5): the lifecycle sits inside Weight, because starting a Journey writes its first weigh-in. */}
            <WeightProvider>
              <JourneyProvider>
                {/* Progress photos (6.6) belong to a Journey, so they sit inside it. */}
                <PhotosProvider>
                  <ToastProvider>
                    <RootStack />
                  </ToastProvider>
                </PhotosProvider>
              </JourneyProvider>
            </WeightProvider>
          </PeptideProvider>
        </WaterProvider>
      </NutritionProvider>
    </ThemeProvider>
  );
}
