import { usePathname, useRouter } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppLanguage } from '../lib/language-context';

const TABS = [
  { route: '/', zh: '可信新闻', en: 'News' },
  { route: '/entertainment', zh: '娱乐', en: 'Entertainment' },
] as const;

// Horizontal tab bar shown at the top of each main page.
export default function TopTabs() {
  const router = useRouter();
  const pathname = usePathname();
  const { language } = useAppLanguage();
  const isZh = language === 'zh';

  return (
    <View style={styles.wrap} accessibilityRole="tablist">
      {TABS.map((tab) => {
        const active = pathname === tab.route;
        return (
          <Pressable
            key={tab.route}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => {
              if (!active) router.replace(tab.route);
            }}
            style={[styles.tab, active ? styles.tabActive : null]}
          >
            <Text style={[styles.tabText, active ? styles.tabTextActive : null]}>{isZh ? tab.zh : tab.en}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    maxWidth: 760,
    flexDirection: 'row',
    gap: 6,
    padding: 4,
    marginBottom: 16,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.75)',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 9,
    borderRadius: 999,
  },
  tabActive: {
    backgroundColor: '#0f766e',
  },
  tabText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#475569',
  },
  tabTextActive: {
    color: '#ffffff',
  },
});
