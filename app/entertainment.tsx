import { ScrollView, StyleSheet, Text, View } from 'react-native';
import TopTabs from '../components/TopTabs';
import { useAppLanguage } from '../lib/language-context';

// Placeholder for upcoming entertainment content.
export default function EntertainmentScreen() {
  const { language } = useAppLanguage();
  const isZh = language === 'zh';

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <TopTabs />
      <View style={styles.emptyCard}>
        <Text style={styles.emptyTitle}>{isZh ? '娱乐' : 'Entertainment'}</Text>
        <Text style={styles.emptyText}>{isZh ? '内容即将上线。' : 'Coming soon.'}</Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#eef4fa',
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 20,
    paddingBottom: 24,
    alignItems: 'center',
  },
  emptyCard: {
    width: '100%',
    maxWidth: 760,
    alignItems: 'center',
    paddingVertical: 48,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#ffffff',
    gap: 6,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#0f172a',
  },
  emptyText: {
    fontSize: 14,
    color: '#64748b',
  },
});
