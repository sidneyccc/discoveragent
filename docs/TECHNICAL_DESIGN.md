# DiscoverAgent Technical Design

## 1. Architecture Overview
DiscoverAgent uses a shared API core with two runtime wrappers:
- Local long-running Node server: `/backend/server.js`
- Serverless handlers: `/api/*.js`

Business logic is centralized in `/backend/api-core.js` to keep behavior aligned across local and deployed routes.

## 2. Major Components
### Frontend (Expo Router)
- `/app/index.tsx`: question analysis, source highlights, voice input/transcription integration.
- `/app/dashboard.tsx`: usage metrics dashboard.
- `/app/_layout.tsx`: navigation/menu.

### Backend API Core
- `/backend/api-core.js`:
  - Input validation, prompt construction, model calls.
  - Source fetching + summarization + clustering pipeline.
  - Caching and in-flight de-duplication.
  - Rate limiting and usage metrics aggregation.

### HTTP Wrappers
- `/backend/server.js`: local HTTP server + periodic background refresh worker.
- `/api/*.js`: serverless wrappers with CORS, method guards, and error mapping.

## 3. Key Runtime Flows
### A) Categorize question flow
1. Client posts question to `/api/categorize`.
2. `categorize()` builds source-priority-aware prompt.
3. OpenAI Responses API returns categorized output.
4. Result is rendered as structured rich text.

### B) Source workflow flow
1. Client posts source list + language + `maxAgeMs` (from its usage) + `allowStale` + `visit` to `/api/source-workflow`.
2. `getSourceWorkflow()` records the visit (Redis sorted set, 7-day window) and checks Redis, then memory:
- digest younger than `maxAgeMs`: served as-is
- older and `allowStale`: served with `cache.stale = true` (no AI call); the client then asks again without `allowStale`
- identical concurrent rebuilds share one in-flight promise
3. On rebuild, `runSourceWorkflow()`:
- fetches headlines for every source in parallel via `backend/news-sources.js` (feeds first, homepage headline extraction as fallback; no AI)
- hides sources with fewer than 3 headlines (login/captcha pages)
- in parallel: one AI summary per usable source (`summarizeSourceHeadlines`, cached by headline content, falls back to the headline list on failure) and one AI call (`categorizeSourceSummaries`) to cluster and rank up to 12 stories
- AI requests time out (30s per-source, 45s otherwise); `api/source-workflow.js` has `maxDuration` 60s
4. Response returns `sourceSummaries` (AI summary or headline list per source, with `summaryType` = ai/headlines and `method` = feed/homepage), `clustered`, `meta` (including `aiCalls`), `cache`.

### C) Voice transcription fallback flow
1. Browser speech recognition used if available.
2. Else record audio in browser and POST base64 payload to `/api/transcribe`.
3. Backend sends multipart request to OpenAI transcription API.
4. Transcript appended to question input.

### D) Metrics flow
1. Handlers call `recordApiUsage()` per request.
2. Dashboard polls `/api/metrics` every 30 seconds.
3. `getUsageMetricsSnapshot()` returns totals, endpoint stats, and recent requests.

## 4. Caching and Freshness
Freshness follows usage (`getFreshnessPolicy` in `backend/api-core.js`, mirrored in `app/index.tsx`):
- Active (visited on 3+ of the last 7 days, or 3+ visits in 24h): digest max age 12h.
- Normal: 24h.
- Idle (no visit in 24h): scheduled refresh paused; next visit serves the stale digest, then rebuilds in the background.

Storage:
- Server digest cache kept 72h (memory + optional Redis); staleness is decided per request.
- Browser keeps the last digest 72h in localStorage and a 7-day visit log (`discoveragent:visits`).
- Ask/news-detail cache: 72h (server, memory + Redis); the browser also keeps opened details 72h in localStorage (`discoveragent:news-details`, max 60).

Scheduled refresh (`runUsageAwareRefresh`):
- Vercel Cron daily at 01:00 UTC; local server checks hourly.
- Per language: skip if idle or not yet due (1h slack), otherwise one forced rebuild.

Frontend:
- Checks freshness on mount and when the tab becomes visible; no polling interval.
- Top 3 news-card details are pre-generated server-side after ranking (`precomputeTopNewsDetails`), streamed as `detail` events, returned as `newsDetails`, and written to the ask cache with a prompt identical to the client's `buildNewsDetailPrompt`. Other cards are fetched only when tapped.
- `Discover Latest Highlights` forces a rebuild.

## 5. Data and State
- No persistent relational/document database in current implementation.
- In-memory maps store:
  - rate-limit windows by IP
  - summary/workflow caches
  - usage metrics
- Optional Redis REST is used for cross-instance workflow cache sharing.

## 6. API Endpoints (Current)
- `POST /api/ask`
- `POST /api/categorize`
- `POST /api/transcribe`
- `POST /api/source-summary`
- `POST /api/source-categorize`
- `POST /api/source-clusters`
- `POST /api/source-workflow`
- `GET /api/metrics`

All endpoints include method checks, structured JSON errors, and rate-limit enforcement.

## 7. Reliability, Security, and Limits
- Rate limit: 10 req/min/IP.
- Request timeout for source page fetch: 10s.
- URL protocol guard: HTTP/HTTPS only.
- CORS is open (`*`) for current deployment simplicity.
- Error details from upstream AI calls are logged server-side (non-429 paths).

Known limits:
- HTML snapshot extraction may include noise and can miss dynamic/paywalled content.
- Metrics and in-memory cache reset on process restart.
- Serverless-only runtimes do not provide guaranteed long-lived periodic jobs without external scheduling.

## 8. Environment Configuration
Core:
- `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_TRANSCRIBE_MODEL`
- `CLAUDE_API_KEY` (or `ANTHROPIC_API_KEY`), `CLAUDE_MODEL` (default `claude-haiku-5-5`, the cheapest), `CLAUDE_REASONING_EFFORT` (default `low`)
- `AI_PROVIDER`: `claude` (default: Claude first, OpenAI on any failure), `openai` (the reverse) or `rotate` (alternate per call). Voice transcription always uses OpenAI. `/api/metrics` reports the order and per-provider success counts under `ai`; each news refresh reports `meta.aiProviders`.

Redis cache (optional):
- `REDIS_REST_URL`, `REDIS_REST_TOKEN`, `REDIS_KEY_PREFIX`

Background refresh worker (local server):
- `SOURCE_REFRESH_ENABLED`
- `SOURCE_REFRESH_ON_START`
- `SOURCE_REFRESH_INTERVAL_MS` (minimum 60000)
- `SOURCE_REFRESH_FORCE`
- `SOURCE_REFRESH_LANG`
- `SOURCE_REFRESH_SOURCES_JSON`

Frontend API routing:
- `EXPO_PUBLIC_API_BASE_URL`

## 9. Design Tradeoffs
- Shared core reduces drift between local and serverless behavior.
- In-memory metrics/caching keep implementation simple, but sacrifices durability.
- Periodic local refresh improves freshness for long-running Node deployments, but not for pure serverless without external cron.
