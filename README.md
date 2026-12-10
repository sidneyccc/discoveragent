# DiscoverAgent

DiscoverAgent is an Expo + React Native app (Web + iOS) that generates source-clustered viewpoints for a question and supports voice transcription.

## Stack

- Expo / React Native / Expo Router
- Node.js API (local `backend/server.js`)
- Serverless API routes for deployment (`api/*.js`)
- OpenAI Responses API + Transcriptions API

## Getting Started

### 1) Install

```bash
npm install
```

### 2) Run the app

```bash
npm run web
```

### 3) Run local API server

```bash
npm run api
```

### How news refresh works (usage-based)

Each refresh first fetches the latest headlines from every source **without AI** (RSS/Atom feeds where
available, otherwise headlines extracted from the homepage). Then, **in parallel**, the AI writes a short
summary for each source (from its headlines) and clusters and ranks the top stories. Because the calls run
in parallel, a refresh takes about as long as the slowest single AI call. A source whose headlines have not
changed reuses its previous summary instead of making a new AI call. Each AI call times out after 30-45s,
and if a per-source summary fails, that source shows its plain headlines instead.

While a refresh runs, the page streams results: each source's headlines appear as soon as they are
fetched, its AI summary replaces them when ready, and the ranked stories appear when clustering finishes.

How often refreshes happen follows how much the app is used:

| Usage | Digest is refreshed when older than |
| --- | --- |
| Active: opened on 3+ of the last 7 days, or 3+ times in 24h | 12 hours |
| Normal: otherwise | 24 hours |
| Idle: not opened for 24h+ | Background refresh paused; the next visit shows the last digest instantly and refreshes it in the background |

- The page checks freshness when it opens and when the tab becomes visible again (no timers).
- The "Learn more" detail for the **top 3** ranked stories is generated on the server right after ranking
  (once per refresh, stored with the digest and in the ask cache), so opening them is instant. Other cards
  request their detail only when tapped.
- Every opened detail is kept for 72h in the browser (localStorage) and on the server (ask cache), so
  re-opening a story, even after a page reload, is instant.
- "Discover Latest Highlights" always forces a rebuild.

Per-source feed configuration lives in `backend/news-sources.js` (`SOURCE_FEEDS`). Reuters and AP have no
public RSS, so they are read through Google News RSS restricted to their domain.

The local API server (`npm run api`) checks hourly whether a refresh is due under the rules above.

Optional env vars for the scheduled refresh:

- `SOURCE_REFRESH_ENABLED`: set to `false` to disable the local scheduled check
- `SOURCE_REFRESH_ON_START`: set to `true` to also check at startup (default: `false`)
- `SOURCE_REFRESH_INTERVAL_MS`: how often the local server checks (default: 1 hour, minimum 60000)
- `SOURCE_REFRESH_LANGS`: comma-separated languages to consider (default: `en-US,zh-CN`)
- `SOURCE_REFRESH_SOURCES_JSON`: JSON array of `{ "name": "...", "url": "..." }` to override default source list

### 3.1) Production scheduled refresh (Vercel)

- Scheduled route: `/api/cron-source-refresh`, once daily (`0 1 * * *`) in `vercel.json`
- It refreshes a language only if the app was opened in that language in the last 24h and the digest is due.
  When the app is unused, the cron does nothing and costs nothing.
- Visits are recorded in Redis, so the cron needs Redis to know about usage; without Redis it always skips.
- Auth: set `CRON_SECRET` in Vercel environment variables (Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`).

For the website to reuse prewarmed cache across Vercel serverless instances, configure Redis (`REDIS_REST_URL` + `REDIS_REST_TOKEN`). Without Redis, the browser still keeps its own copy of the last digest (up to 3 days), but the server-side in-memory cache is not reliable across cold starts.

### 4) Optional: enable global Redis cache

The source workflow endpoint supports cross-instance cache via Redis REST (recommended for deployed environments with multiple server instances).

Add these env vars:

- `REDIS_REST_URL`: Redis REST endpoint (for example, Upstash REST URL)
- `REDIS_REST_TOKEN`: bearer token for the REST endpoint
- `REDIS_KEY_PREFIX`: optional key namespace (default: `sidagent`)

If Redis is not configured, the API automatically falls back to in-memory cache.
For persistent dashboard analytics across deployments/restarts, configure Redis (`REDIS_REST_URL` + `REDIS_REST_TOKEN`).

## Product and Design Docs

- Product Brief: `/docs/PRODUCT_BRIEF.md`
- Technical Design: `/docs/TECHNICAL_DESIGN.md`

## Build and Deploy

### Local testing (recommended)

Run the app with live reload in one terminal:

```bash
npm run web
```

Run the local API in a second terminal:

```bash
npm run api
```

Then open `http://localhost:8081`.

### Restart whole app locally

From the project root, stop existing local listeners and relaunch both services:

```bash
for p in 3001 8081; do lsof -tiTCP:$p -sTCP:LISTEN -n -P | xargs -r kill; done
npm run api
```

In a second terminal:

```bash
npm run web
```

### Build static web output

```bash
npm run build:web
```

Output is generated in `/dist`.

### Deploy to Vercel (Frontend + API)

This repo is configured for a single Vercel project that serves:

- frontend static web output from `/dist`
- serverless API routes from `/api/*.js`

`vercel.json` defines:
- `buildCommand`: `npm run build:web`
- `outputDirectory`: `dist`
- cron schedule for `/api/cron-source-refresh` once daily on Hobby/free

Recommended env vars in Vercel:
- `OPENAI_API_KEY`
- `CRON_SECRET`
- `REDIS_REST_URL` and `REDIS_REST_TOKEN` (optional)
- `SOURCE_REFRESH_*` values as needed (optional)
- `EXPO_PUBLIC_API_BASE_URL` can be left unset to use same-origin `/api` calls.

## Project Structure

```text
app/
  _layout.tsx         Root navigator and hamburger menu
  index.tsx           Main question + source clustering page
  dashboard.tsx       Usage metrics dashboard page
  transcript.tsx      Placeholder transcript page

api/
  ask.js              Serverless wrapper for Q&A endpoint
  categorize.js       Serverless wrapper for source clustering endpoint
  cron-source-refresh.js Serverless cron handler for periodic source workflow refresh
  metrics.js          Serverless usage metrics endpoint
  source-workflow.js  Serverless wrapper for all-source summarize + cluster flow
  transcribe.js       Serverless wrapper for transcription endpoint

backend/
  api-core.js         Shared API business logic (single source of truth)
  server.js           Local HTTP server using api-core handlers
docs/
  PRODUCT_BRIEF.md    Product goals, use cases, scope, and constraints
  TECHNICAL_DESIGN.md Architecture, flows, caching, and runtime behavior
```

## API Architecture

To keep behavior consistent across local and deployed environments:

- `backend/api-core.js` contains shared logic (validation, rate limiting, OpenAI calls).
- `backend/api-core.js` also tracks API usage metrics in memory for dashboard reporting.
- `backend/server.js` is a thin local HTTP wrapper.
- `api/*.js` are thin serverless wrappers that reuse the same core logic.

This avoids code drift between local and production API behavior.
