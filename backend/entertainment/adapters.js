// Source adapters. Each returns a normalized result:
//   { externalId?, url?, show: { premise?, coverUrl?, status?, tags?, watchUrl? }, episodes: [{ number, title, airedAt, summary, url }] }
// and throws on failure. Only official platforms and public databases are crawled.
const crypto = require('crypto');

const USER_AGENT = 'discoveragent/1.0 (personal show tracker; https://discoveragent.vercel.app)';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

async function fetchJson(url, init = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 160)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON response from ${new URL(url).host}`);
    }
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`Timed out fetching ${new URL(url).host}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const norm = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').toLowerCase();

function namesOf(show) {
  return [show.title, ...(show.aliases || [])].map(norm).filter(Boolean);
}

function parseNumber(value) {
  const m = String(value ?? '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------- Bangumi (bgm.tv)
const BGM = 'https://api.bgm.tv';
const bgmHeaders = { 'User-Agent': USER_AGENT, Accept: 'application/json' };

async function bangumiResolve(show, source) {
  const keyword = source.query || show.title;
  const data = await fetchJson(`${BGM}/v0/search/subjects?limit=20`, {
    method: 'POST',
    headers: { ...bgmHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword, filter: { type: [2] } }),
  });
  const names = namesOf(show);
  const today = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
  const candidates = (data.data || []).filter((s) => {
    const n = [norm(s.name_cn), norm(s.name)];
    return n.some((x) => x && names.some((name) => x.includes(name) || name.includes(x)));
  });
  if (!candidates.length) throw new Error(`Bangumi: no subject matches "${keyword}"`);
  // Long-running shows have one subject per season: track the most recent one that has started.
  candidates.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const pick = candidates.find((s) => !s.date || s.date <= today) || candidates[candidates.length - 1];
  return String(pick.id);
}

async function bangumiAdapter({ show, source }) {
  const externalId = source.external_id || (await bangumiResolve(show, source));
  const subject = await fetchJson(`${BGM}/v0/subjects/${externalId}`, { headers: bgmHeaders });
  const first = await fetchJson(`${BGM}/v0/episodes?subject_id=${externalId}&type=0&limit=100&offset=0`, { headers: bgmHeaders });
  let list = first.data || [];
  if ((first.total || 0) > 100) {
    const last = await fetchJson(
      `${BGM}/v0/episodes?subject_id=${externalId}&type=0&limit=100&offset=${Math.max(0, first.total - 100)}`,
      { headers: bgmHeaders }
    );
    list = last.data || list;
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const episodes = list
    .filter((e) => e.airdate && e.airdate <= todayIso)
    .map((e) => ({
      number: Number(e.sort ?? e.ep),
      title: e.name_cn || e.name || null,
      airedAt: `${e.airdate}T12:00:00+08:00`,
      summary: (e.desc || '').trim() || null,
      url: `https://bgm.tv/ep/${e.id}`,
    }))
    .filter((e) => Number.isFinite(e.number));
  const totalEps = Number(subject.eps || subject.total_episodes || 0);
  return {
    externalId,
    url: `https://bgm.tv/subject/${externalId}`,
    show: {
      premise: (subject.summary || '').trim() || null,
      coverUrl: subject.images && (subject.images.common || subject.images.large) ? (subject.images.common || subject.images.large).replace(/^http:/, 'https:') : null,
      tags: (subject.tags || []).slice(0, 6).map((t) => t.name),
      // Finished when every listed episode has aired and the list covers the announced count.
      status: totalEps && list.length >= totalEps && list.every((e) => e.airdate && e.airdate <= todayIso) ? 'finished' : null,
    },
    episodes,
  };
}

// ---------------------------------------------------------------- Bilibili (official PGC API)
let biliCookie = null;
async function biliCookieHeader() {
  if (biliCookie) return biliCookie;
  try {
    const res = await fetch('https://www.bilibili.com/', { headers: { 'User-Agent': BROWSER_UA } });
    const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
    biliCookie = raw.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  } catch {
    biliCookie = '';
  }
  if (!/buvid3=/.test(biliCookie)) {
    biliCookie = `${biliCookie ? `${biliCookie}; ` : ''}buvid3=${crypto.randomUUID()}infoc`;
  }
  return biliCookie;
}

async function biliHeaders() {
  return { 'User-Agent': BROWSER_UA, Referer: 'https://www.bilibili.com/', Cookie: await biliCookieHeader() };
}

async function bilibiliResolve(show, source) {
  const keyword = source.query || show.title;
  const data = await fetchJson(
    `https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword=${encodeURIComponent(keyword)}`,
    { headers: await biliHeaders() }
  );
  if (data.code !== 0) throw new Error(`Bilibili search refused (code ${data.code})`);
  const names = namesOf(show);
  const results = ((data.data && data.data.result) || []).filter((r) => {
    const t = norm(r.title);
    return names.some((n) => t.includes(n));
  });
  if (!results.length) throw new Error(`Bilibili: no season matches "${keyword}"`);
  results.sort((a, b) => (b.pubtime || 0) - (a.pubtime || 0));
  return String(results[0].season_id);
}

async function bilibiliAdapter({ show, source }) {
  const externalId = source.external_id || (await bilibiliResolve(show, source));
  const data = await fetchJson(`https://api.bilibili.com/pgc/view/web/season?season_id=${externalId}`, {
    headers: await biliHeaders(),
  });
  if (data.code !== 0 || !data.result) throw new Error(`Bilibili season API refused (code ${data.code})`);
  const r = data.result;
  const now = Date.now();
  const raw = r.episodes || [];
  // Use the platform's own numbering; fall back to position only when no title has a number.
  const anyNumbered = raw.some((e) => parseNumber(e.title) != null);
  const episodes = raw
    .map((e, idx) => ({
      number: anyNumbered ? parseNumber(e.title) : idx + 1,
      title: e.long_title || null,
      airedAt: e.pub_time ? new Date(e.pub_time * 1000).toISOString() : null,
      summary: null,
      url: e.link || (e.ep_id || e.id ? `https://www.bilibili.com/bangumi/play/ep${e.ep_id || e.id}` : null),
    }))
    .filter((e) => e.number != null && (!e.airedAt || Date.parse(e.airedAt) <= now));
  return {
    externalId,
    url: r.link || `https://www.bilibili.com/bangumi/play/ss${externalId}`,
    show: {
      premise: (r.evaluate || '').trim() || null,
      coverUrl: r.cover ? r.cover.replace(/^http:/, 'https:') : null,
      watchUrl: r.link || null,
      status: r.publish && r.publish.is_finish === 1 ? 'finished' : null,
    },
    episodes,
  };
}

// ---------------------------------------------------------------- AI web search (Claude)
const AI_SEARCH_PROMPT_VERSION = 'ai-search-v1';

function aiSearchPrompt(show, knownLatest) {
  return `Use web search to find the current update status of this Chinese show.
Show: ${show.title}${show.aliases && show.aliases.length ? ` (also known as: ${show.aliases.join(', ')})` : ''}
Type: ${show.kind === 'ai_drama' ? 'AI 漫剧 (AI-generated comic drama)' : '国产动画 (Chinese animation)'}
Platform: ${show.platform || 'unknown'}
Latest episode we already know: ${knownLatest ?? 'none'}

Search Chinese sources (the official platform, Baidu Baike, news, Bangumi, Weibo). Then reply with ONLY one JSON object, no other text:
{"latest_episode": number|null, "latest_episode_date": "YYYY-MM-DD"|null,
 "status": "airing"|"finished"|"upcoming"|"unknown",
 "schedule_note": "short Chinese text like 每周六 11:00 or 日更"|null,
 "premise": "2-3 sentence Simplified Chinese summary of what the show is about"|null,
 "recent_episodes": [{"number": number, "date": "YYYY-MM-DD"|null, "title": string|null, "summary": "one short Simplified Chinese sentence"|null}],
 "next_season_note": "Simplified Chinese note about upcoming seasons"|null}
List at most 3 recent_episodes, newest first. Each episode summary is ONE short sentence that says roughly what happens, without major spoilers.
Use null when unsure; never guess numbers.`;
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI search returned no JSON');
  return JSON.parse(text.slice(start, end + 1));
}

let anthropic = null;
function getClaude() {
  const key = process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('AI search needs CLAUDE_API_KEY');
  if (!anthropic) {
    const mod = require('@anthropic-ai/sdk');
    const Anthropic = mod.default || mod;
    anthropic = new Anthropic({ apiKey: key, maxRetries: 1 });
  }
  return anthropic;
}

// One Claude request with server-side web tools; returns the parsed JSON reply.
async function claudeSearchJson(prompt, { maxUses = 4, fetchPages = false, maxTokens = 4000, timeoutMs = 50000 } = {}) {
  const client = getClaude();
  const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: maxUses }];
  if (fetchPages) tools.push({ type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 3 });
  const messages = [{ role: 'user', content: prompt }];
  let response;
  for (let turn = 0; turn < 3; turn += 1) {
    response = await client.messages.create(
      { model, max_tokens: maxTokens, output_config: { effort: 'low' }, tools, messages },
      { timeout: timeoutMs }
    );
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }
  if (response.stop_reason === 'refusal') throw new Error('AI search was declined');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { data: extractJson(text), model: response.model };
}

