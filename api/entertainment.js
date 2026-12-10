// GET  /api/entertainment?visit=1  -> tracked shows, recent updates, how many crawls are due
// POST /api/entertainment          -> run due crawls now (called by the page in the background), then GET payload
const { ApiError, recordApiUsage, enforceRateLimit, getClientIpFromReq } = require('../backend/api-core');
const { runDueCrawls } = require('../backend/entertainment/crawler');
const { getEntertainmentPayload, recordVisit, isDatabaseConfigured } = require('../backend/entertainment/service');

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
  const done = (status, body) => {
    recordApiUsage({ endpoint, method: req.method, statusCode: status, durationMs: Date.now() - startTs });
    return res.status(status).json(body);
  };
  try {
    enforceRateLimit(getClientIpFromReq(req));
    if (!isDatabaseConfigured()) return done(200, { configured: false, shows: [], updates: [], due: 0 });
    let crawl = null;
    if (req.method === 'POST') {
      crawl = await runDueCrawls({ budgetMs: 45000, limit: 12 });
    } else if (String((req.query && req.query.visit) || '') === '1') {
      await recordVisit();
    }
    const payload = await getEntertainmentPayload();
    return done(200, crawl ? { ...payload, crawl } : payload);
  } catch (error) {
    if (error instanceof ApiError) return done(error.statusCode, { error: error.message });
    console.error('[entertainment] request failed', error);
    return done(500, { error: 'Entertainment service failed.' });
  }
};
