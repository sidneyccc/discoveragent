// Cover images are downloaded once and stored in Postgres, then served from our own API.
// That avoids broken hotlinks (Bilibili blocks other sites' referers) and slow image hosts.
const { query } = require('./db');
const { findCoverImage, BROWSER_UA, fetchJson, namesOf, norm, biliHeaders, bgmHeaders, BGM } = require('./adapters');

const MAX_BYTES = 1.5 * 1024 * 1024;

function refererFor(url) {
  const host = new URL(url).hostname;
  if (/hdslb\.com|bilibili/.test(host)) return 'https://www.bilibili.com/';
  if (/doubanio\.com|douban/.test(host)) return 'https://movie.douban.com/';
  if (/bgm\.tv/.test(host)) return 'https://bgm.tv/';
  return `${new URL(url).origin}/`;
}

async function download(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Referer: refererFor(url), Accept: 'image/avif,image/webp,image/*,*/*;q=0.5' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!type.startsWith('image/')) throw new Error(`not an image (${type || 'unknown type'})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1500) throw new Error('image too small');
    if (buf.length > MAX_BYTES) throw new Error('image too large');
    return { type, buf };
  } finally {
    clearTimeout(timer);
  }
}

// og:image / twitter:image of a web page.
async function ogImageOf(pageUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(pageUrl, { headers: { 'User-Agent': BROWSER_UA }, signal: controller.signal });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 300000);
    const m =
      html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
    if (!m) return null;
    return new URL(m[1].replace(/&amp;/g, '&'), pageUrl).toString();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function cacheImage(key, url) {
  try {
    const absolute = url.startsWith('//') ? `https:${url}` : url.replace(/^http:/, 'https:');
    const { type, buf } = await download(absolute);
    await query(
      `INSERT INTO images (key, source_url, content_type, bytes, error, fetched_at) VALUES ($1,$2,$3,$4,NULL,now())
       ON CONFLICT (key) DO UPDATE SET source_url = EXCLUDED.source_url, content_type = EXCLUDED.content_type,
         bytes = EXCLUDED.bytes, error = NULL, fetched_at = now()`,
      [key, absolute, type, buf]
    );
    return true;
  } catch (error) {
    await query(
      `INSERT INTO images (key, source_url, error, fetched_at) VALUES ($1,$2,$3,now())
       ON CONFLICT (key) DO UPDATE SET error = EXCLUDED.error, fetched_at = now() WHERE images.bytes IS NULL`,
      [key, url, String((error && error.message) || error).slice(0, 300)]
    );
    return false;
  }
}

// ----------------------------------------------------------------- cover candidates
// Free, structured sources first (exact title match only), then an AI web search.
const strip = (t) => String(t || '').replace(/<[^>]+>/g, '');

function titleMatches(names, candidate) {
  const c = norm(strip(candidate));
  if (!c) return false;
  return names.some((n) => c === n || (n.length >= 3 && c.includes(n) && c.length <= n.length + 6));
}

const httpsUrl = (u) => (u ? String(u).replace(/^\/\//, 'https://').replace(/^http:/, 'https:') : null);

async function bangumiCover(item) {
  const data = await fetchJson(`${BGM}/v0/search/subjects?limit=10`, {
    method: 'POST',
    headers: { ...bgmHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: item.title, filter: { type: [2] } }),
  }, 8000);
  const names = namesOf(item);
  const hit = (data.data || []).find((s) => titleMatches(names, s.name_cn) || titleMatches(names, s.name));
  return hit && hit.images ? [httpsUrl(hit.images.large || hit.images.common)] : [];
}

async function bilibiliCovers(item) {
  const names = namesOf(item);
  const out = [];
  for (const type of ['media_bangumi', 'media_ft']) {
    try {
      const data = await fetchJson(
        `https://api.bilibili.com/x/web-interface/search/type?search_type=${type}&keyword=${encodeURIComponent(item.title)}`,
        { headers: await biliHeaders() },
        8000
      );
      for (const r of (data.data && data.data.result) || []) {
        if (titleMatches(names, r.title) && r.cover) out.push(httpsUrl(r.cover));
      }
    } catch {
      // try the next one
    }
    if (out.length) break;
  }
  return out;
}

