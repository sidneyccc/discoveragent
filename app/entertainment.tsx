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
  cover: string | null;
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
  cover: string | null;
};

type Discovery = {
  id: number;
  list_key: string;
  rank: number | null;
  title: string;
  platform: string | null;
  kind: string | null;
  tags: string[];
  description: string | null;
  reason: string | null;
  heat: string | null;
  source_url: string | null;
  source_name: string | null;
  status: string;
  cover: string | null;
};

type Payload = {
  configured: boolean;
  shows: Show[];
  updates: Update[];
  due: number;
  discoveries?: { hot: Discovery[]; forYou: Discovery[]; updatedAt: number | null };
  discoverDue?: boolean;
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

// Generated anime-style poster for shows with no cover image: a themed gradient, speed lines,
// screentone dots and the title in bold brush-like type. Pure SVG, so it costs nothing to make.
const POSTER_THEMES: [string, string, string][] = [
  ['#ff7a18', '#c81d25', '#2b0a3d'], // flame
  ['#3ab0ff', '#3b37c9', '#0b1033'], // night sky
  ['#b46bff', '#6a1fb5', '#1c0630'], // spirit
  ['#2ee6a6', '#0f766e', '#04201d'], // jade
  ['#ffd166', '#e85d04', '#370617'], // sunset
  ['#ff5c8a', '#a4133c', '#25010f'], // crimson
];

function hashOf(text: string) {
  return [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
}

function escapeXml(text: string) {
  return text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] as string);
}

