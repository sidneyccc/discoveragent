// Crawl engine: picks due targets, runs adapters, stores episodes, schedules the next run.
const crypto = require('crypto');
const { query } = require('./db');
const { ADAPTERS, searchEpisodeRecap, RECAP_PROMPT_VERSION } = require('./adapters');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SHANGHAI_OFFSET_MS = 8 * HOUR;

// Next weekly airtime (Asia/Shanghai) after `from`, plus a buffer for the upload to appear.
function nextWeeklyAirtime(schedule, from) {
  if (!Number.isInteger(schedule.weekday) || !schedule.time) return null;
  const [hh, mm] = String(schedule.time).split(':').map(Number);
  const local = new Date(from + SHANGHAI_OFFSET_MS);
  const candidate = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hh, mm || 0));
  let days = (schedule.weekday - candidate.getUTCDay() + 7) % 7;
  let ts = candidate.getTime() + days * DAY - SHANGHAI_OFFSET_MS;
  if (ts + HOUR <= from) ts += 7 * DAY;
  return ts + HOUR; // check one hour after airtime
}

function computeNextRun({ show, domainAdapter, ok, failures, episodeDates, now = Date.now() }) {
  if (!ok) return now + Math.min(6 * HOUR * 2 ** Math.max(0, failures - 1), 3 * DAY);
  // Paid AI search is the fallback: run it rarely when free sources are working.
  const aiFactor = domainAdapter === 'ai_web_search' && show.has_free_source ? 7 : 1;
  const schedule = show.schedule || {};
  if (show.status === 'finished') return now + 7 * DAY;
  if (schedule.cadenceHours) return now + Math.max(6, schedule.cadenceHours) * HOUR * aiFactor;
  const weekly = nextWeeklyAirtime(schedule, now);
  if (weekly) return aiFactor > 1 ? now + 7 * DAY : weekly;
  const dates = episodeDates.filter(Boolean).sort((a, b) => a - b).slice(-6);
  if (dates.length >= 3) {
    const gaps = dates.slice(1).map((d, i) => d - dates[i]).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    return now + Math.min(7 * DAY, Math.max(12 * HOUR, median)) * aiFactor;
  }
  return now + DAY * aiFactor;
}

async function loadDueTargets({ limit, force, slugs }) {
  const { rows } = await query(
    `SELECT t.id AS target_id, t.consecutive_failures, t.last_run_at AS target_last_run_at, s.id AS source_id, s.priority AS source_priority, s.domain_id, s.external_id, s.query, s.url AS source_url,
            d.adapter, d.min_interval_ms, sh.*,
            EXISTS (SELECT 1 FROM show_sources s2 JOIN domains d2 ON d2.id = s2.domain_id
                    WHERE s2.show_id = sh.id AND d2.adapter <> 'ai_web_search' AND s2.enabled) AS has_free_source,
            EXISTS (SELECT 1 FROM show_sources s3 JOIN domains d3 ON d3.id = s3.domain_id JOIN crawl_targets t3 ON t3.show_source_id = s3.id
                    WHERE s3.show_id = sh.id AND d3.adapter <> 'ai_web_search' AND t3.last_status = 'ok'
                      AND t3.last_run_at > now() - interval '3 days') AS free_source_ok
       FROM crawl_targets t
       JOIN show_sources s ON s.id = t.show_source_id AND s.enabled
       JOIN domains d ON d.id = s.domain_id AND d.enabled
       JOIN shows sh ON sh.id = s.show_id AND sh.active
      WHERE ($1::boolean OR t.next_run_at <= now())
        AND ($3::text[] IS NULL OR sh.slug = ANY($3::text[]))
      ORDER BY s.priority, t.next_run_at
      LIMIT $2`,
    [Boolean(force), limit, slugs && slugs.length ? slugs : null]
  );
  return rows;
}

