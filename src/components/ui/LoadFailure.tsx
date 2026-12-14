import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, Text, View } from 'react-native';
import { spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { Button } from './Button';
import { EmptyState } from './EmptyState';

type LoadFailureProps = {
  /** What could not be read, e.g. `Your food log couldn't be loaded`. */
  title: string;
  onRetry: () => void;
};

/**
 * Saved records could not be read.
 *
 * Deliberately not an empty state: the user's records may well be there, and
 * a screen offering to start fresh would be telling them otherwise.
 */
export function LoadFailure({ title, onRetry }: LoadFailureProps) {
  const { surfaces } = useTheme();
  return (
    <View style={styles.root}>
      <View style={styles.text} accessible accessibilityRole="alert">
        <Ionicons name="alert-circle-outline" size={26} color={surfaces.textSecondary} />
        <Text style={[styles.title, { color: surfaces.text }]}>{title}</Text>
        <Text style={[styles.body, { color: surfaces.textSecondary }]}>
          VITA hasn't changed or deleted anything you saved.
        </Text>
      </View>
      <Button label="Try again" variant="outline" onPress={onRetry} />
    </View>
  );
}

type MissingRecordProps = {
  isLoading: boolean;
  loadFailed: boolean;
  /** Shown only once the records are known and this one is not among them. */
  title: string;
  body?: string;
  onRetry: () => void;
};

/** For a screen about one record it cannot find: still loading, could not load, or really gone. */
export function MissingRecord({ isLoading, loadFailed, title, body, onRetry }: MissingRecordProps) {
  if (isLoading) return null;
  if (loadFailed) return <LoadFailure title="Your saved records couldn't be loaded" onRetry={onRetry} />;
  return <EmptyState icon="help-circle-outline" title={title} body={body} />;
}

const styles = StyleSheet.create({
  root: {
    alignItems: 'center',
    gap: spacing.l,
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.l,
  },
  text: {
    alignItems: 'center',
    gap: spacing.s,
  },
  title: {
    ...typography.bodyMedium,
    textAlign: 'center',
  },
  body: {
    ...typography.caption,
    textAlign: 'center',
  },
});