function posterDataUri(title: string) {
  const h = hashOf(title);
  const [a, b, c] = POSTER_THEMES[h % POSTER_THEMES.length];
  const chars = [...title.replace(/[，,：:！!？?·\s《》]/g, '')];
  const big = escapeXml(chars[0] || '?');
  const rest = escapeXml(chars.slice(0, 6).join(''));
  const lines = Array.from({ length: 14 }, (_, i) => {
    const angle = ((i * 360) / 14 + (h % 25)) * (Math.PI / 180);
    const x = 60 + Math.cos(angle) * 140;
    const y = 70 + Math.sin(angle) * 140;
    return `<line x1="60" y1="70" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#fff" stroke-opacity="0.13" stroke-width="${(i % 3) + 1.5}"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 160">
<defs><radialGradient id="g" cx="0.5" cy="0.42" r="0.75"><stop offset="0" stop-color="${a}"/><stop offset="0.55" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></radialGradient>
<pattern id="d" width="6" height="6" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="0.9" fill="#000" fill-opacity="0.22"/></pattern></defs>
<rect width="120" height="160" fill="url(#g)"/>${lines}
<rect y="104" width="120" height="56" fill="url(#d)"/>
<path d="M-5 120 L125 96" stroke="#fff" stroke-width="2" stroke-opacity="0.75"/>
<text x="60" y="92" text-anchor="middle" font-size="68" font-weight="900" font-family="'PingFang SC','Noto Sans SC','Microsoft YaHei',sans-serif" fill="#fff" stroke="#120318" stroke-width="5" paint-order="stroke" transform="skewX(-8) translate(12 0)">${big}</text>
${rest ? `<text x="60" y="142" text-anchor="middle" font-size="${rest.length > 4 ? 12 : 14}" font-weight="800" font-family="'PingFang SC','Noto Sans SC',sans-serif" fill="#fff" letter-spacing="1">${rest}</text>` : ''}
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function Cover({ uri, title, size = 'md' }: { uri: string | null; title: string; size?: 'sm' | 'md' }) {
  const [failed, setFailed] = useState(false);
  const dims = size === 'sm' ? styles.coverSm : styles.cover;
  const source = uri && !failed ? uri : posterDataUri(title);
  return <Image source={{ uri: source }} style={dims} onError={() => setFailed(true)} resizeMode="cover" />;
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
        // The weekly chart and recommendations refresh in the background too.
        if (payload.configured && payload.discoverDue) {
          const discovered = await fetch(`${apiBaseUrl}/api/entertainment`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'discover' }),
          });
          if (!cancelled && discovered.ok) apply(await discovered.json());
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

  const imageSrc = (cover: string | null | undefined) => (cover ? (cover.startsWith('/') ? `${apiBaseUrl}${cover}` : cover) : null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const runAction = async (body: Record<string, unknown>, busyKey: string) => {
    setBusyId(busyKey);
    try {
      const res = await fetch(`${apiBaseUrl}/api/entertainment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        apply(await res.json());
        // A newly followed show gets its first check right away.
        if (body.action === 'follow') {
          const crawled = await fetch(`${apiBaseUrl}/api/entertainment`, { method: 'POST' });
          if (crawled.ok) apply(await crawled.json());
        }
      }
    } catch {
      // keep the current view; the next visit retries
    } finally {
      setBusyId(null);
    }
  };

  const isNewSinceLastVisit = (iso: string) =>
    lastSeenRef.current > 0 && new Date(iso).getTime() > lastSeenRef.current;

  const renderUpdate = (u: Update) => {
    const fresh = isNewSinceLastVisit(u.first_seen_at);
    return (
      <Pressable key={u.slug} style={[styles.updateCard, styles.updateRow]} onPress={() => setExpanded(expanded === u.slug ? null : u.slug)}>
        <Cover uri={imageSrc(u.cover)} title={u.title} size="sm" />
        <View style={styles.updateBody}>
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
        </View>
      </Pressable>
    );
  };

  const renderDiscovery = (d: Discovery, showRank: boolean) => {
    const followed = d.status === 'followed';
    return (
      <View key={`${d.list_key}-${d.id}`} style={[styles.updateCard, styles.updateRow]}>
        <View>
          <Cover uri={imageSrc(d.cover)} title={d.title} size="sm" />
          {showRank && d.rank ? (
            <View style={[styles.rankBadge, d.rank <= 3 ? styles.rankBadgeTop : null]}>
              <Text style={styles.rankBadgeText}>{d.rank}</Text>
            </View>
          ) : null}
        </View>
        <View style={styles.updateBody}>
          <View style={styles.titleRow}>
            <Text style={styles.updateTitle} numberOfLines={1}>
              {d.title}
            </Text>
            {d.platform ? (
              <View style={styles.platformChip}>
                <Text style={styles.platformChipText}>{d.platform}</Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.metaText} numberOfLines={1}>
            {[...(d.tags || []), d.heat].filter(Boolean).join(' · ')}
          </Text>
          {d.description ? (
            <Text style={styles.summaryText} numberOfLines={2}>
              {d.description}
            </Text>
          ) : null}
          {d.reason ? (
            <Text style={styles.reasonText} numberOfLines={2}>
              {isZh ? '推荐理由：' : 'Why: '}
              {d.reason}
            </Text>
          ) : null}
          <View style={styles.actionRow}>
            {followed ? (
              <Text style={styles.followedText}>{isZh ? '✓ 已追番' : '✓ Following'}</Text>
            ) : (
              <Pressable
                style={styles.followButton}
                disabled={busyId != null}
                onPress={() => runAction({ action: 'follow', id: d.id }, `f${d.id}`)}
              >
                <Text style={styles.followButtonText}>
                  {busyId === `f${d.id}` ? (isZh ? '添加中…' : 'Adding…') : isZh ? '+ 追番' : '+ Follow'}
                </Text>
              </Pressable>
            )}
            {!followed ? (
              <Pressable disabled={busyId != null} onPress={() => runAction({ action: 'dismiss', id: d.id }, `d${d.id}`)} hitSlop={8}>
                <Text style={styles.dismissText}>{isZh ? '不感兴趣' : 'Not for me'}</Text>
              </Pressable>
            ) : null}
            {d.source_url ? (
              <Pressable onPress={() => openUrl(d.source_url)} hitSlop={8}>
                <Text style={styles.dismissText}>{isZh ? '来源' : 'Source'}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    );
  };

  const renderShow = (show: Show) => {
    const open = expanded === show.slug;
    return (
      <View key={show.slug} style={styles.showCard}>
        <Pressable style={styles.showRow} onPress={() => setExpanded(open ? null : show.slug)}>
          <Cover uri={imageSrc(show.cover)} title={show.title} />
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
            <View style={styles.actionRow}>
              {show.watch_url ? (
                <Pressable onPress={() => openUrl(show.watch_url)} hitSlop={8}>
                  <Text style={styles.linkText}>{isZh ? `去 ${show.platform || '官方平台'} 看 →` : 'Watch →'}</Text>
                </Pressable>
              ) : null}
              <Pressable disabled={busyId != null} onPress={() => runAction({ action: 'unfollow', slug: show.slug }, `u${show.slug}`)} hitSlop={8}>
                <Text style={styles.dismissText}>{isZh ? '取消追番' : 'Unfollow'}</Text>
              </Pressable>
            </View>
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

            {data.discoveries && (data.discoveries.hot.length || data.discoveries.forYou.length) ? (
              <>
                {data.discoveries.forYou.length ? (
                  <>
                    <View style={styles.sectionHeader}>
                      <Text style={styles.sectionTitle}>{isZh ? '为你推荐' : 'For you'}</Text>
                    </View>
                    {data.discoveries.forYou.map((d) => renderDiscovery(d, false))}
                  </>
                ) : null}
                {data.discoveries.hot.length ? (
                  <>
                    <View style={styles.sectionHeader}>
                      <Text style={styles.sectionTitle}>{isZh ? 'AI 漫剧热榜' : 'Hot AI dramas'}</Text>
                      {data.discoveries.updatedAt ? (
                        <Text style={styles.sectionMeta}>
                          {isZh ? `每周更新 · ${relativeTime(new Date(data.discoveries.updatedAt).toISOString(), true)}` : `weekly · ${relativeTime(new Date(data.discoveries.updatedAt).toISOString(), false)}`}
                        </Text>
                      ) : null}
                    </View>
                    {data.discoveries.hot.map((d) => renderDiscovery(d, true))}
                    <Text style={styles.sourceText}>
                      {isZh ? '榜单由 AI 汇总自红果漫剧热播榜、DataEye 漫剧榜等公开榜单和报道。' : 'Compiled by AI from public rankings and reports.'}
                    </Text>
                  </>
                ) : null}
              </>
            ) : data.discoverDue ? (
              <Text style={styles.emptyText}>{isZh ? '正在生成 AI 漫剧热榜和推荐…' : 'Building the chart and recommendations…'}</Text>
            ) : null}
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
  coverSm: { width: 44, height: 58, borderRadius: 6, backgroundColor: '#e2e8f0' },
  coverPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  coverPlaceholderText: { fontSize: 20, fontWeight: '800', color: '#ffffff' },
  updateRow: { flexDirection: 'row', gap: 10 },
  updateBody: { flex: 1, gap: 4 },
  rankBadge: {
    position: 'absolute',
    top: -6,
    left: -6,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 4,
    backgroundColor: '#475569',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#ffffff',
  },
  rankBadgeTop: { backgroundColor: '#e2361d' },
  rankBadgeText: { fontSize: 11, fontWeight: '800', color: '#ffffff' },
  reasonText: { fontSize: 12, color: '#7c2d12', lineHeight: 17 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 4, flexWrap: 'wrap' },
  followButton: { backgroundColor: '#0f766e', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 4 },
  followButtonText: { color: '#ffffff', fontSize: 12, fontWeight: '700' },
  followedText: { color: '#0f766e', fontSize: 12, fontWeight: '700' },
  dismissText: { color: '#94a3b8', fontSize: 12 },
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
