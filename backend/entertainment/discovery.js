// Discovery: a weekly AI 漫剧 chart compiled from public rankings, plus "for you" picks based
// on the shows being followed and the ones dismissed. Stored in the discoveries table.
const { query } = require('./db');
const { claudeSearchJson } = require('./adapters');

const DISCOVERY_INTERVAL_DAYS = 7;

const HOT_PROMPT = `Find the currently most popular Chinese AI 漫剧 (AI comic dramas: AI 动态漫, AI 仿真人剧, 漫剧) right now.
Use public rankings and reports: 红果短剧 漫剧热播榜, DataEye 漫剧榜 (抖音), 抖音/快手 漫剧榜, news articles about this week's or this month's hits.
Reply with ONLY one JSON object:
{"items": [{"rank": number, "title": "show title in Chinese without 《》", "platform": "红果短剧 / 抖音 / 快手 / ...",
  "tags": ["2-3 short Chinese genre tags, e.g. 玄幻, 修仙, 都市, 女频"],
  "description": "ONE short Simplified Chinese sentence on what the show is about, no spoilers",
  "heat": "short popularity note, e.g. 红果热度 4200W or 月播放 3.2亿"|null,
  "source_name": "which ranking or article this came from", "source_url": "https://..."|null}]}
List 10-12 distinct shows, most popular first. Only include shows you actually found in a source; never invent titles.`;

function forYouPrompt(followed, dismissed) {
  return `Recommend Chinese shows for a viewer. They follow: ${followed.join('、') || '（暂无）'}.
They are not interested in: ${dismissed.join('、') || '（无）'}.
They like Chinese 国产动画 (donghua) and AI 漫剧, especially genres similar to what they follow. Use web search to find
currently airing or recently popular titles (2025-2026) that match. Do not recommend shows they already follow or dismissed.
Reply with ONLY one JSON object:
{"items": [{"title": "Chinese title without 《》", "platform": "B站 / 腾讯视频 / 优酷 / 爱奇艺 / 红果短剧 / ...",
  "kind": "donghua" | "ai_drama", "tags": ["2-3 short Chinese genre tags"],
  "description": "ONE short Simplified Chinese sentence on what it is about, no spoilers",
  "reason": "ONE short Simplified Chinese sentence on why it fits this viewer",
  "source_url": "https://..."|null}]}
Give 6 to 8 recommendations, mixing AI 漫剧 and 国产动画. Use null for platform if you are not sure. Never invent titles.`;
}

const cleanTitle = (t) => String(t || '').replace(/[《》]/g, '').trim();

async function upsertItems(listKey, items, runStartedAt) {
  let n = 0;
  for (const [idx, it] of items.entries()) {
    const title = cleanTitle(it.title);
    if (!title || title.length > 60) continue;
    await query(
      `INSERT INTO discoveries (list_key, rank, title, platform, kind, tags, description, reason, heat, source_url, source_name, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (list_key, title) DO UPDATE SET rank = EXCLUDED.rank, platform = COALESCE(EXCLUDED.platform, discoveries.platform),
         heat = EXCLUDED.heat, reason = COALESCE(EXCLUDED.reason, discoveries.reason),
         description = COALESCE(discoveries.description, EXCLUDED.description),
         source_url = COALESCE(EXCLUDED.source_url, discoveries.source_url), source_name = COALESCE(EXCLUDED.source_name, discoveries.source_name),
         last_seen_at = EXCLUDED.last_seen_at`,
      [
        listKey,
        Number.isFinite(Number(it.rank)) ? Number(it.rank) : idx + 1,
        title,
        it.platform && !/待|未知|unknown/i.test(it.platform) ? it.platform : null,
        it.kind === 'donghua' ? 'donghua' : 'ai_drama',
        Array.isArray(it.tags) ? it.tags.slice(0, 3).map(String) : [],
        it.description || null,
        it.reason || null,
        it.heat || null,
        it.source_url || null,
        it.source_name || null,
        runStartedAt,
      ]
    );
    n += 1;
  }
  return n;
}

async function lastDiscoveryRun() {
  const { rows } = await query(`SELECT updated_at FROM app_state WHERE key = 'discovery_last_run'`);
  return rows[0] ? new Date(rows[0].updated_at).getTime() : 0;
}

async function isDiscoveryDue() {
  return Date.now() - (await lastDiscoveryRun()) > DISCOVERY_INTERVAL_DAYS * 86400000;
}

