import { View, Text, StyleSheet, TouchableOpacity, Platform, ScrollView, TextInput, Animated, Easing, ActivityIndicator, useWindowDimensions, Modal } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { FaMicrophone, FaStop, FaTv, FaRegCompass } from 'react-icons/fa';
import { SiCnn, SiNeteasecloudmusic, SiReddit, SiSinaweibo, SiYcombinator } from 'react-icons/si';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppLanguage } from '../lib/language-context';
import TopTabs from '../components/TopTabs';

function renderInlineBold(line: string) {
  const parts = line.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    const isBold = part.startsWith('**') && part.endsWith('**') && part.length > 4;
    if (isBold) {
      return (
        <Text key={`bold-${idx}`} style={styles.richTextBold}>
          {part.slice(2, -2)}
        </Text>
      );
    }
    return <Text key={`txt-${idx}`}>{part}</Text>;
  });
}

function renderRichText(text: string) {
  const lines = text.split('\n');
  return (
    <View style={styles.richTextContainer}>
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return <View key={`sp-${idx}`} style={styles.richTextSpacer} />;
        }

        if (trimmed === '---') {
          return <View key={`hr-${idx}`} style={styles.richTextDivider} />;
        }

        if (trimmed.startsWith('#### ')) {
          return (
            <Text key={`h4-${idx}`} style={styles.richTextH4}>
              {renderInlineBold(trimmed.slice(5))}
            </Text>
          );
        }

        if (trimmed.startsWith('### ')) {
          return (
            <Text key={`h3-${idx}`} style={styles.richTextH3}>
              {renderInlineBold(trimmed.slice(4))}
            </Text>
          );
        }

        if (trimmed.startsWith('- ')) {
          return (
            <View key={`b-${idx}`} style={styles.richTextBulletRow}>
              <Text style={styles.richTextBullet}>•</Text>
              <Text style={styles.richTextBulletText}>{renderInlineBold(trimmed.slice(2))}</Text>
            </View>
          );
        }

        const numberedMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
        if (numberedMatch) {
          return (
            <View key={`n-${idx}`} style={styles.richTextBulletRow}>
              <Text style={styles.richTextNumber}>{numberedMatch[1]}.</Text>
              <Text style={styles.richTextBulletText}>{renderInlineBold(numberedMatch[2])}</Text>
            </View>
          );
        }

        return (
          <Text key={`p-${idx}`} style={styles.richTextParagraph}>
            {renderInlineBold(line)}
          </Text>
        );
      })}
    </View>
  );
}

function splitRankedClusters(text: string) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const numberedBlocks = Array.from(normalized.matchAll(/(?:^|\n)(\d+[.)]\s[\s\S]*?)(?=\n\d+[.)]\s|$)/g))
    .map((m) => (m[1] || '').trim())
    .filter(Boolean);
  if (numberedBlocks.length) return numberedBlocks;

  const headingBlocks = Array.from(normalized.matchAll(/(?:^|\n)(#{2,4}\s[^\n]+[\s\S]*?)(?=\n#{2,4}\s|$)/g))
    .map((m) => (m[1] || '').trim())
    .filter(Boolean);
  if (headingBlocks.length) return headingBlocks;

  const titledBlocks = Array.from(normalized.matchAll(/(?:^|\n)(Title:\s[^\n]+[\s\S]*?)(?=\nTitle:\s|$)/g))
    .map((m) => (m[1] || '').trim())
    .filter(Boolean);
  if (titledBlocks.length) return titledBlocks;

  return [normalized];
}

type ParsedNewsCard = { title: string; sources: string[]; latest: Date | null; latestRaw: string; bullets: string[] };

// Turns "2026-12-10 14:59 UTC" style stamps into a Date (only when the zone is UTC/GMT/Z).
function parseStamp(raw: string): Date | null {
  const match = String(raw || '').match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?\s*(UTC|GMT|Z)?/i);
  if (!match) return null;
  if (!match[3]) return null;
  const date = new Date(`${match[1]}T${match[2]}:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatRelativeTime(date: Date, isZh: boolean, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - date.getTime()) / 60000));
  if (minutes < 60) return isZh ? `${Math.max(1, minutes)} 分钟前` : `${Math.max(1, minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return isZh ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.round(hours / 24);
  return isZh ? `${days} 天前` : `${days}d ago`;
}

// Parses one ranked-news block ("1. Title: ...", "Sources: ...", "Latest: ...", bullets) into fields.
// Also accepts the older format with "Source count", "Source Dates" and "Generated At" lines.
function parseNewsCard(text: string): ParsedNewsCard {
  const card: ParsedNewsCard = { title: '', sources: [], latest: null, latestRaw: '', bullets: [] };
  const stampCandidates: string[] = [];
  String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .forEach((rawLine) => {
      const line = rawLine.trim().replace(/^\d+[.)]\s+/, '').replace(/^#{1,4}\s+/, '').replace(/\*\*/g, '');
      if (!line) return;
      const field = line.match(/^-?\s*(Title|标题|Sources|来源|Source count|来源数量|Source Dates|来源日期|来源时间|Latest|最新|最新时间|Generated At|生成时间)\s*[:：]\s*(.*)$/i);
      if (field) {
        const key = field[1].toLowerCase();
        const value = field[2].trim();
        if (key === 'title' || key === '标题') card.title = value;
        else if (key === 'sources' || key === '来源') card.sources = value.split(/[,，、]/).map((v) => v.trim()).filter(Boolean);
        else if (key === 'latest' || key === '最新' || key === '最新时间') stampCandidates.unshift(value);
        else if (key.includes('date') || key.includes('日期') || key === '来源时间') stampCandidates.push(...value.split(/[;；]/));
        return;
      }
      const bullet = line.match(/^[-*•]\s+(.*)$/);
      if (bullet) card.bullets.push(bullet[1].trim());
      else if (!card.title) card.title = line;
      else card.bullets.push(line);
    });
  for (const candidate of stampCandidates) {
    const date = parseStamp(candidate);
    if (date && (!card.latest || date > card.latest)) card.latest = date;
    if (!card.latestRaw && /\d{4}-\d{2}-\d{2}/.test(candidate)) card.latestRaw = candidate.replace(/^[^=]*=/, '').trim();
  }
  return card;
}

// "- [Source Date: 2026-12-10 14:59 UTC] Headline" -> "- Headline · 3h ago"
function tidySourceSummary(summary: string, isZh: boolean) {
  return String(summary || '')
    .split('\n')
    .map((line) =>
      line.replace(/\[(?:Source Date|来源日期|来源时间)\s*[:：]\s*([^\]]*)\]\s*/i, (_m, stamp: string) => {
        const date = parseStamp(stamp);
        return date ? `\u0000${formatRelativeTime(date, isZh)}\u0000` : '';
      })
    )
    .map((line) => {
      const parts = line.split('\u0000');
      return parts.length === 3 ? `${parts[0]}${parts[2]} · ${parts[1]}` : line;
    })
    .join('\n');
}

function formatGeneratedTimestamp(value: string, locale: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale || undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function sourceBadge(label: string, backgroundColor: string, color = '#fff') {
  return (
    <View style={[styles.sourceBadge, { backgroundColor }]}>
      <Text style={[styles.sourceBadgeText, { color }]}>{label}</Text>
    </View>
  );
}

const DEFAULT_SELECTED_SOURCES = [
  'Reuters',
  'AP News',
  'BBC',
  'NPR',
  'Weibo',
  'CNN',
  '网易',
  'CCTV',
  'Hacker News',
  'Reddit',
  'Stack Overflow',
  'Wikipedia',
];
// Keep the last digest for up to 3 days so the page can render instantly even when it is
// out of date; whether it is "fresh enough" depends on how often the app is used.
const WORKFLOW_CLIENT_CACHE_KEEP_MS = 72 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const VISIT_LOG_KEY = 'discoveragent:visits';
const VISIT_LOG_WINDOW_MS = 7 * DAY_MS;
const VISIT_DEDUPE_MS = 30 * 60 * 1000;

// Mirrors getFreshnessPolicy() in backend/api-core.js:
// visited on >= 3 of the last 7 days (or >= 3 times today) -> refresh every 12h, else every 24h.
function getUsageMaxAgeMs(visits: number[], now = Date.now()) {
  const recent = visits.filter((ts) => now - ts <= VISIT_LOG_WINDOW_MS);
  const visits24h = recent.filter((ts) => now - ts <= DAY_MS).length;
  const activeDays = new Set(recent.map((ts) => Math.floor((now - ts) / DAY_MS))).size;
  return activeDays >= 3 || visits24h >= 3 ? 12 * HOUR_MS : 24 * HOUR_MS;
}

// Reads a newline-delimited JSON stream from /api/source-workflow, calling onEvent for each
// progress event, and resolves with the final result. Aborts if nothing arrives for idleMs.
async function readWorkflowStream(res: Response, onEvent: (event: any) => void, idleMs = 60000) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: any = null;
  const readWithIdleTimeout = () =>
    Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Object.assign(new Error('stream idle'), { name: 'AbortError' })), idleMs)
      ),
    ]);
  const handleLine = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'result') result = event.data;
    else if (event.type === 'error') throw new Error(event.error || 'Refresh failed.');
    else onEvent(event);
  };
  try {
    while (true) {
      const { value, done } = await readWithIdleTimeout();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    handleLine(buffer);
  } finally {
    reader.cancel().catch(() => {});
  }
  if (!result) throw new Error('Refresh ended before finishing.');
  return result;
}

