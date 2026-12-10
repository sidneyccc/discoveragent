// Postgres access for the Entertainment tracker (Neon in production via DATABASE_URL).
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
let pool = null;
let migrated = null;

function isDatabaseConfigured() {
  return Boolean(DATABASE_URL);
}

function getPool() {
  if (!pool) {
    const needsSsl = /sslmode=require|neon\.tech/.test(DATABASE_URL);
    pool = new Pool({
      connectionString: DATABASE_URL,
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }
  return pool;
}

async function query(text, params = []) {
  await ensureSchema();
  return getPool().query(text, params);
}

// Each entry runs once, in order; schema_migrations records what has run.
const MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS domains (
    id text PRIMARY KEY,
    name text NOT NULL,
    base_url text,
    adapter text NOT NULL,
    config jsonb NOT NULL DEFAULT '{}'::jsonb,
    min_interval_ms integer NOT NULL DEFAULT 1000,
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS shows (
    id serial PRIMARY KEY,
    slug text UNIQUE NOT NULL,
    title text NOT NULL,
    aliases text[] NOT NULL DEFAULT '{}',
    kind text NOT NULL DEFAULT 'donghua',
    status text NOT NULL DEFAULT 'unknown',
    schedule jsonb NOT NULL DEFAULT '{}'::jsonb,
    premise text,
    tags text[] NOT NULL DEFAULT '{}',
    cover_url text,
    watch_url text,
    platform text,
    latest_episode numeric,
    latest_episode_at timestamptz,
    next_season_note text,
    last_checked_at timestamptz,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS show_sources (
    id serial PRIMARY KEY,
    show_id integer NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
    domain_id text NOT NULL REFERENCES domains(id),
    external_id text,
    url text,
    query text,
    priority integer NOT NULL DEFAULT 100,
    enabled boolean NOT NULL DEFAULT true,
    UNIQUE (show_id, domain_id)
  );
  CREATE TABLE IF NOT EXISTS episodes (
    id serial PRIMARY KEY,
    show_id integer NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
    number numeric NOT NULL,
    title text,
    aired_at timestamptz,
    summary text,
    url text,
    source_domain text,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (show_id, number)
  );
  CREATE INDEX IF NOT EXISTS episodes_first_seen_idx ON episodes (first_seen_at DESC);
  CREATE TABLE IF NOT EXISTS crawl_targets (
    id serial PRIMARY KEY,
    show_source_id integer UNIQUE NOT NULL REFERENCES show_sources(id) ON DELETE CASCADE,
    next_run_at timestamptz NOT NULL DEFAULT now(),
    last_run_at timestamptz,
    last_status text,
    last_error text,
    consecutive_failures integer NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS crawl_runs (
    id serial PRIMARY KEY,
    target_id integer REFERENCES crawl_targets(id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    status text,
    episodes_seen integer NOT NULL DEFAULT 0,
    new_episodes integer NOT NULL DEFAULT 0,
    error text
  );
  CREATE TABLE IF NOT EXISTS ai_tasks (
    id serial PRIMARY KEY,
    kind text NOT NULL,
    input_hash text NOT NULL,
    prompt_version text NOT NULL,
    provider text,
    model text,
    output jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (kind, input_hash, prompt_version)
  );
  CREATE TABLE IF NOT EXISTS app_state (
    key text PRIMARY KEY,
    value jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  `,
  // 2: premise provenance; one-time cleanup after the first production crawl, where sources
  // ran in parallel and Bilibili numbering clashed with Bangumi's.
  `
  ALTER TABLE shows ADD COLUMN IF NOT EXISTS premise_source text;
  DELETE FROM episodes e USING show_sources s
   WHERE e.source_domain = 'bilibili' AND s.show_id = e.show_id AND s.domain_id = 'bangumi';
  UPDATE episodes SET first_seen_at = COALESCE(aired_at, first_seen_at - interval '30 days');
  UPDATE shows sh SET
    latest_episode = (SELECT max(number) FROM episodes WHERE show_id = sh.id),
    latest_episode_at = (SELECT max(aired_at) FROM episodes WHERE show_id = sh.id),
    premise_source = CASE WHEN premise IS NULL THEN NULL ELSE 'source' END;
  `,
  // 3: re-run the AI search once for shows whose premise is still a platform blurb.
  `
  UPDATE crawl_targets t SET next_run_at = now()
    FROM show_sources s JOIN shows sh ON sh.id = s.show_id
   WHERE t.show_source_id = s.id AND s.domain_id = 'ai_search' AND COALESCE(sh.premise_source, '') <> 'ai';
  `,
  // 4: flexible extra fields, cached cover images, discovery lists (charts + recommendations).
  `
  ALTER TABLE shows ADD COLUMN IF NOT EXISTS extra jsonb NOT NULL DEFAULT '{}'::jsonb;
  ALTER TABLE episodes ADD COLUMN IF NOT EXISTS extra jsonb NOT NULL DEFAULT '{}'::jsonb;
  CREATE TABLE IF NOT EXISTS images (
    key text PRIMARY KEY,
    source_url text,
    content_type text,
    bytes bytea,
    error text,
    fetched_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS discoveries (
    id serial PRIMARY KEY,
    list_key text NOT NULL,
    rank integer,
    title text NOT NULL,
    platform text,
    kind text,
    tags text[] NOT NULL DEFAULT '{}',
    description text,
    reason text,
    heat text,
    cover_url text,
    source_url text,
    source_name text,
    extra jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'new',
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (list_key, title)
  );
  UPDATE shows SET schedule = schedule || '{"cadenceHours": 72}'::jsonb WHERE kind = 'ai_drama';
  `,
  // 5: covers now come from more sources (Bangumi, Bilibili, Douban, AI), so retry every failed one.
  `
  DELETE FROM images WHERE bytes IS NULL;
  `,
];

async function ensureSchema() {
  if (!isDatabaseConfigured()) {
    const error = new Error('Database is not configured (DATABASE_URL missing).');
    error.code = 'NO_DATABASE';
    throw error;
  }
  if (!migrated) {
    migrated = (async () => {
      const client = await getPool().connect();
      try {
        await client.query('SELECT pg_advisory_lock(727001)');
        await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
        const { rows } = await client.query('SELECT version FROM schema_migrations');
        const done = new Set(rows.map((r) => r.version));
        for (let i = 0; i < MIGRATIONS.length; i += 1) {
          if (done.has(i + 1)) continue;
          await client.query('BEGIN');
          await client.query(MIGRATIONS[i]);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [i + 1]);
          await client.query('COMMIT');
        }
        await require('./seed').applySeed(client);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        migrated = null;
        throw error;
      } finally {
        await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
        client.release();
      }
    })();
  }
  return migrated;
}

async function closePool() {
  if (pool) await pool.end();
  pool = null;
  migrated = null;
}

module.exports = { query, ensureSchema, isDatabaseConfigured, closePool, getPool };
