import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import TopTabs from '../components/TopTabs';
import { useAppLanguage } from '../lib/language-context';

type Episode = {
  number: number;
  title: string | null;
  aired_at: string | null;
  summary: string | null;
  url: string | null;
  first_seen_at: string;
};

type SourceStatus = { domain: string; url: string | null; status: string | null; lastRunAt: string | null; error: string | null };

type Show = {
  slug: string;
  title: string;
  kind: string;
  status: string;
  platform: string | null;
  watch_url: string | null;
  schedule: { note?: string } | null;
  premise: string | null;
  tags: string[];
  cover_url: string | null;
  latest_episode: number | null;
  latest_episode_at: string | null;
  next_season_note: string | null;
  last_checked_at: string | null;
  new_count_7d: number;
  recent_episodes: Episode[];
  sources: SourceStatus[];
};

type Update = {
  slug: string;
  title: string;
  platform: string | null;
  watch_url: string | null;
  count: number;
  latest_number: number;
  latest_title: string | null;
  latest_summary: string | null;
  latest_url: string | null;
  first_seen_at: string;
};

type Payload = {
  configured: boolean;
  shows: Show[];
  updates: Update[];
  due: number;
  lastCrawlAt?: string | null;
  generatedAt?: string;
};

const CACHE_KEY = 'discoveragent:entertainment';
const LAST_SEEN_KEY = 'discoveragent:entertainment-last-seen';
const DOMAIN_LABELS: Record<string, string> = { bangumi: 'Bangumi', bilibili: 'B站', ai_search: 'AI 搜索' };

function getApiBaseUrl() {
  const env = (process.env.EXPO_PUBLIC_API_BASE_URL || '').trim().replace(/\/$/, '');
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    const local = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
    if (local) return env || 'http://127.0.0.1:3001';
    return env && !/127\.0\.0\.1|localhost/.test(env) ? env : '';
  }
  return env || 'https://discoveragent.vercel.app';
}

function storageGet(key: string) {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(key, value);
  } catch {
    // storage full or disabled: the page still works without it
  }
}

function relativeTime(iso: string | null | undefined, isZh: boolean) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return '';
  const min = Math.round(diff / 60000);
  if (min < 1) return isZh ? '刚刚' : 'just now';
  if (min < 60) return isZh ? `${min} 分钟前` : `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return isZh ? `${h} 小时前` : `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return isZh ? `${d} 天前` : `${d}d ago`;
  return new Date(iso).toISOString().slice(0, 10);
}

const epLabel = (n: number | null | undefined, isZh: boolean) =>
  n == null ? '' : isZh ? `第 ${Number.isInteger(n) ? n : n.toFixed(1)} 集` : `Ep ${n}`;

function statusLine(show: Show, isZh: boolean) {
  const parts: string[] = [];
  if (show.status === 'finished') parts.push(isZh ? '已完结' : 'Finished');
  else if (show.status === 'upcoming') parts.push(isZh ? '即将开播' : 'Upcoming');
  if (show.latest_episode != null) {
    parts.push(isZh ? `更新至${epLabel(show.latest_episode, true).replace(/ /g, '')}` : `Up to ep ${show.latest_episode}`);
  }
  if (show.status !== 'finished' && show.schedule && show.schedule.note) parts.push(show.schedule.note);
  if (!parts.length) parts.push(isZh ? '等待首次检查' : 'Not checked yet');
  return parts.join(' · ');
}

function openUrl(url: string | null | undefined) {
  if (url) Linking.openURL(url).catch(() => {});
}

