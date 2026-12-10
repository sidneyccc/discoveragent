# 娱乐（Entertainment）追番系统设计

状态：设计稿，待确认后分阶段实现。

## 1. 目标

打开「娱乐」标签，一眼看到：

1. **最新更新**：我追的剧哪些更新了、更新了几集、新集讲了什么。
2. **我的追番**：每部剧的进度（看到第几集 / 更新到第几集）、下次更新时间、状态（连载 / 完结 / 待定档）。
3. **这部讲什么**：剧情简介和前情提要，解决“追太多、忘了内容”的问题。
4. **发现**：按我的口味推荐新剧（偏国产动漫、AI 漫剧），可以点喜欢 / 不喜欢。

并且：

- 新增一部剧、新增一个数据来源网站，都只需要**加数据**（一行配置），不改代码或只加一个小的适配器。
- 抓取频率跟着每部剧的历史更新规律走，并且和新闻一样**跟着使用频率走**：一天没打开就暂停。
- 所有 AI 处理（抽取集数、写剧情提要、推荐）走**同一个 AI 层**，有缓存、有成本记录。

## 2. 存储选型

| 存储 | 用途 |
| --- | --- |
| **Postgres**（Vercel Marketplace 上的 Neon，免费档够用） | 主数据库：剧、来源、集数、抓取计划、抓取记录、AI 结果、我的进度、推荐与反馈。关系型数据（剧 → 多个来源 → 多集）用表最清晰，也方便以后加字段、做查询。 |
| **Redis**（现有 Upstash） | 只做缓存：页面要显示的“娱乐首页摘要”（一次读取就能渲染）、短期锁（防止同一个抓取任务并发跑两次）。 |

> 只用 Redis 也能做（每部剧存成一个 JSON），但“按日期查最近更新”“按标签推荐”“统计每个网站的抓取成功率”这类查询会很别扭，所以推荐 Postgres。

## 3. 数据库结构

```
domains ─┐
         ├─< show_sources >── shows ──< episodes
crawl_targets ─< crawl_runs ─< raw_documents
ai_tasks（统一 AI 层的缓存与记录）
watchlist（我的追番与进度）   feedback / recommendations（推荐）
```

### 3.1 `domains` — 数据来源网站（加网站 = 加一行）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | text PK | `bilibili`、`bangumi`、`youku`、`hongguo`、`web_search` … |
| name | text | 显示名，例如「哔哩哔哩」 |
| base_url | text | |
| adapter | text | 用哪个抓取适配器：`bilibili_pgc`、`bangumi_api`、`html_selectors`、`ai_web_search` |
| config | jsonb | 适配器参数：API 地址模板、CSS 选择器、请求头等 |
| rate_limit_per_min | int | 对这个网站的限速 |
| enabled | bool | 一键停用某个网站 |
| health | jsonb | 最近成功率、最近错误（自动更新，用来发现“某网站开始拦截我们了”） |

### 3.2 `shows` — 剧

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | uuid PK | |
| title | text | 规范名，例如「灵笼」 |
| aliases | text[] | 别名 / 常见错字，例如「玲珑」，搜索和匹配时用 |
| kind | text | `donghua`（国产动画）、`ai_manju`（AI 漫剧）、`anime`、`drama`、`movie` |
| status | text | `airing` 连载、`finished` 完结、`hiatus` 停更、`upcoming` 待定档 |
| schedule | jsonb | 已知排期，例如 `{"weekday":6,"time":"11:00","tz":"Asia/Shanghai"}`；AI 漫剧可为 `{"cadence":"daily"}` |
| premise | text | 一段话“这部讲什么”（AI 生成，来源可追溯） |
| tags | text[] | 修仙、末世、科幻…（推荐用） |
| cover_url | text | |
| country | text | `CN` 等 |
| next_season_note | text | 例如「《灵笼：落子无悔》2027 下半年 B 站」 |
| created_at / updated_at | timestamptz | |

### 3.3 `show_sources` — 一部剧在某个网站上的位置（一部剧可以有多个来源）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | uuid PK | |
| show_id | uuid FK → shows | |
| domain_id | text FK → domains | |
| external_id | text | 网站上的 ID，例如 B 站 `season_id`、Bangumi `subject_id` |
| url | text | 「去看」按钮的链接（官方平台） |
| role | text | `primary`（以它的集数为准）、`metadata`（只取简介 / 标签）、`fallback` |
| last_seen_episode | int | 这个来源最近一次看到的最新集 |

### 3.4 `episodes` — 每一集

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | uuid PK | |
| show_id | uuid FK | |
| season | int | |
| number | int | 集数（年番用总集数，例如凡人修仙传第 203 集） |
| title | text | |
| aired_at | timestamptz | 播出时间（不知道就为空） |
| url | text | |
| summary | text | 本集剧情（官方简介或 AI 摘要） |
| summary_source | text | `official` / `ai` |
| source_id | uuid FK → show_sources | 从哪个来源得到的 |
| first_seen_at | timestamptz | 我们第一次发现它的时间（用来做“最新更新”） |
| 唯一约束 | | `(show_id, season, number)`，重复抓取只会更新，不会重复插入 |