async function runDiscovery({ force = false } = {}) {
  if (!(process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY)) return { skipped: 'no-ai-key' };
  if (!force && !(await isDiscoveryDue())) return { skipped: 'not-due' };
  // Claim the run first so two page loads don't both start one.
  await query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ('discovery_last_run', to_jsonb(now()), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
  );
  const runStartedAt = new Date();
  const followed = (await query(`SELECT title FROM shows WHERE active ORDER BY id`)).rows.map((r) => r.title);
  const dismissed = (await query(`SELECT DISTINCT title FROM discoveries WHERE status = 'dismissed' LIMIT 30`)).rows.map((r) => r.title);
  const [hot, forYou] = await Promise.allSettled([
    claudeSearchJson(HOT_PROMPT, { maxUses: 5, maxTokens: 5000, timeoutMs: 55000 }),
    claudeSearchJson(forYouPrompt(followed, dismissed), { maxUses: 4, maxTokens: 4000, timeoutMs: 55000 }),
  ]);
  const out = {};
  if (hot.status === 'fulfilled') out.hot = await upsertItems('ai_drama_hot', hot.value.data.items || [], runStartedAt);
  else out.hotError = String(hot.reason && hot.reason.message);
  if (forYou.status === 'fulfilled') {
    const items = (forYou.value.data.items || []).filter((it) => !followed.includes(cleanTitle(it.title)));
    out.forYou = await upsertItems('for_you', items, runStartedAt);
  } else out.forYouError = String(forYou.reason && forYou.reason.message);
  if (hot.status === 'rejected' && forYou.status === 'rejected') {
    // Let the next visit try again instead of waiting a week.
    await query(`UPDATE app_state SET updated_at = now() - interval '6 days 20 hours' WHERE key = 'discovery_last_run'`);
  }
  return out;
}

async function getDiscoveries() {
  const { rows } = await query(
    `WITH latest AS (SELECT list_key, max(last_seen_at) AS ts FROM discoveries GROUP BY list_key)
     SELECT d.id, d.list_key, d.rank, d.title, d.platform, d.kind, d.tags, d.description, d.reason, d.heat,
            d.source_url, d.source_name, d.status, d.cover_url, d.last_seen_at
       FROM discoveries d JOIN latest l ON l.list_key = d.list_key AND d.last_seen_at = l.ts
      WHERE d.status <> 'dismissed'
      ORDER BY d.list_key, d.rank NULLS LAST, d.id`
  );
  return {
    hot: rows.filter((r) => r.list_key === 'ai_drama_hot'),
    forYou: rows.filter((r) => r.list_key === 'for_you'),
    updatedAt: (await lastDiscoveryRun()) || null,
  };
}

function slugFor(title) {
  return `d-${Buffer.from(title).toString('hex').slice(0, 24)}`;
}

// Follow a discovered show: it becomes a tracked show checked by AI search every 3 days
// (plus Bangumi for donghua). Its description and cover are filled in on the next crawl.
async function followDiscovery(id) {
  const { rows } = await query('SELECT * FROM discoveries WHERE id = $1', [id]);
  const d = rows[0];
  if (!d) throw new Error('Unknown discovery');
  const kind = d.kind === 'donghua' ? 'donghua' : 'ai_drama';
  const show = await query(
    `INSERT INTO shows (slug, title, kind, status, platform, tags, premise, premise_source, cover_url, schedule, extra)
     VALUES ($1,$2,$3,'airing',$4,$5,$6,NULL,$7,$8,$9)
     ON CONFLICT (slug) DO UPDATE SET active = true
     RETURNING id`,
    [
      slugFor(d.title),
      d.title,
      kind,
      d.platform,
      d.tags,
      d.description,
      d.cover_url,
      kind === 'ai_drama' ? { cadenceHours: 72 } : {},
      { discoveredFrom: d.list_key },
    ]
  );
  const showId = show.rows[0].id;
  const sources = kind === 'donghua' ? [['bangumi', 10], ['ai_search', 90]] : [['ai_search', 10]];
  for (const [domain, priority] of sources) {
    const src = await query(
      `INSERT INTO show_sources (show_id, domain_id, query, priority) VALUES ($1,$2,$3,$4)
       ON CONFLICT (show_id, domain_id) DO UPDATE SET enabled = true RETURNING id`,
      [showId, domain, d.title, priority]
    );
    await query(
      `INSERT INTO crawl_targets (show_source_id, next_run_at) VALUES ($1, now())
       ON CONFLICT (show_source_id) DO UPDATE SET next_run_at = now()`,
      [src.rows[0].id]
    );
  }
  // Reuse the discovery's cover if it was already cached.
  await query(
    `INSERT INTO images (key, source_url, content_type, bytes, fetched_at)
     SELECT 'show:' || $2, source_url, content_type, bytes, now() FROM images WHERE key = 'disc:' || $1 AND bytes IS NOT NULL
     ON CONFLICT (key) DO NOTHING`,
    [id, slugFor(d.title)]
  );
  await query(`UPDATE discoveries SET status = 'followed' WHERE title = $1`, [d.title]);
  return { slug: slugFor(d.title) };
}

async function dismissDiscovery(id) {
  await query(`UPDATE discoveries SET status = 'dismissed' WHERE title = (SELECT title FROM discoveries WHERE id = $1)`, [id]);
}

async function unfollowShow(slug) {
  await query('UPDATE shows SET active = false WHERE slug = $1', [slug]);
  await query(`UPDATE discoveries SET status = 'new' WHERE status = 'followed' AND title = (SELECT title FROM shows WHERE slug = $1)`, [slug]);
}

module.exports = { runDiscovery, isDiscoveryDue, getDiscoveries, followDiscovery, dismissDiscovery, unfollowShow };
