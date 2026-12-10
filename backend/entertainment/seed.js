// Initial domains and shows. Safe to re-run: inserts only what is missing and never
// overwrites data the crawlers have filled in.
const DOMAINS = [
  { id: 'bangumi', name: 'Bangumi 番组计划', base_url: 'https://bgm.tv', adapter: 'bangumi_api', min_interval_ms: 1000 },
  { id: 'bilibili', name: '哔哩哔哩', base_url: 'https://www.bilibili.com', adapter: 'bilibili_pgc', min_interval_ms: 1500 },
  { id: 'ai_search', name: 'AI 联网搜索', base_url: null, adapter: 'ai_web_search', min_interval_ms: 0 },
];

// sources: [domainId, { query, external_id, url, priority }]
const SHOWS = [
  {
    slug: 'fanren',
    title: '凡人修仙传',
    aliases: ['凡人修仙传 年番', 'A Record of a Mortal’s Journey to Immortality'],
    kind: 'donghua',
    status: 'airing',
    platform: 'B站',
    watch_url: 'https://search.bilibili.com/bangumi?keyword=%E5%87%A1%E4%BA%BA%E4%BF%AE%E4%BB%99%E4%BC%A0',
    schedule: { weekday: 6, time: '11:00', tz: 'Asia/Shanghai', note: '每周六 11:00' },
    tags: ['修仙', '国创'],
    sources: [
      ['bangumi', { query: '凡人修仙传', priority: 10 }],
      ['bilibili', { query: '凡人修仙传', priority: 20 }],
      ['ai_search', { priority: 90 }],
    ],
  },
  {
    slug: 'linglong',
    title: '灵笼',
    aliases: ['玲珑', 'Ling Cage', '灵笼：落子无悔'],
    kind: 'donghua',
    status: 'finished',
    platform: 'B站',
    watch_url: 'https://search.bilibili.com/bangumi?keyword=%E7%81%B5%E7%AC%BC',
    schedule: {},
    tags: ['末世', '科幻', '国创'],
    next_season_note: '新篇《灵笼：落子无悔》预计 2027 年下半年 B站独播',
    sources: [
      ['bangumi', { query: '灵笼', priority: 10 }],
      ['bilibili', { query: '灵笼', priority: 20 }],
      ['ai_search', { priority: 90 }],
    ],
  },
  {
    slug: 'guangyin',
    title: '光阴之外',
    aliases: ['光阴之外2', 'Beyond Time’s Gaze'],
    kind: 'donghua',
    status: 'airing',
    platform: '优酷',
    watch_url: 'https://so.youku.com/search_video/q_%E5%85%89%E9%98%B4%E4%B9%8B%E5%A4%96',
    schedule: { note: '年番，优酷' },
    tags: ['修仙', '国创'],
    sources: [
      ['bangumi', { query: '光阴之外', priority: 10 }],
      ['ai_search', { priority: 90 }],
    ],
  },
  {
    slug: 'wanyao',
    title: '万妖图录传',
    aliases: ['万妖陀罗传'],
    kind: 'ai_drama',
    status: 'airing',
    platform: '红果短剧',
    watch_url: null,
    schedule: { note: 'AI 漫剧，日更' , cadenceHours: 24 },
    tags: ['AI漫剧', '玄幻'],
    sources: [['ai_search', { priority: 10 }]],
  },
];

async function applySeed(client) {
  for (const d of DOMAINS) {
    await client.query(
      `INSERT INTO domains (id, name, base_url, adapter, min_interval_ms) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [d.id, d.name, d.base_url, d.adapter, d.min_interval_ms]
    );
  }
  for (const s of SHOWS) {
    const { rows } = await client.query(
      `INSERT INTO shows (slug, title, aliases, kind, status, platform, watch_url, schedule, tags, next_season_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id`,
      [s.slug, s.title, s.aliases, s.kind, s.status, s.platform, s.watch_url, s.schedule, s.tags, s.next_season_note || null]
    );
    const showId = rows[0].id;
    for (const [domainId, opts] of s.sources) {
      const src = await client.query(
        `INSERT INTO show_sources (show_id, domain_id, query, external_id, url, priority) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (show_id, domain_id) DO UPDATE SET show_id = EXCLUDED.show_id
         RETURNING id`,
        [showId, domainId, opts.query || null, opts.external_id || null, opts.url || null, opts.priority || 100]
      );
      await client.query(
        `INSERT INTO crawl_targets (show_source_id) VALUES ($1) ON CONFLICT (show_source_id) DO NOTHING`,
        [src.rows[0].id]
      );
    }
  }
}

module.exports = { applySeed, SHOWS, DOMAINS };
