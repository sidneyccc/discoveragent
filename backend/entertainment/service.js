// Read model for the Entertainment page, plus usage tracking.
const { query, isDatabaseConfigured } = require('./db');
const { runDueCrawls, countDueTargets } = require('./crawler');
const { cachedImageKeys } = require('./images');
const { getDiscoveries, isDiscoveryDue, runDiscovery } = require('./discovery');

const imageUrl = (key) => `/api/entertainment?image=${encodeURIComponent(key)}`;

async function recordVisit() {
  await query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ('entertainment_last_visit', to_jsonb(now()), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
  );
}

async function getLastVisitAt() {
  const { rows } = await query(`SELECT updated_at FROM app_state WHERE key = 'entertainment_last_visit'`);
  return rows[0] ? new Date(rows[0].updated_at).getTime() : 0;
}

async function getEntertainmentPayload() {
  const shows = (
    await query(
      `SELECT sh.id, sh.slug, sh.title, sh.aliases, sh.kind, sh.status, sh.platform, sh.watch_url, sh.schedule, sh.premise,
              sh.tags, sh.cover_url, sh.latest_episode::float AS latest_episode, sh.latest_episode_at, sh.next_season_note,
              sh.last_checked_at,
              (SELECT count(*)::int FROM episodes e WHERE e.show_id = sh.id AND e.first_seen_at > now() - interval '7 days') AS new_count_7d,
              COALESCE((SELECT json_agg(x ORDER BY x.number DESC) FROM (
                 SELECT number::float AS number, title, aired_at, summary, url, first_seen_at FROM episodes e
                  WHERE e.show_id = sh.id ORDER BY e.number DESC LIMIT 6) x), '[]'::json) AS recent_episodes,
              COALESCE((SELECT json_agg(json_build_object('domain', s.domain_id, 'url', s.url, 'status', t.last_status,
                         'lastRunAt', t.last_run_at, 'nextRunAt', t.next_run_at, 'error', t.last_error) ORDER BY s.priority)
                 FROM show_sources s LEFT JOIN crawl_targets t ON t.show_source_id = s.id WHERE s.show_id = sh.id), '[]'::json) AS sources
         FROM shows sh WHERE sh.active
        ORDER BY (sh.status = 'finished'), sh.latest_episode_at DESC NULLS LAST, sh.id`
    )
  ).rows;
  const updates = (
    await query(
      `SELECT sh.slug, sh.title, sh.platform, sh.watch_url, count(*)::int AS count,
              max(e.number)::float AS latest_number, max(e.first_seen_at) AS first_seen_at,
              (array_agg(e.title ORDER BY e.number DESC))[1] AS latest_title,
              (array_agg(e.summary ORDER BY e.number DESC))[1] AS latest_summary,
              (array_agg(e.url ORDER BY e.number DESC))[1] AS latest_url
         FROM episodes e JOIN shows sh ON sh.id = e.show_id AND sh.active
        WHERE e.first_seen_at > now() - interval '7 days'
        GROUP BY sh.id ORDER BY max(e.first_seen_at) DESC`
    )
  ).rows;
  const meta = (
    await query(`SELECT max(last_run_at) AS last_crawl_at FROM crawl_targets`)
  ).rows[0];
  // Links open where you can watch: the platform page. Database pages (bgm.tv) are reference
  // only and stay under 来源.
  const watchable = (url, fallback) => {
    const u = url && !/(^|\/\/)([a-z0-9-]+\.)*bgm\.tv\//i.test(url) ? url : fallback;
    return u ? String(u).replace(/^http:\/\//, 'https://') : null;
  };
  for (const sh of shows) {
    sh.watch_url = watchable(sh.watch_url, null);
    for (const ep of sh.recent_episodes || []) ep.url = watchable(ep.url, sh.watch_url);
  }
  for (const u of updates) {
    u.watch_url = watchable(u.watch_url, null);
    u.latest_url = watchable(u.latest_url, u.watch_url);
  }
  const images = await cachedImageKeys();
  const coverFor = (key, fallback) => (images.has(key) ? imageUrl(key) : fallback || null);
  for (const sh of shows) sh.cover = coverFor(`show:${sh.slug}`, null);
  for (const u of updates) u.cover = coverFor(`show:${u.slug}`, null);
  const discoveries = await getDiscoveries();
  for (const list of [discoveries.hot, discoveries.forYou]) for (const d of list) d.cover = coverFor(`disc:${d.id}`, null);
  return {
    configured: true,
    shows,
    updates,
    discoveries,
    discoverDue: await isDiscoveryDue(),
    due: await countDueTargets(),
    lastCrawlAt: meta.last_crawl_at,
    generatedAt: new Date().toISOString(),
  };
}

// Scheduled refresh: only while the page is in use (opened within the last day).
async function runScheduledEntertainmentRefresh() {
  if (!isDatabaseConfigured()) return { skipped: 'no-database' };
  const lastVisit = await getLastVisitAt();
  if (!lastVisit || Date.now() - lastVisit > 24 * 3600 * 1000) return { skipped: 'paused-idle' };
  const crawl = await runDueCrawls({ budgetMs: 200000, limit: 30 });
  const discovery = await runDiscovery().catch((e) => ({ error: String(e && e.message) }));
  return { ...crawl, discovery };
}

module.exports = { getEntertainmentPayload, recordVisit, getLastVisitAt, runScheduledEntertainmentRefresh, isDatabaseConfigured };
