// Fetches headlines for each news source WITHOUT calling the AI model.
//
// Strategy per source (first one that yields enough fresh headlines wins):
//   1) RSS/Atom/JSON feeds listed in SOURCE_FEEDS (reliable, has timestamps, tiny payload)
//   2) Homepage HTML -> headline extraction from <a>/<h1-3> text
// Only the final clustering step uses the AI model, once per refresh.

const FETCH_TIMEOUT_MS = 8000;
const MAX_HEADLINES_PER_SOURCE = 15;
const MIN_HEADLINES = 3;
const FEED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // ignore feed items older than 3 days

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
};

function googleNewsSiteFeed(domain) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(`site:${domain} when:1d`)}&hl=en-US&gl=US&ceid=US:en`;
}

// Keyed by lower-cased source name. Sources not listed here fall back to their homepage.
const SOURCE_FEEDS = {
  reuters: [googleNewsSiteFeed('reuters.com')],
  'ap news': [googleNewsSiteFeed('apnews.com')],
  bbc: ['https://feeds.bbci.co.uk/news/rss.xml'],
  npr: ['https://feeds.npr.org/1001/rss.xml'],
  weibo: ['weibo-hot:https://weibo.com/ajax/side/hotSearch'],
  cnn: ['http://rss.cnn.com/rss/edition.rss'],
  'hacker news': ['https://hnrss.org/frontpage', 'https://news.ycombinator.com/rss'],
  reddit: ['https://www.reddit.com/r/worldnews/top/.rss?t=day', 'https://old.reddit.com/r/worldnews/top/.rss?t=day'],
};

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function safeFromCodePoint(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return ' ';
  }
}

function cleanText(text) {
  return decodeEntities(decodeEntities(text))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstTag(block, names) {
  for (const name of names) {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
    if (match && cleanText(match[1])) return cleanText(match[1]);
  }
  return '';
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Minimal RSS 2.0 / Atom parser; good enough for news feeds, no dependency needed.
function parseFeed(xml) {
  const text = String(xml || '');
  const blocks = text.match(/<item[\s>][\s\S]*?<\/item>/gi) || text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  return blocks
    .map((block) => {
      let title = firstTag(block, ['title']);
      // Google News appends " - Publisher" to titles.
      const sourceName = firstTag(block, ['source']);
      if (sourceName && title.endsWith(` - ${sourceName}`)) {
        title = title.slice(0, -(sourceName.length + 3)).trim();
      }
      const atomLink = block.match(/<link[^>]*href="([^"]+)"/i);
      const link = firstTag(block, ['link']) || (atomLink ? decodeEntities(atomLink[1]) : '');
      const date = parseDate(firstTag(block, ['pubDate', 'published', 'updated', 'dc:date']));
      let description = firstTag(block, ['description', 'summary', 'content']);
      if (description && (description === title || description.startsWith(title))) description = '';
      return { title, link, date, description: description.slice(0, 220) };
    })
    .filter((item) => item.title);
}

function parseWeiboHot(json) {
  const list = Array.isArray(json?.data?.realtime) ? json.data.realtime : [];
  return list
    .filter((entry) => entry && typeof entry.word === 'string' && !entry.is_ad)
    .map((entry) => ({
      title: entry.word.trim(),
      link: `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${entry.word.trim()}#`)}`,
      date: null,
      description: typeof entry.label_name === 'string' ? entry.label_name : '',
    }));
}

const HEADLINE_NOISE = /^(sign in|log in|login|subscribe|register|menu|search|home|more|skip to|cookie|privacy|terms|advertis|newsletter|watch live|listen live|download|app store|google play)/i;
const BLOCKED_PAGE = /(captcha|verify you are human|access denied|are you a robot|enable javascript|unusual traffic|visitor system|请登录|验证码|访问受限)/i;

// Pull headline-like strings out of homepage HTML (link text and headings).
function extractHeadlinesFromHtml(html) {
  const source = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const candidates = [];
  const pattern = /<(a|h1|h2|h3)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = pattern.exec(source))) {
    const text = cleanText(match[2]);
    const isCjk = /[㐀-鿿]/.test(text);
    const minLength = isCjk ? 8 : 25;
    if (text.length < minLength || text.length > 180) continue;
    if (HEADLINE_NOISE.test(text)) continue;
    if (!isCjk && text.split(' ').length < 4) continue;
    candidates.push(text);
  }
  return Array.from(new Set(candidates)).map((title) => ({ title, link: '', date: null, description: '' }));
}

async function fetchWithTimeout(url, accept) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { ...BROWSER_HEADERS, Accept: accept },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('timeout');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function keepFresh(items, now) {
  const fresh = items.filter((item) => !item.date || now - item.date.getTime() <= FEED_MAX_AGE_MS);
  fresh.sort((a, b) => (b.date ? b.date.getTime() : 0) - (a.date ? a.date.getTime() : 0));
  return fresh.slice(0, MAX_HEADLINES_PER_SOURCE);
}

async function readFeed(feedSpec) {
  if (feedSpec.startsWith('weibo-hot:')) {
    const raw = await fetchWithTimeout(feedSpec.slice('weibo-hot:'.length), 'application/json');
    return parseWeiboHot(JSON.parse(raw));
  }
  const raw = await fetchWithTimeout(feedSpec, 'application/rss+xml, application/atom+xml, application/xml, text/xml');
  return parseFeed(raw);
}

/**
 * Returns { name, url, method, headlines: [{title, link, date, description}], error, unusableReason }.
 * Never throws.
 */
async function fetchSourceHeadlines({ name, url }, { now = Date.now() } = {}) {
  const feeds = SOURCE_FEEDS[String(name || '').trim().toLowerCase()] || [];
  const attempts = [];

  for (const feed of feeds) {
    try {
      const items = keepFresh(await readFeed(feed), now);
      if (items.length >= MIN_HEADLINES) {
        return { name, url, method: 'feed', headlines: items, error: '', unusableReason: '' };
      }
      attempts.push(`feed had ${items.length} fresh items`);
    } catch (error) {
      attempts.push(`feed ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    const html = await fetchWithTimeout(url, 'text/html,application/xhtml+xml');
    const headlines = extractHeadlinesFromHtml(html).slice(0, MAX_HEADLINES_PER_SOURCE);
    if (headlines.length >= MIN_HEADLINES) {
      return { name, url, method: 'homepage', headlines, error: '', unusableReason: '' };
    }
    const reason = BLOCKED_PAGE.test(html)
      ? 'Page shows a login, captcha or verification screen.'
      : 'No readable headlines found on the page.';
    return { name, url, method: 'homepage', headlines: [], error: '', unusableReason: reason };
  } catch (error) {
    attempts.push(`homepage ${error instanceof Error ? error.message : String(error)}`);
    return {
      name,
      url,
      method: 'none',
      headlines: [],
      error: `Failed to fetch source (${attempts.join('; ')}).`,
      unusableReason: '',
    };
  }
}

function formatHeadlineDate(date) {
  if (!date) return 'Unknown';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

// Markdown bullets shown in the "Source Summaries" panel.
function headlinesToSummary(headlines) {
  return headlines
    .map((item) => {
      const desc = item.description ? ` — ${item.description}` : '';
      return `- [Source Date: ${formatHeadlineDate(item.date)}] ${item.title}${desc}`;
    })
    .join('\n');
}

module.exports = {
  SOURCE_FEEDS,
  fetchSourceHeadlines,
  headlinesToSummary,
  formatHeadlineDate,
  // exported for tests
  parseFeed,
  parseWeiboHot,
  extractHeadlinesFromHtml,
};