// Due crawls plus recent episodes still waiting for a recap attempt.
async function countDueTargets() {
  const { rows } = await query(
    `SELECT (SELECT count(*) FROM crawl_targets t JOIN show_sources s ON s.id = t.show_source_id AND s.enabled
               JOIN shows sh ON sh.id = s.show_id AND sh.active WHERE t.next_run_at <= now())
          + (SELECT count(*) FROM episodes e JOIN shows sh ON sh.id = e.show_id AND sh.active
              WHERE e.summary IS NULL AND COALESCE(e.aired_at, e.first_seen_at) > now() - interval '21 days'
                AND (SELECT count(*) FROM ai_tasks a WHERE a.kind = 'episode_recap' AND a.input_hash LIKE 'ep:' || e.id::text || ':%') < 3
                AND NOT EXISTS (SELECT 1 FROM ai_tasks a WHERE a.kind = 'episode_recap' AND a.input_hash LIKE 'ep:' || e.id::text || ':%'
                                  AND a.created_at > now() - interval '2 days'))
          + (SELECT count(*) FROM shows sh WHERE sh.active AND NOT EXISTS (
               SELECT 1 FROM images i WHERE i.key = 'show:' || sh.slug AND (i.bytes IS NOT NULL OR i.fetched_at > now() - interval '7 days')))
          + (SELECT count(*) FROM discoveries d WHERE d.status <> 'dismissed' AND d.last_seen_at > now() - interval '30 days' AND NOT EXISTS (
               SELECT 1 FROM images i WHERE i.key = 'disc:' || d.id AND (i.bytes IS NOT NULL OR i.fetched_at > now() - interval '7 days'))) AS n`
  );
  return Number(rows[0].n);
}