### 3.5 `crawl_targets` — 抓取计划（什么、多久抓一次）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | uuid PK | |
| kind | text | `show_source`（追某部剧）、`domain_listing`（抓网站的时间表 / 排行，用于发现新剧）、`web_search`（AI 联网搜） |
| show_source_id | uuid FK 可空 | |
| domain_id | text FK | |
| params | jsonb | 例如搜索关键词、排行榜类型 |
| cadence | text | `adaptive`（按历史规律）或固定，例如 `daily`、`weekly` |
| next_run_at | timestamptz | 调度器只取 `next_run_at <= now()` 的任务 |
| last_run_at / last_status | | |
| consecutive_failures | int | 连续失败次数，用来退避 |
| priority | int | |

### 3.6 `crawl_runs` 和 `raw_documents` — 抓取记录与原始内容

- `crawl_runs`：每次执行一条：开始 / 结束时间、HTTP 状态、找到几集、新增几集、错误信息、AI 花费。用来排错和看每个网站的健康度。
- `raw_documents`：网页类来源抓下来的原文（截断保存）、`content_hash`。内容没变（hash 相同）就**跳过 AI 处理**，省钱；以后改了抽取逻辑也能对旧原文重新处理，不用重新抓。

### 3.7 `ai_tasks` — 统一 AI 层

| 字段 | 说明 |
| --- | --- |
| id | |
| kind | `extract_episodes`、`episode_recap`、`premise`、`catch_up_recap`、`classify_tags`、`recommend`、`web_search_update` |
| input_hash | `sha256(kind + prompt_version + 输入)`，相同输入直接复用结果 |
| prompt_version | 改提示词时加一，旧缓存自动失效 |
| model | |
| output | jsonb（统一用 JSON Schema 约束输出格式） |
| tokens / cost | 成本记录 |
| created_at | |

### 3.8 `watchlist`、`feedback`、`recommendations` — 我的数据

- `watchlist`：`show_id`、`status`（watching / paused / dropped / plan）、`watched_up_to`（看到第几集，可选）、`last_opened_at`、`rating`、`notes`。
- `feedback`：对推荐的 👍 / 👎 / 不感兴趣，附时间。
- `recommendations`：每次生成的推荐：候选剧（已有 `show_id` 或外部链接）、理由、分数、生成时间。

## 4. 抓取框架

```
调度器 ──> 取到期任务 ──> 适配器抓取 ──> 规范化（结构化 / AI 抽取） ──> 入库去重 ──> 发现新集 ──> AI 补充（剧情、提要） ──> 计算下次时间 ──> 刷新首页摘要（Redis）
```

### 4.1 适配器（每种网站一个，接口统一）

```ts
interface SourceAdapter {
  fetch(target: CrawlTarget, source?: ShowSource): Promise<
    | { kind: 'structured'; episodes: EpisodeInput[]; meta?: ShowMeta }   // API 类：直接得到结构化数据
    | { kind: 'document'; url: string; text: string }                      // 网页类：交给 AI 抽取
  >;
}
```

| 适配器 | 用于 | 说明 |
| --- | --- | --- |
| `bilibili_pgc` | B 站国创 / 番剧（凡人修仙传等） | B 站的公开 JSON 接口（剧集详情、国创时间表），不需要登录。风险：可能拦截服务器请求，需要实测；失败时自动退回 `ai_web_search`。 |
| `bangumi_api` | 几乎所有动画（含优酷、腾讯上的，例如光阴之外） | bgm.tv 的公开 API：每日放送、每集播出日期、简介、标签。也是推荐的数据来源。 |
| `html_selectors` | 有公开页面的网站 | 用 `domains.config` 里的 CSS 选择器取字段；选不到就把页面正文交给 AI 抽取。 |
| `ai_web_search` | 只在 App 里的内容（红果 AI 漫剧，例如万妖图录传）、其他抓不到的 | AI 联网搜索，用固定 JSON 格式返回「最新季 / 最新集 / 更新时间 / 新剧情」，并附来源链接。 |

**原则**：只抓官方平台和公开数据库；「去看」只链到官方平台（B 站、优酷、红果等），不抓盗版播放站。

### 4.2 调度（跟着剧的规律和我的使用走）

- **触发**：Vercel 每日定时任务，加上“打开娱乐标签时”顺带检查到期任务（和新闻一样）。超过 24 小时没打开就不跑。
- **下次时间（`adaptive`）**：
  - 有已知排期（例如周六 11:00）：排在下一次播出时间后 1–2 小时。
  - 没有排期：用最近几集的**间隔中位数**推算（周更约 7 天、日更约 1 天），在预计时间后检查。
  - 完结 / 待定档：每周检查一次有没有新季消息。
  - 失败：按连续失败次数退避（1 小时 → 6 小时 → 1 天），网站健康度变差时提醒。
- **限速与加锁**：每个网站按 `rate_limit_per_min` 限速；每个任务执行时在 Redis 加锁，避免并发重复抓。
- **时长限制**：Vercel 单次函数有时长上限，所以每次只取一批到期任务（例如 10 个），剩下的下次再跑。