async function aiWebSearchAdapter({ show }) {
  const client = getClaude();
  const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
  const messages = [{ role: 'user', content: aiSearchPrompt(show, show.latest_episode) }];
  let response;
  for (let turn = 0; turn < 3; turn += 1) {
    response = await client.messages.create(
      {
        model,
        max_tokens: 4000,
        output_config: { effort: 'low' },
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 4 }],
        messages,
      },
      { timeout: 50000 }
    );
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }
  if (response.stop_reason === 'refusal') throw new Error('AI search was declined');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const data = extractJson(text);
  const episodes = (Array.isArray(data.recent_episodes) ? data.recent_episodes : [])
    .map((e) => ({
      number: Number(e.number),
      title: e.title || null,
      airedAt: e.date ? `${e.date}T12:00:00+08:00` : null,
      summary: e.summary || null,
      url: null,
    }))
    .filter((e) => Number.isFinite(e.number) && e.number > 0);
  const latest = Number(data.latest_episode);
  if (Number.isFinite(latest) && latest > 0 && !episodes.some((e) => e.number === latest)) {
    episodes.push({
      number: latest,
      title: null,
      airedAt: data.latest_episode_date ? `${data.latest_episode_date}T12:00:00+08:00` : null,
      summary: null,
      url: null,
    });
  }
  return {
    show: {
      premise: data.premise || null,
      status: ['airing', 'finished', 'upcoming'].includes(data.status) ? data.status : null,
      scheduleNote: data.schedule_note || null,
      nextSeasonNote: data.next_season_note || null,
    },
    episodes,
    ai: { model: response.model, promptVersion: AI_SEARCH_PROMPT_VERSION, output: data },
  };
}

