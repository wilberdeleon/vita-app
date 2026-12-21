import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { ToastProvider } from '../components/ui';
import { AuthProvider } from '../features/auth/AuthProvider';
import { deviceBackupFiles, recoverInterruptedRestore, useDataGeneration } from '../lib/backup';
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
 * A restore that never finished is undone before anything reads a record,
 * and the person is told. Nothing renders until that is settled.
 */
function useInterruptedRestore(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    void recoverInterruptedRestore(deviceBackupFiles)
      .catch(() => 'unknown' as const)
      .then((outcome) => {
        setSettled(true);
        if (outcome === 'unchanged') {
          Alert.alert('A restore did not finish', 'Your records have been put back as they were before it started.');
        } else if (outcome === 'unknown') {
          Alert.alert(
            "A restore couldn't be finished or undone",
            "VITA will try again the next time it opens. Please don't delete VITA in the meantime.",
          );
        }
      });
  }, []);
  return settled;
}

export default function RootLayout() {
  // After a restore every provider mounts again, so nothing shows the old records.
  const generation = useDataGeneration();
  if (!useInterruptedRestore()) return null;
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
