// GET  /api/entertainment?visit=1         -> tracked shows, recent updates, discoveries, how much work is due
// GET  /api/entertainment?image=<key>     -> a cached cover image
// POST /api/entertainment                 -> run due crawls (the page calls this in the background)
// POST /api/entertainment {action}        -> discover | follow {id} | dismiss {id} | unfollow {slug}
const { ApiError, recordApiUsage, enforceRateLimit, getClientIpFromReq } = require('../backend/api-core');
const { runDueCrawls } = require('../backend/entertainment/crawler');
const { getEntertainmentPayload, recordVisit, isDatabaseConfigured } = require('../backend/entertainment/service');
const { getImage, coverStatus, ensureCovers } = require('../backend/entertainment/images');
const { query } = require('../backend/entertainment/db');
const { runDiscovery, followDiscovery, dismissDiscovery, unfollowShow } = require('../backend/entertainment/discovery');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

module.exports = async function handler(req, res) {
  const endpoint = '/api/entertainment';
  const startTs = Date.now();
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const q = req.query || {};
  const done = (status, body) => {
    recordApiUsage({ endpoint, method: req.method, statusCode: status, durationMs: Date.now() - startTs });
    return res.status(status).json(body);
  };
  try {
    if (!isDatabaseConfigured()) return done(200, { configured: false, shows: [], updates: [], due: 0 });

    if (req.method === 'GET' && q.image) {
      const img = await getImage(String(q.image));
      if (!img) return res.status(404).json({ error: 'No image.' });
      res.setHeader('Content-Type', img.content_type);
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
      return res.status(200).end(img.bytes);
    }

    if (req.method === 'GET' && q.covers) return done(200, { covers: await coverStatus() });

    enforceRateLimit(getClientIpFromReq(req));
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = {};
      }
    }
    const action = (body && body.action) || null;
    let result = null;
    if (req.method === 'POST') {
      if (action === 'discover') result = { discovery: await runDiscovery() };
      else if (action === 'follow') result = { followed: await followDiscovery(Number(body.id)) };
      else if (action === 'dismiss') result = { dismissed: await dismissDiscovery(Number(body.id)) };
      else if (action === 'retry-covers') {
        await query('DELETE FROM images WHERE bytes IS NULL');
        result = { covers: await ensureCovers({ limit: 6, budgetMs: 40000 }) };
      } else if (action === 'unfollow') result = { unfollowed: await unfollowShow(String(body.slug || '')) };
      else result = { crawl: await runDueCrawls({ budgetMs: 45000, limit: 12 }) };
    } else if (String(q.visit || '') === '1') {
      await recordVisit();
    }
    const payload = await getEntertainmentPayload();
    return done(200, result ? { ...payload, ...result } : payload);
  } catch (error) {
    if (error instanceof ApiError) return done(error.statusCode, { error: error.message });
    console.error('[entertainment] request failed', error);
    return done(500, { error: 'Entertainment service failed.' });
  }
};