const RECAP_PROMPT_VERSION = 'episode-recap-v1';

// One web search for one episode's plot. Returns a short Simplified Chinese recap or null.
async function searchEpisodeRecap(show, episode) {
  const client = getClaude();
  const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
  const prompt = `Use web search to find what happens in this episode of a Chinese show.
Show: ${show.title}${show.aliases && show.aliases.length ? ` (also known as: ${show.aliases.join(', ')})` : ''}
Platform: ${show.platform || 'unknown'}
Episode: ${episode.number}${episode.title ? ` 「${episode.title}」` : ''}${episode.aired_at ? `, aired ${String(episode.aired_at).slice(0, 10)}` : ''}

Look for episode guides, Bilibili/Baidu/Weibo/Douban discussion, or news. Reply with ONLY one JSON object:
{"summary": "1-2 short Simplified Chinese sentences on what THIS episode is about, light on spoilers"|null}
Use null if you cannot find this specific episode; never invent events.`;
  const messages = [{ role: 'user', content: prompt }];
  let response;
  for (let turn = 0; turn < 3; turn += 1) {
    response = await client.messages.create(
      {
        model,
        max_tokens: 2000,
        output_config: { effort: 'low' },
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }],
        messages,
      },
      { timeout: 40000 }
    );
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }
  if (response.stop_reason === 'refusal') return { summary: null, model: response.model };
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const data = extractJson(text);
  const summary = typeof data.summary === 'string' && data.summary.trim() ? data.summary.trim() : null;
  return { summary, model: response.model, promptVersion: RECAP_PROMPT_VERSION };
}

const ADAPTERS = {
  bangumi_api: bangumiAdapter,
  bilibili_pgc: bilibiliAdapter,
  ai_web_search: aiWebSearchAdapter,
};

// Finds an official poster/cover image URL for a show that public databases don't have.
// AI web search for a poster: returns several candidate image URLs and the pages they came from,
// because many image hosts refuse downloads from servers. The caller tries them in order.
async function findCoverImage(show) {
  const prompt = `Find the official poster / cover image of this Chinese show (anime, 国产动画 or AI 漫剧 / 短剧).
Show: ${show.title}${show.aliases && show.aliases.length ? ` (also known as: ${show.aliases.join(', ')})` : ''}
Platform: ${show.platform || 'unknown'}
Look at its 豆瓣, 百度百科, platform page (红果, 抖音, B站, 优酷, 腾讯视频, 爱奇艺), or news articles about it.
红果短剧 / 番茄 covers are usually hosted on fqnovelpic.com or byteimg.com; news articles on sina, qq, 163 or sohu
often include the poster too. Web-fetch a page to read its real image URLs instead of guessing them.
Only return images that really are this show's poster or key art (not a logo, avatar or unrelated picture).
Give up to 4 direct image URLs (.jpg/.png/.webp, preferably large) and up to 4 pages that show the poster.
Reply with ONLY one JSON object:
{"images": ["https://..."], "pages": ["https://..."]}`;
  const { data } = await claudeSearchJson(prompt, { maxUses: 4, fetchPages: true, maxTokens: 3000 });
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));
  return { images: list(data.images || data.image_url).slice(0, 4), pages: list(data.pages || data.page_url).slice(0, 4) };
}

module.exports = {
  ADAPTERS,
  extractJson,
  aiSearchPrompt,
  searchEpisodeRecap,
  RECAP_PROMPT_VERSION,
  claudeSearchJson,
  findCoverImage,
  namesOf,
  norm,
  biliHeaders,
  bgmHeaders,
  BGM,
  fetchJson,
  BROWSER_UA,
};
