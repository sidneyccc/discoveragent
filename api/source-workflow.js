const { ApiError, getSourceWorkflow, recordApiUsage, enforceRateLimit, getClientIpFromReq } = require('../backend/api-core');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

module.exports = async function handler(req, res) {
  const endpoint = '/api/source-workflow';
  const startTs = Date.now();
  cors(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    recordApiUsage({ endpoint, method: req.method, statusCode: 405, durationMs: Date.now() - startTs });
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  const wantsStream = Boolean(req.body?.stream);
  let streamStarted = false;
  try {
    const ip = getClientIpFromReq(req);
    enforceRateLimit(ip);

    // Streaming mode: send newline-delimited JSON progress events while the refresh runs
    // ({type:'source'|'clustered'}), then a final {type:'result', data}.
    const writeEvent = (event) => {
      if (!streamStarted) {
        streamStarted = true;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
      }
      res.write(`${JSON.stringify(event)}\n`);
    };

    const result = await getSourceWorkflow({
      sources: req.body?.sources,
      preferredLanguage: req.body?.preferredLanguage,
      forceRefresh: Boolean(req.body?.forceRefresh),
      maxAgeMs: req.body?.maxAgeMs,
      allowStale: Boolean(req.body?.allowStale),
      visit: Boolean(req.body?.visit),
      onEvent: wantsStream ? writeEvent : null,
    });

    recordApiUsage({
      endpoint,
      method: req.method,
      statusCode: 200,
      durationMs: Date.now() - startTs,
      cacheHit: Boolean(result?.cache?.hit),
      cacheBackend: typeof result?.cache?.backend === 'string' ? result.cache.backend : '',
    });
    if (wantsStream) {
      writeEvent({ type: 'result', data: result });
      return res.end();
    }
    return res.status(200).json(result);
  } catch (error) {
    if (streamStarted) {
      const message = error instanceof ApiError ? error.message : 'Unexpected source workflow server error.';
      console.error('Source workflow failed mid-stream:', error);
      recordApiUsage({ endpoint, method: req.method, statusCode: 500, durationMs: Date.now() - startTs });
      res.write(`${JSON.stringify({ type: 'error', error: message })}\n`);
      return res.end();
    }
    if (error instanceof ApiError) {
      recordApiUsage({ endpoint, method: req.method, statusCode: error.statusCode, durationMs: Date.now() - startTs });
      if (error.statusCode === 429 && error.details) {
        res.setHeader('Retry-After', error.details);
      }
      if (error.statusCode !== 429 && error.details) {
        console.error('Upstream AI error details:', error.details);
      }
      return res.status(error.statusCode).json({ error: error.message });
    }

    console.error('Unexpected source workflow server error:', error);
    recordApiUsage({ endpoint, method: req.method, statusCode: 500, durationMs: Date.now() - startTs });
    return res.status(500).json({
      error: 'Unexpected source workflow server error.',
      details: error instanceof Error ? error.message : String(error),
    });
  }
};