export default function EntertainmentScreen() {
  const { language } = useAppLanguage();
  const isZh = language === 'zh';
  const apiBaseUrl = getApiBaseUrl();
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const lastSeenRef = useRef<number>(0);

  const apply = useCallback((payload: Payload) => {
    setData(payload);
    storageSet(CACHE_KEY, JSON.stringify(payload));
  }, []);

  useEffect(() => {
    let cancelled = false;
    lastSeenRef.current = Number(storageGet(LAST_SEEN_KEY) || 0);
    const cached = storageGet(CACHE_KEY);
    if (cached) {
      try {
        setData(JSON.parse(cached));
        setLoading(false);
      } catch {
        // ignore a corrupt cache
      }
    }
    (async () => {
      try {
        const res = await fetch(`${apiBaseUrl}/api/entertainment?visit=1`);
        const payload: Payload = await res.json();
        if (cancelled) return;
        if (!res.ok) throw new Error((payload as any).error || `HTTP ${res.status}`);
        apply(payload);
        setLoading(false);
        // Checks that are due run quietly in the background; the list updates when they finish.
        if (payload.configured && payload.due > 0) {
          const refreshed = await fetch(`${apiBaseUrl}/api/entertainment`, { method: 'POST' });
          if (!cancelled && refreshed.ok) apply(await refreshed.json());
        }
      } catch (e) {
        if (!cancelled) {
          setLoading(false);
          if (!cached) setError(isZh ? '加载失败，请稍后再试。' : 'Could not load. Please try again later.');
        }
      } finally {
        storageSet(LAST_SEEN_KEY, String(Date.now()));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBaseUrl, apply, isZh]);

  const isNewSinceLastVisit = (iso: string) =>
    lastSeenRef.current > 0 && new Date(iso).getTime() > lastSeenRef.current;

  const renderUpdate = (u: Update) => {
    const fresh = isNewSinceLastVisit(u.first_seen_at);
    return (
      <Pressable key={u.slug} style={styles.updateCard} onPress={() => setExpanded(expanded === u.slug ? null : u.slug)}>
        <View style={styles.rowBetween}>
          <Text style={styles.updateTitle} numberOfLines={1}>
            {u.title}
          </Text>
          <View style={[styles.countBadge, fresh ? styles.countBadgeFresh : null]}>
            <Text style={[styles.countBadgeText, fresh ? styles.countBadgeTextFresh : null]}>
              {isZh ? `+${u.count} 集` : `+${u.count} ep`}
              {fresh ? (isZh ? ' · 新' : ' · new') : ''}
            </Text>
          </View>
        </View>
        <Text style={styles.metaText} numberOfLines={1}>
          {[u.platform, epLabel(u.latest_number, isZh) + (u.latest_title ? ` ${u.latest_title}` : ''), relativeTime(u.first_seen_at, isZh)]
            .filter(Boolean)
            .join(' · ')}
        </Text>
        {u.latest_summary ? (
          <Text style={styles.summaryText} numberOfLines={3}>
            {u.latest_summary}
          </Text>
        ) : null}
        {u.latest_url || u.watch_url ? (
          <Pressable onPress={() => openUrl(u.latest_url || u.watch_url)} hitSlop={8}>
            <Text style={styles.linkText}>{isZh ? '去看 →' : 'Watch →'}</Text>
          </Pressable>
        ) : null}
      </Pressable>
    );
  };

  const renderShow = (show: Show) => {
    const open = expanded === show.slug;
    return (
      <View key={show.slug} style={styles.showCard}>
        <Pressable style={styles.showRow} onPress={() => setExpanded(open ? null : show.slug)}>
          {show.cover_url ? (
            <Image source={{ uri: show.cover_url }} style={styles.cover} />
          ) : (
            <View style={[styles.cover, styles.coverPlaceholder]}>
              <Text style={styles.coverPlaceholderText}>{show.title.slice(0, 1)}</Text>
            </View>
          )}
          <View style={styles.showInfo}>
            <View style={styles.titleRow}>
              <Text style={styles.showTitle} numberOfLines={1}>
                {show.title}
              </Text>
              {show.platform ? (
                <View style={styles.platformChip}>
                  <Text style={styles.platformChipText}>{show.platform}</Text>
                </View>
              ) : null}
              {show.kind === 'ai_drama' ? (
                <View style={[styles.platformChip, styles.aiChip]}>
                  <Text style={[styles.platformChipText, styles.aiChipText]}>AI 漫剧</Text>
                </View>
              ) : null}
            </View>
            <Text style={styles.metaText} numberOfLines={2}>
              {statusLine(show, isZh)}
            </Text>
            {show.status === 'finished' && show.next_season_note ? (
              <Text style={styles.noteText} numberOfLines={2}>
                {show.next_season_note}
              </Text>
            ) : null}
          </View>
          <Text style={styles.chevron}>{open ? '⌃' : '⌄'}</Text>
        </Pressable>
        {open ? (
          <View style={styles.details}>
            {show.premise ? (
              <>
                <Text style={styles.detailHeading}>{isZh ? '这部讲什么' : 'What it is about'}</Text>
                <Text style={styles.detailText}>{show.premise}</Text>
              </>
            ) : null}
            {show.recent_episodes.length ? (
              <>
                <Text style={styles.detailHeading}>{isZh ? '最近几集' : 'Recent episodes'}</Text>
                {show.recent_episodes.slice(0, 5).map((ep) => (
                  <Pressable key={ep.number} onPress={() => openUrl(ep.url)} disabled={!ep.url} style={styles.episodeRow}>
                    <Text style={styles.episodeTitle} numberOfLines={1}>
                      {epLabel(ep.number, isZh)}
                      {ep.title ? ` · ${ep.title}` : ''}
                      {ep.aired_at ? `  ${ep.aired_at.slice(0, 10)}` : ''}
                    </Text>
                    {ep.summary ? (
                      <Text style={styles.episodeSummary} numberOfLines={3}>
                        {ep.summary}
                      </Text>
                    ) : null}
                  </Pressable>
                ))}
              </>
            ) : null}
            <Text style={styles.sourceText}>
              {(isZh ? '来源：' : 'Sources: ') +
                show.sources
                  .map((s) => `${DOMAIN_LABELS[s.domain] || s.domain}${s.status === 'ok' ? ' ✓' : s.status === 'error' ? ' ✗' : ''}`)
                  .join('  ') +
                (show.last_checked_at ? (isZh ? ` · 检查于 ${relativeTime(show.last_checked_at, true)}` : ` · checked ${relativeTime(show.last_checked_at, false)}`) : '')}
            </Text>
            {show.watch_url ? (
              <Pressable onPress={() => openUrl(show.watch_url)} hitSlop={8}>
                <Text style={styles.linkText}>{isZh ? `去 ${show.platform || '官方平台'} 看 →` : 'Watch →'}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <TopTabs />
      <View style={styles.page}>
        {loading && !data ? (
          <View style={styles.centerCard}>
            <ActivityIndicator color="#0f766e" />
          </View>
        ) : error && !data ? (
          <View style={styles.centerCard}>
            <Text style={styles.metaText}>{error}</Text>
          </View>
        ) : data && !data.configured ? (
          <View style={styles.centerCard}>
            <Text style={styles.metaText}>{isZh ? '数据库还没有配置。' : 'The database is not configured yet.'}</Text>
          </View>
        ) : data ? (
          <>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>{isZh ? '最近更新' : 'Latest updates'}</Text>
              {data.lastCrawlAt ? (
                <Text style={styles.sectionMeta}>
                  {isZh ? `检查于 ${relativeTime(data.lastCrawlAt, true)}` : `checked ${relativeTime(data.lastCrawlAt, false)}`}
                </Text>
              ) : null}
            </View>
            {data.updates.length ? (
              data.updates.map(renderUpdate)
            ) : (
              <Text style={styles.emptyText}>{isZh ? '最近 7 天没有新集。' : 'No new episodes in the last 7 days.'}</Text>
            )}

            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>{isZh ? '我的追番' : 'Following'}</Text>
              <Text style={styles.sectionMeta}>{isZh ? `${data.shows.length} 部` : `${data.shows.length} shows`}</Text>
            </View>
            {data.shows.map(renderShow)}
          </>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#eef4fa' },
  content: { paddingHorizontal: 14, paddingTop: 20, paddingBottom: 32, alignItems: 'center' },
  page: { width: '100%', maxWidth: 760 },
  centerCard: {
    alignItems: 'center',
    paddingVertical: 48,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#ffffff',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    marginTop: 14,
    marginBottom: 8,
  },
  sectionTitle: { fontSize: 17, fontWeight: '700', color: '#0f172a' },
  sectionMeta: { fontSize: 12, color: '#64748b' },
  emptyText: { fontSize: 13, color: '#64748b', paddingVertical: 8 },
  updateCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    padding: 12,
    marginBottom: 8,
    gap: 4,
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  updateTitle: { fontSize: 15, fontWeight: '700', color: '#0f172a', flexShrink: 1 },
  countBadge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, backgroundColor: '#e2e8f0' },
  countBadgeFresh: { backgroundColor: '#0f766e' },
  countBadgeText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  countBadgeTextFresh: { color: '#ffffff' },
  metaText: { fontSize: 13, color: '#475569' },
  summaryText: { fontSize: 13, color: '#334155', lineHeight: 19 },
  noteText: { fontSize: 12, color: '#b45309' },
  linkText: { fontSize: 13, fontWeight: '600', color: '#0f766e', marginTop: 2 },
  showCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    marginBottom: 8,
    overflow: 'hidden',
  },
  showRow: { flexDirection: 'row', alignItems: 'center', padding: 10, gap: 10 },
  cover: { width: 48, height: 64, borderRadius: 6, backgroundColor: '#e2e8f0' },
  coverPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  coverPlaceholderText: { fontSize: 18, fontWeight: '700', color: '#64748b' },
  showInfo: { flex: 1, gap: 3 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  showTitle: { fontSize: 15, fontWeight: '700', color: '#0f172a', flexShrink: 1 },
  platformChip: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1, backgroundColor: '#e0f2fe' },
  platformChipText: { fontSize: 11, color: '#0369a1', fontWeight: '600' },
  aiChip: { backgroundColor: '#f3e8ff' },
  aiChipText: { color: '#7e22ce' },
  chevron: { fontSize: 16, color: '#94a3b8', paddingHorizontal: 4 },
  details: { paddingHorizontal: 12, paddingBottom: 12, gap: 6, borderTopWidth: 1, borderTopColor: '#f1f5f9' },
  detailHeading: { fontSize: 13, fontWeight: '700', color: '#0f172a', marginTop: 8 },
  detailText: { fontSize: 13, color: '#334155', lineHeight: 19 },
  episodeRow: { paddingVertical: 4, gap: 2 },
  episodeTitle: { fontSize: 13, color: '#0f172a', fontWeight: '600' },
  episodeSummary: { fontSize: 12, color: '#475569', lineHeight: 18 },
  sourceText: { fontSize: 11, color: '#94a3b8', marginTop: 6 },
});
