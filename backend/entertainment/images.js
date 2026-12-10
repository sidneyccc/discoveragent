// Cover images are downloaded once and stored in Postgres, then served from our own API.
// That avoids broken hotlinks (Bilibili blocks other sites' referers) and slow image hosts.
const { query } = require('./db');
const { findCoverImage, BROWSER_UA } = require('./adapters');

const MAX_BYTES = 1.5 * 1024 * 1024;

function refererFor(url) {
  const host = new URL(url).hostname;
  if (/hdslb\.com|bilibili/.test(host)) return 'https://www.bilibili.com/';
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

// Caches covers for shows and discoveries that don't have one yet. Shows without any cover URL
// get one AI search for an official poster. Failed attempts are retried after a week.
async function ensureCovers({ limit = 6, budgetMs = 30000 } = {}) {
  const started = Date.now();
  const { rows } = await query(
    `SELECT * FROM (
       SELECT 'show:' || sh.slug AS key, sh.cover_url AS url, sh.id AS show_id, NULL::int AS discovery_id,
              sh.title, sh.aliases, sh.platform
         FROM shows sh WHERE sh.active
       UNION ALL
       SELECT 'disc:' || d.id, d.cover_url, NULL, d.id, d.title, '{}'::text[], d.platform
         FROM discoveries d WHERE d.status <> 'dismissed' AND d.last_seen_at > now() - interval '30 days'
     ) c
     WHERE NOT EXISTS (SELECT 1 FROM images i WHERE i.key = c.key AND (i.bytes IS NOT NULL OR i.fetched_at > now() - interval '7 days'))
     ORDER BY (c.url IS NULL), c.key
     LIMIT $1`,
    [limit]
  );
  const results = [];
  await Promise.all(
    rows.map(async (r) => {
      if (Date.now() - started > budgetMs) return;
      let url = r.url;
      let found = 'source';
      if (!url && process.env.CLAUDE_API_KEY) {
        try {
          const hit = await findCoverImage({ title: r.title, aliases: r.aliases, platform: r.platform });
          url = hit.imageUrl;
          found = 'ai';
          if (url && !(await cacheImage(r.key, url)) && hit.pageUrl) url = await ogImageOf(hit.pageUrl);
          else if (url) {
            await saveCoverUrl(r, url);
            results.push({ key: r.key, ok: true, via: found });
            return;
          }
        } catch (error) {
          url = null;
        }
      }
      if (!url) {
        await query(
          `INSERT INTO images (key, error) VALUES ($1, 'no cover found') ON CONFLICT (key) DO UPDATE SET error = EXCLUDED.error, fetched_at = now()`,
          [r.key]
        );
        results.push({ key: r.key, ok: false });
        return;
      }
      const ok = await cacheImage(r.key, url);
      if (ok) await saveCoverUrl(r, url);
      results.push({ key: r.key, ok, via: found });
    })
  );
  return results;
}

async function saveCoverUrl(r, url) {
  if (r.show_id) await query('UPDATE shows SET cover_url = COALESCE(cover_url, $2) WHERE id = $1', [r.show_id, url]);
  if (r.discovery_id) await query('UPDATE discoveries SET cover_url = COALESCE(cover_url, $2) WHERE id = $1', [r.discovery_id, url]);
}

async function getImage(key) {
  const { rows } = await query('SELECT content_type, bytes FROM images WHERE key = $1 AND bytes IS NOT NULL', [key]);
  return rows[0] || null;
}

async function cachedImageKeys() {
  const { rows } = await query('SELECT key FROM images WHERE bytes IS NOT NULL');
  return new Set(rows.map((r) => r.key));
}

module.exports = { ensureCovers, getImage, cachedImageKeys, cacheImage, ogImageOf };