async function storeResult(row, result) {
  const showId = row.id;
  // First run of a source: what it finds is back catalogue, not "new" episodes.
  const backfill = !row.target_last_run_at;
  // Only the best working source adds episode numbers; lower-priority sources only fill in
  // titles, links and recaps for numbers it already has (platforms number seasons differently).
  const better = await query(
    `SELECT count(*)::int AS n FROM show_sources s JOIN domains d ON d.id = s.domain_id
       LEFT JOIN crawl_targets t ON t.show_source_id = s.id
      WHERE s.show_id = $1 AND s.enabled AND s.priority < $2 AND d.adapter <> 'ai_web_search'
        AND COALESCE(t.last_status, 'pending') <> 'error'`,
    [showId, row.source_priority]
  );
  const canInsert = better.rows[0].n === 0;
  let inserted = 0;
  // Titles like "第183话" / "183" only repeat the number.
  const cleanTitle = (t) => (t && !/^\s*(第\s*)?\d+(\.\d+)?\s*(话|話|集|期)?\s*$/.test(t) ? t.trim() : null);
  for (const raw of result.episodes) {
    const ep = { ...raw, title: cleanTitle(raw.title) };
    if (!canInsert) {
      await query(
        `UPDATE episodes SET title = COALESCE(title, $3), summary = COALESCE(summary, $4), url = COALESCE(url, $5),
                aired_at = COALESCE(aired_at, $6), updated_at = now()
          WHERE show_id = $1 AND number = $2`,
        [showId, ep.number, ep.title, ep.summary, ep.url, ep.airedAt]
      );
      continue;
    }
    const { rows } = await query(
      `INSERT INTO episodes (show_id, number, title, aired_at, summary, url, source_domain, first_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8 THEN COALESCE($4::timestamptz, now() - interval '30 days') ELSE now() END)
       ON CONFLICT (show_id, number) DO UPDATE SET
         title = COALESCE(episodes.title, EXCLUDED.title),
         aired_at = COALESCE(episodes.aired_at, EXCLUDED.aired_at),
         summary = COALESCE(episodes.summary, EXCLUDED.summary),
         url = COALESCE(episodes.url, EXCLUDED.url),
         updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [showId, ep.number, ep.title, ep.airedAt, ep.summary, ep.url, row.domain_id, backfill]
    );
    if (rows[0] && rows[0].inserted) inserted += 1;
  }
  const s = result.show || {};
  const scheduleNote = s.scheduleNote && !(row.schedule && row.schedule.note) ? s.scheduleNote : null;
  // The AI search writes "what is this show about" once; platform blurbs are often promos.
  // After that the premise is kept, so it is not regenerated on every check.
  const isAi = row.adapter === 'ai_web_search';
  await query(
    `UPDATE shows SET
       premise = CASE WHEN $8 AND $2::text IS NOT NULL AND premise_source IS DISTINCT FROM 'ai' THEN $2 ELSE COALESCE(premise, $2) END,
       premise_source = CASE WHEN $8 AND $2::text IS NOT NULL THEN 'ai' WHEN premise IS NULL AND $2::text IS NOT NULL THEN 'source' ELSE premise_source END,
       cover_url = COALESCE(cover_url, $3),
       watch_url = COALESCE($4, watch_url),
       status = COALESCE($5, status),
       next_season_note = COALESCE($6, next_season_note),
       schedule = CASE WHEN $7::text IS NULL THEN schedule ELSE schedule || jsonb_build_object('note', $7::text) END,
       latest_episode = (SELECT max(number) FROM episodes WHERE show_id = $1),
       latest_episode_at = (SELECT max(aired_at) FROM episodes WHERE show_id = $1),
       last_checked_at = now(), updated_at = now()
     WHERE id = $1`,
    [showId, s.premise || null, s.coverUrl || null, s.watchUrl || null, s.status || null, s.nextSeasonNote || null, scheduleNote, isAi]
  );
  if (result.externalId || result.url) {
    await query('UPDATE show_sources SET external_id = COALESCE($2, external_id), url = COALESCE($3, url) WHERE id = $1', [
      row.source_id,
      result.externalId || null,
      result.url || null,
    ]);
  }
  if (result.ai) {
    const hash = crypto.createHash('sha256').update(`${row.slug}|${new Date().toISOString().slice(0, 13)}`).digest('hex');
    await query(
      `INSERT INTO ai_tasks (kind, input_hash, prompt_version, provider, model, output) VALUES ('web_search_update', $1, $2, 'claude', $3, $4)
       ON CONFLICT DO NOTHING`,
      [hash, result.ai.promptVersion, result.ai.model, result.ai.output]
    );
  }
  return inserted;
}

async function runTarget(row) {
  const run = await query('INSERT INTO crawl_runs (target_id) VALUES ($1) RETURNING id', [row.target_id]);
  const runId = run.rows[0].id;
  if (row.adapter === 'ai_web_search') {
    // Free sources ran first in this batch: re-check whether one of them works for this show.
    const fresh = await query(
      `SELECT EXISTS (SELECT 1 FROM show_sources s JOIN domains d ON d.id = s.domain_id JOIN crawl_targets t ON t.show_source_id = s.id
                       WHERE s.show_id = $1 AND d.adapter <> 'ai_web_search' AND t.last_status = 'ok'
                         AND t.last_run_at > now() - interval '3 days') AS ok,
              (SELECT premise_source = 'ai' FROM shows WHERE id = $1) AS has_ai_premise`,
      [row.id]
    );
    row.free_source_ok = fresh.rows[0].ok;
    row.has_ai_premise = fresh.rows[0].has_ai_premise;
  }
  // Skip paid AI search while a free source for the same show is working.
  if (row.adapter === 'ai_web_search' && row.free_source_ok && row.has_ai_premise) {
    await query(`UPDATE crawl_runs SET finished_at = now(), status = 'skipped' WHERE id = $1`, [runId]);
    await query(`UPDATE crawl_targets SET next_run_at = now() + interval '7 days' WHERE id = $1`, [row.target_id]);
    return { slug: row.slug, domain: row.domain_id, status: 'skipped' };
  }
  try {
    const adapter = ADAPTERS[row.adapter];
    if (!adapter) throw new Error(`Unknown adapter ${row.adapter}`);
    const result = await adapter({
      show: row,
      source: { external_id: row.external_id, query: row.query, url: row.source_url },
    });
    const newEpisodes = await storeResult(row, result);
    const dates = (await query('SELECT aired_at FROM episodes WHERE show_id = $1 AND aired_at IS NOT NULL ORDER BY number DESC LIMIT 6', [row.id])).rows.map(
      (r) => new Date(r.aired_at).getTime()
    );
    const fresh = (await query('SELECT * FROM shows WHERE id = $1', [row.id])).rows[0];
    const nextRun = computeNextRun({
      show: { ...fresh, has_free_source: row.free_source_ok },
      domainAdapter: row.adapter,
      ok: true,
      failures: 0,
      episodeDates: dates,
    });
    await query(
      `UPDATE crawl_targets SET last_run_at = now(), last_status = 'ok', last_error = NULL, consecutive_failures = 0, next_run_at = $2 WHERE id = $1`,
      [row.target_id, new Date(nextRun)]
    );
    await query(`UPDATE crawl_runs SET finished_at = now(), status = 'ok', episodes_seen = $2, new_episodes = $3 WHERE id = $1`, [
      runId,
      result.episodes.length,
      newEpisodes,
    ]);
    return { slug: row.slug, domain: row.domain_id, status: 'ok', episodes: result.episodes.length, newEpisodes };
  } catch (error) {
    const message = String((error && error.message) || error).slice(0, 500);
    const failures = (row.consecutive_failures || 0) + 1;
    const nextRun = computeNextRun({ show: row, domainAdapter: row.adapter, ok: false, failures, episodeDates: [] });
    await query(
      `UPDATE crawl_targets SET last_run_at = now(), last_status = 'error', last_error = $2, consecutive_failures = $3, next_run_at = $4 WHERE id = $1`,
      [row.target_id, message, failures, new Date(nextRun)]
    );
    await query(`UPDATE crawl_runs SET finished_at = now(), status = 'error', error = $2 WHERE id = $1`, [runId, message]);
    console.warn(`[entertainment] ${row.slug}/${row.domain_id} failed:`, message);
    return { slug: row.slug, domain: row.domain_id, status: 'error', error: message };
  }
}

// Runs due targets. Different domains run in parallel; one domain's targets run one at a
// time with its min interval, so no site gets bursts of requests.
async function runDueCrawls({ limit = 12, budgetMs = 45000, force = false, slugs = null } = {}) {
  const started = Date.now();
  const rows = await loadDueTargets({ limit, force, slugs });
  const byDomain = new Map();
  for (const r of rows) {
    if (!byDomain.has(r.domain_id)) byDomain.set(r.domain_id, []);
    byDomain.get(r.domain_id).push(r);
  }
  const results = [];
  const runDomains = (lists) => Promise.all(
    lists.map(async (list) => {
      for (let i = 0; i < list.length; i += 1) {
        if (Date.now() - started > budgetMs) break;
        if (i > 0 && list[i].min_interval_ms) await new Promise((r) => setTimeout(r, list[i].min_interval_ms));
        results.push(await runTarget(list[i]));
      }
    })
  );
  // Free official sources first, then the paid AI search fallback.
  const lists = [...byDomain.values()];
  await runDomains(lists.filter((l) => l[0].adapter !== 'ai_web_search'));
  await runDomains(lists.filter((l) => l[0].adapter === 'ai_web_search'));
  const remaining = budgetMs - (Date.now() - started);
  const [recaps, covers] =
    remaining > 15000
      ? await Promise.all([
          fillEpisodeRecaps({ limit: 4, budgetMs: remaining - 5000 }),
          require('./images').ensureCovers({ limit: 6, budgetMs: remaining - 5000 }),
        ])
      : [[], []];
  return { ran: results.length, durationMs: Date.now() - started, results, recaps, covers };
}

// Recaps for recently aired episodes that have none, newest first. Each episode is tried
// at most 3 times, 2 days apart (guides for a new episode often appear a few days later).
async function fillEpisodeRecaps({ limit = 4, budgetMs = 40000 } = {}) {
  if (!(process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY)) return [];
  const started = Date.now();
  const { rows } = await query(
    `SELECT e.id AS episode_id, e.number::float AS number, e.title, e.aired_at, sh.id AS show_id, sh.title AS show_title,
            sh.aliases, sh.platform
       FROM episodes e JOIN shows sh ON sh.id = e.show_id AND sh.active
      WHERE e.summary IS NULL AND COALESCE(e.aired_at, e.first_seen_at) > now() - interval '21 days'
        AND (SELECT count(*) FROM ai_tasks a WHERE a.kind = 'episode_recap' AND a.input_hash LIKE 'ep:' || e.id::text || ':%') < 3
        AND NOT EXISTS (SELECT 1 FROM ai_tasks a WHERE a.kind = 'episode_recap' AND a.input_hash LIKE 'ep:' || e.id::text || ':%'
                          AND a.created_at > now() - interval '2 days')
      ORDER BY COALESCE(e.aired_at, e.first_seen_at) DESC
      LIMIT $1`,
    [limit]
  );
  const out = await Promise.all(
    rows.map(async (r) => {
      if (Date.now() - started > budgetMs) return null;
      try {
        const res = await searchEpisodeRecap(
          { title: r.show_title, aliases: r.aliases, platform: r.platform },
          { number: r.number, title: r.title, aired_at: r.aired_at }
        );
        await query(
          `INSERT INTO ai_tasks (kind, input_hash, prompt_version, provider, model, output)
           VALUES ('episode_recap', $1, $2, 'claude', $3, $4) ON CONFLICT DO NOTHING`,
          [`ep:${r.episode_id}:${Date.now()}`, RECAP_PROMPT_VERSION, res.model, { summary: res.summary }]
        );
        if (res.summary) await query('UPDATE episodes SET summary = $2, updated_at = now() WHERE id = $1 AND summary IS NULL', [r.episode_id, res.summary]);
        return { show: r.show_title, number: r.number, found: Boolean(res.summary) };
      } catch (error) {
        return { show: r.show_title, number: r.number, error: String((error && error.message) || error).slice(0, 200) };
      }
    })
  );
  return out.filter(Boolean);
}

module.exports = {
  fillEpisodeRecaps, runDueCrawls, countDueTargets, computeNextRun, nextWeeklyAirtime };