async function doubanCovers(item) {
  const list = await fetchJson(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(item.title)}`, {
    headers: { 'User-Agent': BROWSER_UA, Referer: 'https://movie.douban.com/' },
  }, 8000);
  const names = namesOf(item);
  return (Array.isArray(list) ? list : [])
    .filter((r) => titleMatches(names, r.title) && r.img)
    .map((r) => httpsUrl(r.img).replace(/\/s_ratio_poster\//, '/m_ratio_poster/'));
}

const SOURCES = [
  ['bangumi', bangumiCover, (it) => it.kind !== 'ai_drama'],
  ['bilibili', bilibiliCovers, () => true],
  ['douban', doubanCovers, () => true],
];

// Tries every candidate until one downloads. Returns { url, via } or { error }.
async function findAndCache(r) {
  const tried = [];
  const tryUrls = async (urls, via) => {
    for (const u of urls.filter(Boolean)) {
      if (tried.includes(u)) continue;
      tried.push(u);
      if (await cacheImage(r.key, u)) return { url: u, via };
    }
    return null;
  };
  if (r.url) {
    const hit = await tryUrls([r.url], 'source');
    if (hit) return hit;
  }
  for (const [via, fn, applies] of SOURCES) {
    if (!applies(r)) continue;
    try {
      const hit = await tryUrls(await fn(r), via);
      if (hit) return hit;
    } catch {
      // next source
    }
  }
  let aiNote = '';
  if (process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY) {
    try {
      const ai = await findCoverImage({ title: r.title, aliases: r.aliases, platform: r.platform });
      let hit = await tryUrls(ai.images, 'ai');
      if (hit) return hit;
      for (const page of ai.pages) {
        const og = await ogImageOf(page);
        hit = og && (await tryUrls([og], 'ai-page'));
        if (hit) return hit;
      }
      aiNote = ` (AI: ${ai.images.length} images, ${ai.pages.length} pages)`;
    } catch (error) {
      aiNote = ` (AI failed: ${String((error && error.message) || error).slice(0, 120)})`;
    }
  }
  return { error: (tried.length ? `none of ${tried.length} candidates downloaded` : 'no cover found') + aiNote };
}

// Caches covers for shows and discoveries that don't have one yet. Failed items retry after 3 days.
async function ensureCovers({ limit = 6, budgetMs = 30000 } = {}) {
  const started = Date.now();
  const { rows } = await query(
    `SELECT * FROM (
       SELECT 'show:' || sh.slug AS key, sh.cover_url AS url, sh.id AS show_id, NULL::int AS discovery_id,
              sh.title, sh.aliases, sh.platform, sh.kind
         FROM shows sh WHERE sh.active
       UNION ALL
       SELECT 'disc:' || d.id, d.cover_url, NULL, d.id, d.title, '{}'::text[], d.platform, d.kind
         FROM discoveries d WHERE d.status <> 'dismissed' AND d.last_seen_at > now() - interval '30 days'
     ) c
     WHERE NOT EXISTS (SELECT 1 FROM images i WHERE i.key = c.key AND (i.bytes IS NOT NULL OR i.fetched_at > now() - interval '3 days'))
     ORDER BY c.key LIKE 'disc:%', c.key
     LIMIT $1`,
    [limit]
  );
  const results = [];
  await Promise.all(
    rows.map(async (r) => {
      if (Date.now() - started > budgetMs) return;
      const hit = await findAndCache(r);
      if (hit.url) {
        await saveCoverUrl(r, hit.url);
        results.push({ key: r.key, ok: true, via: hit.via });
      } else {
        await query(
          `INSERT INTO images (key, error) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET error = EXCLUDED.error, fetched_at = now() WHERE images.bytes IS NULL`,
          [r.key, hit.error]
        );
        results.push({ key: r.key, ok: false, error: hit.error });
      }
    })
  );
  return results;
}

async function saveCoverUrl(r, url) {
  if (r.show_id) await query('UPDATE shows SET cover_url = $2 WHERE id = $1', [r.show_id, url]);
  if (r.discovery_id) await query('UPDATE discoveries SET cover_url = $2 WHERE id = $1', [r.discovery_id, url]);
}

async function getImage(key) {
  const { rows } = await query('SELECT content_type, bytes FROM images WHERE key = $1 AND bytes IS NOT NULL', [key]);
  return rows[0] || null;
}

async function cachedImageKeys() {
  const { rows } = await query('SELECT key FROM images WHERE bytes IS NOT NULL');
  return new Set(rows.map((r) => r.key));
}

async function coverStatus() {
  const { rows } = await query(
    `SELECT key, source_url, error, fetched_at, (bytes IS NOT NULL) AS ok FROM images ORDER BY key`
  );
  return rows;
}

module.exports = { coverStatus, ensureCovers, getImage, cachedImageKeys, cacheImage, ogImageOf };