### 4.3 统一 AI 层

所有 AI 处理都通过一个入口，例如 `runAiTask(kind, input)`：

1. 计算 `input_hash`，`ai_tasks` 里有就直接返回（不重复花钱）。
2. 取该 `kind` 的提示词模板（带 `prompt_version`）和 JSON Schema。
3. 调用模型（带超时），按 Schema 校验输出；不合格重试一次。
4. 记录 tokens / 成本，写回 `ai_tasks`。

| AI 任务 | 何时运行 | 输出 |
| --- | --- | --- |
| `extract_episodes` | 网页类来源内容有变化时 | `[{season, number, title, aired_at, summary}]` |
| `web_search_update` | `ai_web_search` 任务到期时 | 最新季 / 集、更新时间、新剧情、来源链接 |
| `episode_recap` | 发现新集且没有官方简介时 | 2–3 行本集剧情 |
| `premise` | 新加一部剧时（只做一次） | 一段话「这部讲什么」 + 标签 |
| `catch_up_recap` | 打开某部剧详情、且有未看的集时 | 从“看到第 N 集”到最新的前情提要 |
| `recommend` | 每天最多一次（有打开时） | 基于我的追番标签、👍/👎 和候选池（B 站国创时间表、Bangumi 每日放送、AI 漫剧热榜）的推荐列表和理由 |

## 5. 页面（娱乐标签）

1. **最新更新**：只列有未看新集的剧。「凡人修仙传 · B站 · 更新至第 203 集（+2）· 周六 11:00」+ 两三行新剧情 +「去看 →」「标为已看」。
2. **我的追番**：每行一部：封面、片名、平台、进度（看到 198 / 更新至 203）、下次更新时间或状态标签（已完结 / 待定档 2027）。点开看：这部讲什么、前情提要、最近几集。
3. **发现**：推荐卡片，带推荐理由，可以点 👍 / 👎。
4. **添加**：搜索片名（Bangumi / B 站搜索 + AI 匹配别名），选中即加入追番，自动建好来源和抓取计划。

页面首屏只读 Redis 里的「娱乐首页摘要」，一次请求就能渲染出来，抓取和 AI 处理都在后台进行。

## 6. 初始数据（已核实）

| 剧 | 类型 | 主来源 | 排期 / 状态 |
| --- | --- | --- | --- |
| 凡人修仙传（年番「慕兰之战」，第 177–228 集） | donghua | B 站 | 每周六 11:00，2026-06-13 开播 |
| 灵笼（别名：玲珑） | donghua | B 站 | 第二季 2025-08 完结；《灵笼：落子无悔》2027 下半年 |
| 光阴之外（第二季，年番） | donghua | 优酷（元数据：Bangumi） | 2026-06-20 开播，周更时间待抓取确认 |
| 万妖图录传（别名：万妖陀罗传） | ai_manju | 红果短剧（`ai_web_search`） | 第十四季，累计 1200+ 集，高频更新 |

## 7. 分阶段实现

1. **阶段 1：追番 + 更新提醒**：建表、`bilibili_pgc` / `bangumi_api` / `ai_web_search` 三个适配器、调度器、「最新更新」和「我的追番」两个区块，导入上面 4 部。
2. **阶段 2：剧情**：`premise`、`episode_recap`、`catch_up_recap`，剧详情页。
3. **阶段 3：发现**：候选池抓取、`recommend`、👍 / 👎 反馈。
4. **之后**：`html_selectors` 通用网页适配器、网站健康度面板（放进现有仪表盘）。

## 实现状态（第 1 阶段，已上线）

- 数据库：Neon Postgres（`DATABASE_URL`），首次请求时自动建表并写入初始数据（`backend/entertainment/db.js`、`seed.js`）。
  已实现的表：`domains`、`shows`、`show_sources`、`episodes`、`crawl_targets`、`crawl_runs`、`ai_tasks`、`app_state`。
  不记录观看进度：默认已看到最新一集，“新集”指最近 7 天首次发现的集。
- 适配器（`adapters.js`）：`bangumi_api`（api.bgm.tv）、`bilibili_pgc`（B站番剧接口）、`ai_web_search`（Claude 联网搜索，输出 JSON）。
- 调度（`crawler.js`）：先跑免费的官方来源，再跑 AI 搜索；某部剧的官方来源正常时，AI 搜索只补简介、不写集数，并改为每 7 天一次。
  周更剧在播出后 1 小时检查，日更按 24 小时，完结剧每周一次，失败按 6h→12h→…最长 3 天退避。
- 接口：`GET /api/entertainment?visit=1`（读数据并记录访问）、`POST /api/entertainment`（运行到期的抓取）。
  页面打开后如有到期任务，会在后台静默调用 POST。每日定时任务只在最近 24 小时打开过娱乐页时才抓取。
- 加新剧：在 `seed.js` 的 `SHOWS` 里加一项（片名、别名、平台、来源），部署后自动写入数据库。