// "Learn more" details persist in localStorage so re-opening a story is instant even after a reload.
const NEWS_DETAIL_STORE_KEY = 'discoveragent:news-details';
const NEWS_DETAIL_KEEP_MS = 72 * 60 * 60 * 1000;
const NEWS_DETAIL_MAX_ENTRIES = 60;

function canUseLocalStorage() {
  return Platform.OS === 'web' && typeof window !== 'undefined' && !!window.localStorage;
}

function loadStoredNewsDetails(now = Date.now()): Map<string, string> {
  const map = new Map<string, string>();
  if (!canUseLocalStorage()) return map;
  try {
    const raw = JSON.parse(window.localStorage.getItem(NEWS_DETAIL_STORE_KEY) || '{}');
    Object.entries(raw || {})
      .filter(([, v]: [string, any]) => v && typeof v.text === 'string' && now - Number(v.ts) < NEWS_DETAIL_KEEP_MS)
      .sort((a: any, b: any) => Number(a[1].ts) - Number(b[1].ts))
      .forEach(([k, v]: [string, any]) => map.set(k, v.text));
  } catch {
    // Ignore corrupt storage.
  }
  return map;
}

function storeNewsDetail(key: string, text: string, now = Date.now()) {
  if (!canUseLocalStorage()) return;
  try {
    const raw = JSON.parse(window.localStorage.getItem(NEWS_DETAIL_STORE_KEY) || '{}') || {};
    raw[key] = { ts: now, text };
    const kept = Object.entries(raw)
      .filter(([, v]: [string, any]) => v && now - Number(v.ts) < NEWS_DETAIL_KEEP_MS)
      .sort((a: any, b: any) => Number(b[1].ts) - Number(a[1].ts))
      .slice(0, NEWS_DETAIL_MAX_ENTRIES);
    window.localStorage.setItem(NEWS_DETAIL_STORE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or unavailable: the in-memory cache still works.
  }
}

function recordLocalVisit(now = Date.now()): number[] {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.localStorage) return [now];
  try {
    const raw = JSON.parse(window.localStorage.getItem(VISIT_LOG_KEY) || '[]');
    const visits: number[] = (Array.isArray(raw) ? raw : [])
      .map(Number)
      .filter((ts: number) => Number.isFinite(ts) && now - ts <= VISIT_LOG_WINDOW_MS);
    if (!visits.length || now - visits[visits.length - 1] > VISIT_DEDUPE_MS) visits.push(now);
    window.localStorage.setItem(VISIT_LOG_KEY, JSON.stringify(visits));
    return visits;
  } catch {
    return [now];
  }
}

export default function HomeScreen() {
  const { width: viewportWidth } = useWindowDimensions();
  const { language, preferredLocale } = useAppLanguage();
  const isZh = language === 'zh';
  const isMobileClusterLayout = viewportWidth < 760;
  const envApiBaseUrl = (process.env.EXPO_PUBLIC_API_BASE_URL || '').trim();
  const isLocalWebHost =
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
  const localApiBaseUrl = 'http://127.0.0.1:3001';
  const fallbackHostedApiBaseUrl = 'https://discoveragent.vercel.app';
  const normalizedEnvApiBaseUrl = envApiBaseUrl.replace(/\/$/, '');
  const envLooksLocal =
    normalizedEnvApiBaseUrl.includes('127.0.0.1') ||
    normalizedEnvApiBaseUrl.includes('localhost') ||
    normalizedEnvApiBaseUrl.includes('::1');
  const envLooksPlaceholder =
    normalizedEnvApiBaseUrl.includes('<your-vercel-project>') ||
    normalizedEnvApiBaseUrl.includes('your-vercel-project');

  const apiBaseUrl = (
    isLocalWebHost
      ? normalizedEnvApiBaseUrl || localApiBaseUrl
      : normalizedEnvApiBaseUrl && !envLooksLocal && !envLooksPlaceholder
        ? normalizedEnvApiBaseUrl
        : ''
  ).replace(/\/$/, '');
  const preferredLanguage = preferredLocale;

  const [question, setQuestion] = useState('');
  const [submittedQuestion, setSubmittedQuestion] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isTranscribingVoice, setIsTranscribingVoice] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const [categorizedResult, setCategorizedResult] = useState('');
  const [categorizeError, setCategorizeError] = useState('');
  const [isAllSourcesLoading, setIsAllSourcesLoading] = useState(false);
  const [isBackgroundRefreshing, setIsBackgroundRefreshing] = useState(false);
  const [streamProgress, setStreamProgress] = useState<{ ready: number; total: number } | null>(null);
  const [allSourcesError, setAllSourcesError] = useState('');
  const [allSourceSummaries, setAllSourceSummaries] = useState<Array<{
    name: string;
    url: string;
    summary: string;
    error: string;
    isDisplayable?: boolean;
    unusableReason?: string;
  }>>([]);
  const [clusteredSourcesResult, setClusteredSourcesResult] = useState('');
  const [clusteredSourcesMeta, setClusteredSourcesMeta] = useState('');
  const [workflowGeneratedAt, setWorkflowGeneratedAt] = useState('');
  const [showSourceSummaries, setShowSourceSummaries] = useState(false);
  const [selectedRankedNewsIndex, setSelectedRankedNewsIndex] = useState<number | null>(null);
  const [isNewsDetailLoading, setIsNewsDetailLoading] = useState(false);
  const [newsDetailText, setNewsDetailText] = useState('');
  const [newsDetailError, setNewsDetailError] = useState('');
  const [sourceViewportWidth, setSourceViewportWidth] = useState(0);
  const [sourceContentWidth, setSourceContentWidth] = useState(0);
  const [isSourceListInteracting, setIsSourceListInteracting] = useState(false);
  const newsDetailCacheRef = useRef<Map<string, string> | null>(null);
  if (newsDetailCacheRef.current === null) newsDetailCacheRef.current = loadStoredNewsDetails();
  const setNewsDetailCache = (key: string, text: string) => {
    newsDetailCacheRef.current!.set(key, text);
    storeNewsDetail(key, text);
  };
  const newsDetailInFlightRef = useRef<Map<string, Promise<string>>>(new Map());
  const recognitionRef = useRef<any>(null);
  const mediaRecorderRef = useRef<any>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const sourceScrollRef = useRef<ScrollView | null>(null);
  const sourceAutoScrollOffsetRef = useRef(0);
  const sourceAutoScrollRafRef = useRef<number | null>(null);
  const sourceAutoScrollLastTsRef = useRef(0);
  const sourceInteractionTimeoutRef = useRef<any>(null);
  const workflowRequestSeqRef = useRef(0);
  // Timestamp of the digest on screen: older data (local cache, a slow request) never replaces it.
  const shownGeneratedAtRef = useRef(0);
  const manualRefreshInFlightRef = useRef(false);
  const waveFlow = useRef(new Animated.Value(0)).current;
  const waveSwell = useRef(new Animated.Value(0)).current;
  const waveDrift = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const flowAnim = Animated.loop(
      Animated.sequence([
        Animated.timing(waveFlow, {
          toValue: 1,
          duration: 8200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: false,
        }),
        Animated.timing(waveFlow, {
          toValue: 0,
          duration: 8200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: false,
        }),
      ])
    );

    const swellAnim = Animated.loop(
      Animated.sequence([
        Animated.timing(waveSwell, {
          toValue: 1,
          duration: 6400,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: false,
        }),
        Animated.timing(waveSwell, {
          toValue: 0,
          duration: 6400,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: false,
        }),
      ])
    );

    const driftAnim = Animated.loop(
      Animated.sequence([
        Animated.timing(waveDrift, {
          toValue: 1,
          duration: 11200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: false,
        }),
        Animated.timing(waveDrift, {
          toValue: 0,
          duration: 11200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: false,
        }),
      ])
    );

    flowAnim.start();
    swellAnim.start();
    driftAnim.start();

    return () => {
      flowAnim.stop();
      swellAnim.stop();
      driftAnim.stop();
    };
  }, [waveDrift, waveFlow, waveSwell]);

  useEffect(() => {
    if (sourceContentWidth <= sourceViewportWidth + 8) return;

    const speedPxPerSecond = 9;
    const tick = (timestamp: number) => {
      if (isSourceListInteracting) return;

      const maxOffset = Math.max(0, sourceContentWidth - sourceViewportWidth);
      if (sourceAutoScrollLastTsRef.current === 0) {
        sourceAutoScrollLastTsRef.current = timestamp;
      }
      const deltaSec = Math.max(0, (timestamp - sourceAutoScrollLastTsRef.current) / 1000);
      sourceAutoScrollLastTsRef.current = timestamp;

      let nextOffset = sourceAutoScrollOffsetRef.current + speedPxPerSecond * deltaSec;
      if (nextOffset > maxOffset) {
        nextOffset = 0;
      }

      sourceAutoScrollOffsetRef.current = nextOffset;
      sourceScrollRef.current?.scrollTo({ x: nextOffset, animated: false });
      sourceAutoScrollRafRef.current = requestAnimationFrame(tick);
    };

    sourceAutoScrollRafRef.current = requestAnimationFrame(tick);

    return () => {
      if (sourceAutoScrollRafRef.current !== null) {
        cancelAnimationFrame(sourceAutoScrollRafRef.current);
      }
      sourceAutoScrollRafRef.current = null;
      sourceAutoScrollLastTsRef.current = 0;
    };
  }, [isSourceListInteracting, sourceContentWidth, sourceViewportWidth]);

  useEffect(() => {
    return () => {
      if (sourceInteractionTimeoutRef.current) {
        clearTimeout(sourceInteractionTimeoutRef.current);
      }
    };
  }, []);

  const markSourceListInteraction = () => {
    setIsSourceListInteracting(true);
    if (sourceInteractionTimeoutRef.current) {
      clearTimeout(sourceInteractionTimeoutRef.current);
    }
    sourceInteractionTimeoutRef.current = setTimeout(() => {
      setIsSourceListInteracting(false);
      sourceAutoScrollLastTsRef.current = 0;
    }, 1400);
  };

  const bubbleOneStyle = {
    transform: [
      {
        translateX: waveFlow.interpolate({
          inputRange: [0, 1],
          outputRange: [-26, 34],
        }),
      },
      {
        translateY: waveSwell.interpolate({
          inputRange: [0, 1],
          outputRange: [-8, 10],
        }),
      },
    ],
    opacity: waveSwell.interpolate({
      inputRange: [0, 1],
      outputRange: [0.24, 0.5],
    }),
  };

  const bubbleTwoStyle = {
    transform: [
      {
        translateX: waveDrift.interpolate({
          inputRange: [0, 1],
          outputRange: [34, -30],
        }),
      },
      {
        translateY: waveFlow.interpolate({
          inputRange: [0, 1],
          outputRange: [10, -8],
        }),
      },
      {
        scaleX: waveSwell.interpolate({
          inputRange: [0, 1],
          outputRange: [1.03, 0.96],
        }),
      },
    ],
    opacity: waveSwell.interpolate({
      inputRange: [0, 1],
      outputRange: [0.2, 0.44],
    }),
  };

  const bubbleThreeStyle = {
    transform: [
      {
        translateX: waveDrift.interpolate({
          inputRange: [0, 1],
          outputRange: [-18, 24],
        }),
      },
      {
        translateY: waveFlow.interpolate({
          inputRange: [0, 1],
          outputRange: [-12, 14],
        }),
      },
      {
        scaleX: waveSwell.interpolate({
          inputRange: [0, 1],
          outputRange: [0.95, 1.05],
        }),
      },
    ],
    opacity: waveSwell.interpolate({
      inputRange: [0, 1],
      outputRange: [0.16, 0.36],
    }),
  };

  const appendToQuestion = (newText: string) => {
    const trimmed = newText.trim();
    if (!trimmed) return;
    setQuestion((prev) => (prev.trim() ? `${prev.trim()} ${trimmed}` : trimmed));
  };

  const sources = [
    { name: 'Reuters', url: 'https://www.reuters.com', icon: sourceBadge('R', '#FF6F20') },
    { name: 'AP News', url: 'https://apnews.com', icon: sourceBadge('AP', '#111') },
    { name: 'BBC', url: 'https://www.bbc.com/news', icon: sourceBadge('BBC', '#000') },
    { name: 'NPR', url: 'https://www.npr.org', icon: sourceBadge('NPR', '#D62020') },
    { name: 'Weibo', url: 'https://weibo.com', icon: <SiSinaweibo size={32} color="#E6162D" /> },
    { name: 'CNN', url: 'https://www.cnn.com', icon: <SiCnn size={32} color="#CC0000" /> },
    { name: '网易', url: 'https://www.163.com', icon: <SiNeteasecloudmusic size={32} color="#D71920" /> },
    { name: 'CCTV', url: 'https://english.cctv.com', icon: <FaTv size={32} color="#C8102E" /> },
    { name: 'Hacker News', url: 'https://news.ycombinator.com', icon: <SiYcombinator size={32} color="#FF6600" /> },
    { name: 'Reddit', url: 'https://www.reddit.com', icon: <SiReddit size={32} color="#FF4500" /> },
  ];

  const isIOSWeb =
    Platform.OS === 'web' &&
    typeof navigator !== 'undefined' &&
    /iPad|iPhone|iPod/.test(navigator.userAgent);

  const canStreamWorkflow =
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    typeof (window as any).ReadableStream !== 'undefined' &&
    typeof (window as any).TextDecoder !== 'undefined';

  const getWorkflowClientCacheKey = () => `discoveragent:source-workflow:${preferredLanguage}`;

  const readWorkflowClientCache = () => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.localStorage) return null;

    try {
      const raw = window.localStorage.getItem(getWorkflowClientCacheKey());
      if (!raw) return null;

      const parsed = JSON.parse(raw);
      const ts = typeof parsed?.ts === 'number' ? parsed.ts : 0;
      const data = parsed?.data;
      if (!ts || !data) return null;

      if (Date.now() - ts >= WORKFLOW_CLIENT_CACHE_KEEP_MS) {
        window.localStorage.removeItem(getWorkflowClientCacheKey());
        return null;
      }

      return { ts, data };
    } catch {
      return null;
    }
  };

  const writeWorkflowClientCache = (data: any) => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.localStorage) return;

    try {
      window.localStorage.setItem(
        getWorkflowClientCacheKey(),
        JSON.stringify({
          ts: Date.now(),
          data,
        })
      );
    } catch {
      // Ignore storage failures and continue with in-memory state.
    }
  };

  // Top stories' "Learn more" details are pre-generated on the server; keep them so taps are instant.
  const seedNewsDetail = (card: unknown, detail: unknown) => {
    if (typeof card !== 'string' || typeof detail !== 'string' || !card.trim() || !detail.trim()) return;
    setNewsDetailCache(getNewsDetailCacheKey(card.trim()), detail);
  };

  const applyWorkflowResponse = (data: any, cacheHitOverride?: boolean) => {
    const generatedTs = typeof data?.generatedAt === 'string' ? Date.parse(data.generatedAt) || 0 : 0;
    if (generatedTs && generatedTs < shownGeneratedAtRef.current) return; // never go back to older news
    if (generatedTs) shownGeneratedAtRef.current = generatedTs;
    if (Array.isArray(data?.newsDetails)) {
      data.newsDetails.forEach((entry: any) => seedNewsDetail(entry?.card, entry?.detail));
    }
    const summaries = Array.isArray(data?.sourceSummaries) ? data.sourceSummaries : [];
    setAllSourceSummaries(summaries);
    setWorkflowGeneratedAt(typeof data?.generatedAt === 'string' ? data.generatedAt : '');
    setClusteredSourcesResult(
      typeof data?.clustered === 'string' && data.clustered.trim() ? data.clustered.trim() : ''
    );

    const meta = data?.meta || {};
    const fetchedCount = typeof meta.fetchedCount === 'number' ? meta.fetchedCount : summaries.length;
    const totalSources = typeof meta.totalSources === 'number' ? meta.totalSources : summaries.length;
    const hiddenCount = typeof meta.hiddenCount === 'number' ? meta.hiddenCount : 0;
    const cacheHit = typeof cacheHitOverride === 'boolean' ? cacheHitOverride : Boolean(data?.cache?.hit);
    void cacheHit;
    const shownCount = Math.max(0, fetchedCount - hiddenCount);
    setClusteredSourcesMeta(isZh
      ? `${shownCount}/${totalSources} 个来源可用` + (totalSources - shownCount > 0 ? ` · ${totalSources - shownCount} 个暂不可用` : '')
      : `${shownCount}/${totalSources} sources available` + (totalSources - shownCount > 0 ? ` · ${totalSources - shownCount} unavailable` : '')
    );
  };

  const canUseSpeechRecognition =
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  const canUseAudioRecording =
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    !!(window as any).MediaRecorder;
  const canUseVoiceInput = canUseSpeechRecognition || canUseAudioRecording;
  const rankedClusterCards = splitRankedClusters(clusteredSourcesResult);
  const displayableSourceSummaries = allSourceSummaries.filter(
    (item) => !item.error && item.isDisplayable !== false && item.summary
  );

  // Keep identical to buildNewsDetailPrompt() in backend/api-core.js (server pre-generates the top 3).
  const buildNewsDetailPrompt = (newsItemText: string) => `
${isZh ? '你是一位新闻分析助手，帮助用户理解一条被选中的新闻。' : 'You are helping the user understand a ranked news item.'}

${isZh ? '用户选中的新闻内容：' : 'Ranked news item selected by user:'}
${newsItemText}

${isZh ? '任务：' : 'Task:'}
${isZh ? '1) 只提供事实性信息，不要提出新问题、建议、观点或洞察。' : '1) Provide factual information only. Do not pose new questions, suggestions, opinions, or insights.'}
${isZh ? '2) 尽可能详细地补充事件背景、时间线、涉及方、公开数据与已知进展。' : '2) Add as much detail as possible: background, timeline, involved parties, public data, and known developments.'}
${isZh ? '3) 使用清晰结构输出：概述、关键事实、时间线、当前状态、不确定信息。' : '3) Use a clear structure: overview, key facts, timeline, current status, and uncertainties.'}
${isZh ? '4) 不要做价值判断，不要提供行动建议。' : '4) Do not make value judgments and do not provide recommendations.'}
${isZh ? '5) 必须使用简体中文输出。' : '5) Output must be in English.'}
`.trim();

  const getNewsDetailCacheKey = useCallback(
    (newsItemText: string) => `${preferredLanguage || (isZh ? 'zh-CN' : 'en-US')}::${newsItemText}`,
    [preferredLanguage, isZh]
  );

  const fetchNewsDetail = useCallback(async (newsItemText: string) => {
    const trimmed = String(newsItemText || '').trim();
    if (!trimmed) {
      return isZh ? '未返回该新闻的详细内容。' : 'No detail returned for this news item.';
    }

    const cacheKey = getNewsDetailCacheKey(trimmed);
    const cachedText = newsDetailCacheRef.current!.get(cacheKey);
    if (cachedText) return cachedText;

    const existingInFlight = newsDetailInFlightRef.current.get(cacheKey);
    if (existingInFlight) return existingInFlight;

    const requestPromise = (async () => {
      const prompt = buildNewsDetailPrompt(trimmed);
      let res: Response;
      try {
        res = await fetch(`${apiBaseUrl}/api/ask`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ question: prompt }),
        });
      } catch {
        if (apiBaseUrl === localApiBaseUrl) {
          res = await fetch(`${fallbackHostedApiBaseUrl}/api/ask`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ question: prompt }),
          });
        } else {
          throw new Error('ask-fetch-failed');
        }
      }

      const data = await res.json();
      if (!res.ok) {
        const message = typeof data?.error === 'string' ? data.error : 'Failed to fetch news detail.';
        throw new Error(message);
      }

      const answer = typeof data?.answer === 'string' ? data.answer.trim() : '';
      const detailText = answer || (isZh ? '未返回该新闻的详细内容。' : 'No detail returned for this news item.');
      setNewsDetailCache(cacheKey, detailText);
      return detailText;
    })();

    newsDetailInFlightRef.current.set(cacheKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      newsDetailInFlightRef.current.delete(cacheKey);
    }
  }, [apiBaseUrl, fallbackHostedApiBaseUrl, getNewsDetailCacheKey, isZh, localApiBaseUrl]);

  const stopMediaStream = () => {
    if (!mediaStreamRef.current) return;
    for (const track of mediaStreamRef.current.getTracks()) {
      track.stop();
    }
    mediaStreamRef.current = null;
  };

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = reader.result;
        if (typeof result !== 'string') {
          reject(new Error('Failed to read recorded audio.'));
          return;
        }
        const separatorIdx = result.indexOf(',');
        resolve(separatorIdx >= 0 ? result.slice(separatorIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to read recorded audio.'));
      reader.readAsDataURL(blob);
    });

  const transcribeAudioBlob = async (blob: Blob, mimeType: string) => {
    setIsTranscribingVoice(true);
    setVoiceError('');
    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await fetch(`${apiBaseUrl}/api/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          audioBase64,
          mimeType,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        const message = typeof data?.error === 'string' ? data.error : 'Failed to transcribe audio.';
        const details = typeof data?.details === 'string' ? data.details : '';
        setVoiceError(details ? `${message} ${details}` : message);
        return;
      }

      const transcript = typeof data?.transcript === 'string' ? data.transcript.trim() : '';
      if (!transcript) {
        setVoiceError('No transcript returned from audio.');
        return;
      }
      appendToQuestion(transcript);
    } catch (error) {
      setVoiceError(
        error instanceof Error ? `Audio transcription failed: ${error.message}` : 'Audio transcription failed.'
      );
    } finally {
      setIsTranscribingVoice(false);
    }
  };

  const toggleAudioRecording = async () => {
    if (!canUseAudioRecording || typeof window === 'undefined' || typeof navigator === 'undefined') {
      setVoiceError('Audio recording is not supported on this browser.');
      return;
    }

    const existingRecorder = mediaRecorderRef.current;
    if (existingRecorder && existingRecorder.state !== 'inactive') {
      try {
        existingRecorder.stop();
      } catch {
        // no-op
      }
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const MediaRecorderCtor = (window as any).MediaRecorder;
      const recorder = new MediaRecorderCtor(stream);
      const chunks: BlobPart[] = [];

      recorder.ondataavailable = (event: any) => {
        if (event?.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onerror = () => {
        setVoiceError('Audio recording failed.');
        setIsListening(false);
        mediaRecorderRef.current = null;
        stopMediaStream();
      };

      recorder.onstop = async () => {
        setIsListening(false);
        mediaRecorderRef.current = null;
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: mimeType });
        stopMediaStream();
        if (!blob.size) {
          setVoiceError('No audio captured. Please try again.');
          return;
        }
        await transcribeAudioBlob(blob, mimeType);
      };

      mediaRecorderRef.current = recorder;
      setVoiceError('');
      recorder.start();
      setIsListening(true);
    } catch {
      setVoiceError('Microphone access failed. Enable permission and try again.');
      setIsListening(false);
      mediaRecorderRef.current = null;
      stopMediaStream();
    }
  };

  const handleVoiceInput = async () => {
    if (!canUseVoiceInput || typeof window === 'undefined') {
      setVoiceError('Voice input is not supported on this browser.');
      return;
    }

    if (isIOSWeb || !canUseSpeechRecognition) {
      await toggleAudioRecording();
      return;
    }

    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setVoiceError('Voice input is not supported on this browser.');
      return;
    }

    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // no-op
      }
      recognitionRef.current = null;
      setIsListening(false);
      return;
    }

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = preferredLanguage || 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      setVoiceError('');
      setIsListening(true);
    };

    recognition.onresult = (event: any) => {
      const transcript = event?.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        appendToQuestion(transcript);
      }
    };

    recognition.onerror = (event: any) => {
      setIsListening(false);
      recognitionRef.current = null;
      const code = typeof event?.error === 'string' ? event.error : 'unknown-error';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceError('Microphone permission was denied. Enable mic access in browser settings.');
        return;
      }
      if (code === 'language-not-supported') {
        setVoiceError('Speech recognition language is not supported on this browser.');
        return;
      }
      if (code === 'no-speech') {
        setVoiceError('No speech detected. Try again in a quieter environment.');
        return;
      }
      setVoiceError(`Voice input failed (${code}).`);
    };

    recognition.onend = () => {
      setIsListening(false);
      recognitionRef.current = null;
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch (error) {
      recognitionRef.current = null;
      setIsListening(false);
      setVoiceError(error instanceof Error ? `Voice input failed to start: ${error.message}` : 'Voice input failed to start.');
    }
  };

  const handleCategorize = async () => {
    const trimmed = question.trim();
    if (!trimmed) return;

    setSubmittedQuestion(trimmed);
    setIsLoading(true);
    setCategorizedResult('');
    setCategorizeError('');

    try {
      const res = await fetch(`${apiBaseUrl}/api/categorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          question: trimmed,
          selectedSources: DEFAULT_SELECTED_SOURCES,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        const message = typeof data?.error === 'string' ? data.error : 'Failed to categorize response.';
        const details = typeof data?.details === 'string' ? data.details : '';
        setCategorizeError(details ? `${message} ${details}` : message);
        return;
      }

      setCategorizedResult(
        typeof data?.categorized === 'string' ? data.categorized : 'No categorized output returned.'
      );
    } catch {
      setCategorizeError(`Could not connect to API server at ${apiBaseUrl}.`);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSummarizeAllSources = async (
    forceRefresh = false,
    options: { maxAgeMs?: number; allowStale?: boolean; visit?: boolean; background?: boolean } = {}
  ): Promise<any> => {
    const { maxAgeMs, allowStale = false, visit = false, background = false } = options;
    const requestSeq = ++workflowRequestSeqRef.current;
    if (background) {
      setIsBackgroundRefreshing(true);
    } else {
      setIsAllSourcesLoading(true);
    }
    if (!background) setAllSourcesError('');
    if (!background && forceRefresh) {
      // Keep the current news on screen while the refresh runs; it is replaced when the new digest arrives.
      manualRefreshInFlightRef.current = true;
      setSelectedRankedNewsIndex(null);
      setNewsDetailText('');
      setNewsDetailError('');
      setIsNewsDetailLoading(false);
    }

    try {
      const fetchWorkflow = async (baseUrl: string) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 65000);
        try {
          return await fetch(`${baseUrl}/api/source-workflow`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              sources: sources.map((s) => ({ name: s.name, url: s.url })),
              preferredLanguage,
              forceRefresh,
              maxAgeMs,
              allowStale,
              visit,
              stream: canStreamWorkflow,
            }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }
      };

      let res: Response;
      try {
        res = await fetchWorkflow(apiBaseUrl);
      } catch {
        if (apiBaseUrl === localApiBaseUrl) {
          res = await fetchWorkflow(fallbackHostedApiBaseUrl);
        } else {
          throw new Error('source-workflow-fetch-failed');
        }
      }

      const isStream = res.ok && (res.headers.get('content-type') || '').includes('ndjson') && !!res.body;
      let data: any;
      if (isStream) {
        const totalSources = sources.length;
        const readyNames = new Set<string>();
        data = await readWorkflowStream(res, (event) => {
          if (workflowRequestSeqRef.current !== requestSeq) return;
          if (event.type === 'source' && event.source?.name) {
            const incoming = event.source;
            readyNames.add(incoming.name);
            setAllSourceSummaries((prev) => {
              const next = prev.filter((item) => item.name !== incoming.name);
              next.push(incoming);
              const order = (name: string) => sources.findIndex((source) => source.name === name);
              return next.sort((a, b) => order(a.name) - order(b.name));
            });
            if (!background) {
              setShowSourceSummaries(true);
              setStreamProgress({ ready: readyNames.size, total: totalSources });
            }
          } else if (event.type === 'detail') {
            seedNewsDetail(event.card, event.detail);
          } else if (event.type === 'clustered' && typeof event.clustered === 'string') {
            setClusteredSourcesResult(event.clustered.trim());
            if (typeof event.generatedAt === 'string') {
              setWorkflowGeneratedAt(event.generatedAt);
              shownGeneratedAtRef.current = Math.max(shownGeneratedAtRef.current, Date.parse(event.generatedAt) || 0);
            }
          }
        });
      } else {
        data = await res.json();
        if (!res.ok) {
          throw new Error(typeof data?.error === 'string' ? data.error : 'Failed to fetch source workflow.');
        }
      }
      if (workflowRequestSeqRef.current !== requestSeq) return null;
      applyWorkflowResponse(data);
      writeWorkflowClientCache(data);
      if (!data?.cache?.stale) setAllSourcesError('');
      return data;
    } catch (error) {
      if (workflowRequestSeqRef.current !== requestSeq) return null;
      // A failed background refresh is silent: the last digest stays on screen.
      if (background) return null;
      if (error instanceof Error && error.name === 'AbortError') {
        setAllSourcesError(
          isZh
            ? '刷新超时（超过 65 秒）。可能是强制刷新正在抓取过多来源，请稍后重试。'
            : 'Refresh timed out after 65s. A forced refresh may be fetching too many sources; please retry shortly.'
        );
      } else {
        setAllSourcesError(isZh ? `无法连接 API 服务：${apiBaseUrl}` : `Could not connect to API server at ${apiBaseUrl}.`);
      }
      // The connection may have dropped (e.g. the phone switched apps) while the server kept
      // working: ask again shortly for whatever digest the server has now.
      if (forceRefresh) setTimeout(() => void checkNewsFreshness(), 4000);
      return null;
    } finally {
      if (!background && forceRefresh) manualRefreshInFlightRef.current = false;
      if (workflowRequestSeqRef.current === requestSeq) {
        setIsAllSourcesLoading(false);
        setIsBackgroundRefreshing(false);
        setStreamProgress(null);
      }
    }
  };

  // Called when the page opens and whenever the tab becomes visible again.
  // Refresh frequency follows usage: the digest is only rebuilt once it is older than
  // 12h (frequent use) or 24h (occasional use). If the app sat unused, the last digest
  // shows instantly and is refreshed in the background.
  const checkNewsFreshness = async () => {
    // A manual refresh is already running: let it finish instead of starting over.
    if (manualRefreshInFlightRef.current) return;
    const visits = recordLocalVisit();
    const maxAgeMs = getUsageMaxAgeMs(visits);
    const cached = readWorkflowClientCache();
    const hasContent = Boolean(cached);
    if (cached) {
      applyWorkflowResponse(cached.data, true);
    }

    // Cheap call (no AI): records the visit and returns the server's digest, even if stale.
    const data = await handleSummarizeAllSources(false, {
      maxAgeMs,
      allowStale: true,
      visit: true,
      background: hasContent,
    });
    if (data?.cache?.stale) {
      // Rebuild once (single AI call) while the stale digest stays on screen.
      await handleSummarizeAllSources(false, { maxAgeMs, background: true });
    }
  };

  const renderNewsCard = (clusterText: string, idx: number, isMobile: boolean) => {
    const card = parseNewsCard(clusterText);
    const sourceCount = card.sources.length;
    const metaParts = [
      card.sources.slice(0, 3).join(' · ') + (sourceCount > 3 ? ` +${sourceCount - 3}` : ''),
      sourceCount ? (isZh ? `${sourceCount} 个来源` : `${sourceCount} source${sourceCount === 1 ? '' : 's'}`) : '',
      card.latest ? formatRelativeTime(card.latest, isZh) : card.latestRaw,
    ].filter(Boolean);
    return (
      <TouchableOpacity
        key={`ranked-cluster-${idx}`}
        style={[
          styles.clusterCard,
          isMobile ? styles.clusterCardMobile : null,
          selectedRankedNewsIndex === idx ? styles.clusterCardSelected : null,
        ]}
        onPress={() => handleLearnMoreNews(clusterText, idx)}
      >
        <View style={styles.newsCardHeader}>
          <View style={[styles.newsRankBadge, idx < 3 ? styles.newsRankBadgeTop : null]}>
            <Text style={[styles.newsRankText, idx < 3 ? styles.newsRankTextTop : null]}>{idx + 1}</Text>
          </View>
          <Text style={styles.newsCardTitle}>{card.title || (isZh ? '新闻' : 'News')}</Text>
        </View>
        {metaParts.length ? (
          <Text style={styles.newsCardMeta} numberOfLines={1}>{metaParts.join('  ·  ')}</Text>
        ) : null}
        <View style={styles.newsCardBullets}>
          {card.bullets.slice(0, 3).map((bullet, bulletIdx) => (
            <View key={`b-${bulletIdx}`} style={styles.newsCardBulletRow}>
              <View style={styles.newsCardBulletDot} />
              <Text style={styles.newsCardBulletText}>{renderInlineBold(bullet)}</Text>
            </View>
          ))}
        </View>
        <View style={styles.clusterLearnMoreButton}>
          <Text style={styles.clusterLearnMoreText}>{isZh ? '深入了解 →' : 'Learn more →'}</Text>
        </View>
      </TouchableOpacity>
    );
  };

  const handleLearnMoreNews = async (newsItemText: string, index: number) => {
    const trimmed = String(newsItemText || '').trim();
    if (!trimmed) return;

    setSelectedRankedNewsIndex(index);
    setIsNewsDetailLoading(true);
    setNewsDetailText('');
    setNewsDetailError('');

    try {
      const detailText = await fetchNewsDetail(trimmed);
      setNewsDetailText(detailText);
    } catch (error) {
      setNewsDetailError(error instanceof Error ? error.message : (isZh ? '获取新闻详情失败。' : 'Failed to fetch news detail.'));
    } finally {
      setIsNewsDetailLoading(false);
    }
  };

  const closeNewsDetailModal = () => {
    setSelectedRankedNewsIndex(null);
  };


  useEffect(() => {
    void checkNewsFreshness();

    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkNewsFreshness();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [preferredLanguage]);

  useEffect(() => {
    setSelectedRankedNewsIndex(null);
    setNewsDetailText('');
    setNewsDetailError('');
    setIsNewsDetailLoading(false);
  }, [language]);

  return (
    <>
    <ScrollView style={styles.container} contentContainerStyle={styles.contentContainer}>
      <StatusBar style="auto" />

      <View style={styles.content}>
        <View style={styles.backgroundSeaTint} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleOne, bubbleOneStyle]} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleTwo, bubbleTwoStyle]} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleThree, bubbleThreeStyle]} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleFour, bubbleTwoStyle]} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleFive, bubbleThreeStyle]} />
        <Animated.View style={[styles.backgroundBubble, styles.backgroundBubbleSix, bubbleOneStyle]} />

        <TopTabs />

        <View style={styles.rankClusterTopWrap}>
          <View style={styles.clusterSectionHeader}>
            <Text style={styles.clusterSectionTitle}>{isZh ? '排序新闻' : 'Ranked News'}</Text>
            <View style={styles.clusterHeaderRight}>
              {workflowGeneratedAt && !Number.isNaN(new Date(workflowGeneratedAt).getTime()) ? (
                <Text style={styles.clusterSectionUpdated}>
                  {isZh ? '更新于 ' : 'Updated '}
                  {formatRelativeTime(new Date(workflowGeneratedAt), isZh)}
                </Text>
              ) : null}
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel={isZh ? '刷新新闻' : 'Refresh news'}
                style={[styles.refreshPill, isAllSourcesLoading ? styles.bulkActionButtonDisabled : null]}
                onPress={() => handleSummarizeAllSources(true)}
                disabled={isAllSourcesLoading}
              >
                <FaRegCompass size={12} color={isAllSourcesLoading ? '#94a3b8' : '#0f766e'} />
                <Text style={[styles.refreshPillText, isAllSourcesLoading ? styles.bulkActionButtonTextDisabled : null]}>
                  {isAllSourcesLoading ? (isZh ? '刷新中' : 'Refreshing') : (isZh ? '刷新' : 'Refresh')}
                </Text>
              </TouchableOpacity>
            </View>
          </View>

          {isAllSourcesLoading ? (
            <View style={styles.bulkLoadingWrap}>
              <ActivityIndicator size="small" color="#2563eb" />
              <Text style={styles.bulkLoadingText}>
                {streamProgress
                  ? (isZh
                    ? `已加载 ${streamProgress.ready}/${streamProgress.total} 个来源，正在生成摘要与排序...`
                    : `${streamProgress.ready}/${streamProgress.total} sources loaded — summarizing and ranking...`)
                  : (isZh ? '正在抓取各来源头条并聚合排序...' : 'Fetching headlines from each source and ranking the top stories...')}
              </Text>
            </View>
          ) : null}

          {allSourcesError ? <Text style={styles.bulkErrorText}>{allSourcesError}</Text> : null}
          {clusteredSourcesMeta ? <Text style={styles.bulkMetaText}>{clusteredSourcesMeta}</Text> : null}

          {rankedClusterCards.length > 0 ? (
            <View style={styles.clusterSectionWrap}>
              {isMobileClusterLayout ? (
                <View style={styles.clusterCardsColumn}>
                  {rankedClusterCards.map((clusterText, idx) => renderNewsCard(clusterText, idx, true))}
                </View>
              ) : (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.clusterCardsRow}
                >
                  {rankedClusterCards.map((clusterText, idx) => renderNewsCard(clusterText, idx, false))}
                </ScrollView>
              )}
            </View>
          ) : null}
        </View>

        <View style={styles.iconsSection}>
          <ScrollView
            ref={sourceScrollRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.iconsContainer}
            onLayout={(event) => setSourceViewportWidth(event.nativeEvent.layout.width)}
            onContentSizeChange={(width) => setSourceContentWidth(width)}
            onScroll={(event) => {
              sourceAutoScrollOffsetRef.current = event.nativeEvent.contentOffset.x;
            }}
            onScrollBeginDrag={markSourceListInteraction}
            onScrollEndDrag={markSourceListInteraction}
            onMomentumScrollEnd={markSourceListInteraction}
            scrollEventThrottle={16}
          >
            {sources.map((source) => (
              <View
                key={source.name}
                style={styles.iconButton}
              >
                {source.icon}
                <Text style={styles.iconLabel}>{source.name}</Text>
              </View>
            ))}
          </ScrollView>
        </View>

        <View style={styles.sectionDivider} />

        {displayableSourceSummaries.length > 0 ? (
          <View style={styles.bulkSummaryList}>
            <TouchableOpacity
              style={styles.sourceSummaryToggleButton}
              onPress={() => setShowSourceSummaries((prev) => !prev)}
            >
              <Text style={styles.sourceSummaryToggleText}>
                {showSourceSummaries
                  ? (isZh ? '隐藏来源摘要' : 'Hide Source Summaries')
                  : (isZh
                    ? `显示来源摘要 (${displayableSourceSummaries.length})`
                    : `Show Source Summaries (${displayableSourceSummaries.length})`)}
              </Text>
            </TouchableOpacity>

            {showSourceSummaries ? (
              displayableSourceSummaries.map((item) => (
                <View key={item.name} style={styles.bulkSummaryCard}>
                  <Text style={styles.bulkSummaryTitle}>{item.name}</Text>
                  <Text style={styles.bulkSummaryUrl}>{item.url}</Text>
                  <View style={styles.bulkSummaryBody}>
                    {renderRichText(tidySourceSummary(item.summary, isZh))}
                  </View>
                </View>
              ))
            ) : null}
          </View>
        ) : null}

      </View>
    </ScrollView>
    <Modal
      visible={selectedRankedNewsIndex !== null}
      transparent
      animationType="fade"
      onRequestClose={closeNewsDetailModal}
    >
      <View style={styles.modalBackdrop}>
        <View style={styles.modalSheet}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>{isZh ? '新闻详情' : 'News Detail'}</Text>
            <TouchableOpacity style={styles.modalCloseButton} onPress={closeNewsDetailModal}>
              <Text style={styles.modalCloseText}>{isZh ? '关闭' : 'Close'}</Text>
            </TouchableOpacity>
          </View>
          <ScrollView style={styles.modalBodyScroll} contentContainerStyle={styles.modalBodyContent}>
            {isNewsDetailLoading ? (
              <Text style={styles.answerFrameText}>{isZh ? '正在加载深度解读...' : 'Loading deeper context...'}</Text>
            ) : newsDetailError ? (
              <Text style={styles.answerFrameError}>{newsDetailError}</Text>
            ) : (
              <View style={styles.newsDetailBody}>{renderRichText(newsDetailText)}</View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f2f2f7',
  },
  contentContainer: {
    flexGrow: 1,
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 20,
    paddingBottom: 24,
    justifyContent: 'flex-start',
    alignItems: 'center',
    position: 'relative',
  },
  backgroundSeaTint: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(152, 207, 246, 0.18)',
    pointerEvents: 'none',
  },
  backgroundBubble: {
    position: 'absolute',
    borderRadius: 999,
    backgroundColor: 'rgba(102, 181, 235, 0.28)',
    pointerEvents: 'none',
  },
  backgroundBubbleOne: {
    top: 74,
    right: 42,
    width: 112,
    height: 112,
    backgroundColor: 'rgba(92, 172, 228, 0.34)',
  },
  backgroundBubbleTwo: {
    top: 120,
    left: 34,
    width: 64,
    height: 64,
    backgroundColor: 'rgba(113, 194, 243, 0.42)',
  },
  backgroundBubbleThree: {
    top: 182,
    right: 112,
    width: 88,
    height: 88,
    backgroundColor: 'rgba(79, 159, 220, 0.3)',
  },
  backgroundBubbleFour: {
    top: 266,
    left: 72,
    width: 48,
    height: 48,
    backgroundColor: 'rgba(128, 203, 248, 0.46)',
  },
  backgroundBubbleFive: {
    top: 338,
    right: 36,
    width: 72,
    height: 72,
    backgroundColor: 'rgba(102, 181, 235, 0.38)',
  },
  backgroundBubbleSix: {
    top: 410,
    left: 120,
    width: 56,
    height: 56,
    backgroundColor: 'rgba(85, 167, 227, 0.34)',
  },
  heroBlock: {
    width: '100%',
    maxWidth: 640,
    marginBottom: 12,
  },
  title: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    color: '#111827',
    marginBottom: 10,
    letterSpacing: -0.8,
  },
  subtitle: {
    fontSize: 14,
    color: '#4b5563',
    lineHeight: 21,
  },
  card: {
    backgroundColor: '#fff',
    borderRadius: 24,
    padding: 16,
    marginBottom: 14,
    width: '100%',
    maxWidth: 640,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.08,
    shadowRadius: 20,
    elevation: 5,
    borderWidth: 1,
    borderColor: '#eceff3',
  },
  rankClusterTopWrap: {
    width: '100%',
    maxWidth: 760,
    marginBottom: 12,
  },
  cardTitle: {
    fontSize: 19,
    fontWeight: '600',
    color: '#111827',
    marginBottom: 10,
    letterSpacing: -0.4,
  },
  cardText: {
    fontSize: 14,
    color: '#4b5563',
    lineHeight: 22,
  },
  input: {
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#d9dce3',
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: '#111827',
    backgroundColor: '#f9fafb',
    minHeight: 84,
    fontSize: 14,
    lineHeight: 20,
    textAlignVertical: 'top',
  },
  askButton: {
    backgroundColor: '#007AFF',
    borderRadius: 14,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    shadowColor: '#007AFF',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 10,
  },
  askButtonText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
    letterSpacing: 0.1,
  },
  actionsRow: {
    marginTop: 14,
    flexDirection: 'row',
    gap: 10,
  },
  micIconButton: {
    borderRadius: 14,
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  micIconButtonIdle: {
    backgroundColor: '#f3f4f6',
    borderColor: '#d1d5db',
  },
  micIconButtonActive: {
    backgroundColor: '#ef4444',
    borderColor: '#ef4444',
  },
  statusText: {
    marginTop: 12,
    color: '#6b7280',
    fontSize: 12,
  },
  answerFrame: {
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 14,
    backgroundColor: '#fbfbfd',
    padding: 14,
  },
  answerFrameText: {
    fontSize: 14,
    color: '#1f2937',
    lineHeight: 22,
  },
  answerFrameError: {
    fontSize: 14,
    color: '#b42318',
    lineHeight: 22,
  },
  voiceInfoText: {
    marginTop: 8,
    fontSize: 12,
    color: '#334155',
    lineHeight: 18,
  },
  voiceErrorText: {
    marginTop: 8,
    fontSize: 12,
    color: '#b42318',
    lineHeight: 18,
  },
  richTextBold: {
    fontWeight: '700',
    color: '#111111',
  },
  richTextContainer: {
    gap: 3,
  },
  richTextSpacer: {
    height: 8,
  },
  richTextDivider: {
    marginTop: 10,
    marginBottom: 10,
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
  },
  richTextH3: {
    marginTop: 10,
    marginBottom: 6,
    fontSize: 16,
    fontWeight: '700',
    color: '#111827',
    letterSpacing: -0.2,
  },
  richTextH4: {
    marginTop: 8,
    marginBottom: 4,
    fontSize: 14,
    fontWeight: '700',
    color: '#1f2937',
  },
  richTextParagraph: {
    fontSize: 14,
    color: '#1f2937',
    lineHeight: 22,
  },
  richTextBulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: 4,
  },
  richTextBullet: {
    width: 16,
    fontSize: 14,
    lineHeight: 22,
    color: '#4b5563',
    fontWeight: '700',
  },
  richTextNumber: {
    width: 28,
    fontSize: 14,
    lineHeight: 22,
    color: '#4b5563',
    fontWeight: '700',
  },
  richTextBulletText: {
    flex: 1,
    fontSize: 14,
    color: '#1f2937',
    lineHeight: 22,
  },
  sourceBadge: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sourceBadgeText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  iconsSection: {
    width: '100%',
    maxWidth: 760,
    marginTop: 20,
  },
  iconsContainer: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  iconButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    paddingHorizontal: 10,
    backgroundColor: '#fff',
    borderRadius: 14,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
    minWidth: 94,
    borderWidth: 1,
    borderColor: '#eceff3',
  },
  iconLabel: {
    marginTop: 8,
    fontSize: 11,
    color: '#374151',
    fontWeight: '500',
    textAlign: 'center',
  },
  bulkActionWrap: {
    width: '100%',
    maxWidth: 640,
    marginTop: 2,
    marginBottom: 8,
  },
  sectionDivider: {
    width: '100%',
    maxWidth: 640,
    marginTop: 30,
    borderTopWidth: 1,
    borderTopColor: '#dbe4ef',
  },
  bulkActionButton: {
    backgroundColor: '#f0fdfa',
    borderRadius: 999,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#99f6e4',
    shadowColor: '#0f766e',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 10,
    elevation: 2,
  },
  bulkActionButtonDisabled: {
    backgroundColor: '#f8fafc',
    borderColor: '#e2e8f0',
    shadowOpacity: 0,
    elevation: 0,
  },
  bulkActionButtonText: {
    color: '#0f766e',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  bulkActionButtonTextDisabled: {
    color: '#94a3b8',
  },
  bulkActionButtonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bulkLoadingWrap: {
    width: '100%',
    maxWidth: 640,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
  },
  bulkLoadingText: {
    fontSize: 13,
    color: '#334155',
  },
  bulkErrorText: {
    width: '100%',
    maxWidth: 640,
    marginTop: 8,
    fontSize: 13,
    color: '#b42318',
  },
  bulkMetaText: {
    width: '100%',
    maxWidth: 760,
    marginTop: 10,
    fontSize: 12,
    color: '#64748b',
  },
  clusterSectionWrap: {
    width: '100%',
    maxWidth: 760,
    marginTop: 10,
  },
  clusterSectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0f172a',
    marginBottom: 8,
  },
  clusterCardsRow: {
    paddingRight: 12,
    gap: 10,
  },
  clusterCardsColumn: {
    width: '100%',
    gap: 10,
  },
  clusterCard: {
    width: 340,
    backgroundColor: '#ffffff',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    padding: 14,
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    elevation: 3,
  },
  clusterCardSelected: {
    borderColor: '#60a5fa',
    shadowColor: '#2563eb',
    shadowOpacity: 0.14,
  },
  clusterCardMobile: {
    width: '100%',
  },
  clusterCardBody: {
    gap: 4,
  },
  clusterSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  clusterHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  refreshPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#99f6e4',
    backgroundColor: '#f0fdfa',
  },
  refreshPillText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f766e',
  },
  clusterSectionUpdated: {
    fontSize: 12,
    color: '#64748b',
  },
  newsCardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  newsRankBadge: {
    minWidth: 24,
    height: 24,
    borderRadius: 12,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f1f5f9',
    marginTop: 1,
  },
  newsRankBadgeTop: {
    backgroundColor: '#0f766e',
  },
  newsRankText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  newsRankTextTop: {
    color: '#ffffff',
  },
  newsCardTitle: {
    flex: 1,
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '700',
    color: '#0f172a',
    letterSpacing: -0.2,
  },
  newsCardMeta: {
    marginTop: 6,
    marginLeft: 34,
    fontSize: 12,
    color: '#64748b',
  },
  newsCardBullets: {
    marginTop: 10,
    gap: 6,
  },
  newsCardBulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  newsCardBulletDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: '#94a3b8',
    marginTop: 8,
  },
  newsCardBulletText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    color: '#334155',
  },
  clusterCardMetaText: {
    marginTop: 8,
    fontSize: 11,
    color: '#64748b',
  },
  clusterLearnMoreButton: {
    marginTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#e2e8f0',
    paddingTop: 8,
  },
  clusterLearnMoreText: {
    color: '#0f766e',
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  newsDetailCard: {
    width: '100%',
    maxWidth: 760,
    backgroundColor: '#ffffff',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#dbeafe',
    padding: 14,
    marginTop: 8,
    marginBottom: 10,
    shadowColor: '#1d4ed8',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.08,
    shadowRadius: 14,
    elevation: 3,
  },
  newsDetailTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0f172a',
    marginBottom: 8,
    letterSpacing: -0.2,
  },
  newsDetailBody: {
    borderTopWidth: 1,
    borderTopColor: '#e2e8f0',
    paddingTop: 8,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 20,
  },
  modalSheet: {
    width: '100%',
    maxWidth: 760,
    maxHeight: '86%',
    backgroundColor: '#ffffff',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#dbeafe',
    overflow: 'hidden',
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 24,
    elevation: 8,
  },
  modalHeader: {
    minHeight: 54,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0f172a',
    letterSpacing: -0.2,
  },
  modalCloseButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#f8fafc',
  },
  modalCloseText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#334155',
  },
  modalBodyScroll: {
    width: '100%',
  },
  modalBodyContent: {
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  bulkSummaryList: {
    width: '100%',
    maxWidth: 760,
    marginTop: 12,
    gap: 10,
  },
  sourceSummaryToggleButton: {
    width: '100%',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#f8fafc',
    minHeight: 42,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  sourceSummaryToggleText: {
    color: '#0f172a',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.1,
  },
  bulkSummaryCard: {
    width: '100%',
    backgroundColor: '#ffffff',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    padding: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  bulkSummaryTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#111827',
    marginBottom: 8,
  },
  bulkSummaryUrl: {
    fontSize: 11,
    color: '#64748b',
    marginBottom: 8,
  },
  bulkSummaryBody: {
    borderTopColor: '#e5e7eb',
    borderTopWidth: 1,
    paddingTop: 8,
  },
  bulkSummaryError: {
    fontSize: 14,
    color: '#b42318',
    lineHeight: 22,
  },
});
