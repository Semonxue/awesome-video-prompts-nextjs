# SEO 收录现状基线快照 — 2026-10-08

> 用途：**改动前后的唯一对照基准**。一周后（2026-10-15 左右）重跑 §5 的流程，
> 把新数据追加到本文件末尾的「复测记录」表里做差值对比。
> 任何"收录变好了"的结论都必须能追溯到这张表，不接受"感觉好多了"。
>
> 采集时间：2026-10-07 23:06 – 2026-10-08 00:20 CST
> 采集人：Mavis（自动化审计）
> 对应线上 commit：`48b9d32`（`fix(seo): P0+P1 修复`）

---

## 1. 采集方式说明（重要）

本次 GSC 数据**不是**通过内置浏览器采集的 —— 内置浏览器跳 `accounts.google.com/signin/accountchooser`，
未登录且页面渲染为空。实际走的是 **opencli browser bridge**（`opencli browser <session> open <url>`），
它连的是本机真实 Chrome profile（`b5sqhznx`），已登录 `semonxue@gmail.com`。

```bash
opencli doctor                      # 确认 Extension: connected
opencli browser gsc open "https://search.google.com/search-console/index?resource_id=sc-domain%3Aawesomevideoprompts.com&pages=ALL_URLS&hl=en"
opencli browser gsc extract         # 抓报告正文
```

⚠️ 复测时用同一个 `gsc` session 名，不要新建，避免 profile 串味。

---

## 2. 核心指标（改动前的起点）

| 指标 | 数值 |
|---|---|
| **已收录（Indexed）** | **84** |
| **未收录（Not indexed）** | **37,374**（报告显示 37.4K） |
| 已知页面总数 | 37,458 |
| **收录率** | **0.224%** |
| Sitemap URL 总数 | 21,429 |
| Sitemap 最后更新 | 2026-10-04 |
| 已发布 prompt | 6,804 × 3 locale = 20,412 |

### 未收录分桶（GSC 原表，8 reasons）

| 原因 | Source | Pages | 占比 | 可否由站点修复 |
|---|---|---|---|---|
| Discovered - currently not indexed | Google systems | 19,530 | 52.2% | 间接（内链/价值） |
| Crawled - currently not indexed | Google systems | 13,053 | 34.9% | 间接（页面质量） |
| Not found (404) | **Website** | 4,265 | 11.4% | ✅ 可直接修 |
| Excluded by 'noindex' tag | **Website** | 220 | 0.6% | ✅ 可直接修 |
| Soft 404 | Website | 161 | 0.4% | ⚠️ 部分 |
| Page with redirect | Website | 135 | 0.4% | ✅ 可直接修 |
| Server error (5xx) | Website | 8 | 0.02% | ✅ 可直接修 |
| Blocked by robots.txt | Website | 2 | 0.01% | ✅ 可直接修 |
| **Duplicate, Google chose different canonical** | Google systems | **0** | — | — |

**关键读数：`Duplicate canonical = 0`。** hreflang 与 canonical 配置**没有问题**，
不要在这上面投入。（GSC 里 3 个 locale 的 `hreflang` + `x-default` 齐全、self-canonical 正确。）

---

## 3. 根因证据

### 根因 A：70% 的 prompt 没有任何入口链接

抓取全部 313 个 `/en/tags/*` 第 1 页做集合比对：

```
已发布 prompt（sitemap en）      6,804
从任意 tag 第 1 页可达            2,061   (30.3%)
**无任何入口链接                  4,743   (69.7%)**
```

三处叠加形成死结：

| # | 事实 | 证据位置 |
|---|---|---|
| A1 | tag 页只渲染 24 条 | `src/app/[locale]/tags/[tag]/page.tsx:24` `PAGE_SIZE = 24` |
| A2 | 页面**没有任何分页链接** | 全站 grep `href="...?page="` → 0 命中 |
| A3 | robots.txt 封锁 `?page=` | `src/app/robots.ts:39,43` |
| A4 | 分页页被标 `noindex` | `page.tsx:46,61` `isLowValue = page>1 → index:false` |

A4 是**决定性**的：即使解除 A3 的 robots 封锁，page 2+ 页面**依然不可能被收录**，
因为它们自己声明了 `noindex`。当前架构下 deep 页是**结构性死区**。

### 根因 B：tag 规模极度倾斜，24 条/页远不够

`/en/tags` 索引页权威数据（313 tags）：

```
min 1 | median 19 | p75 80 | p90 188 | max 4,511
top: cinematic 4511 | 360 3604 | action 2108 | realistic 1349 | fantasy 864
tag-prompt 关联总数 ≈ 109,596
```

`cinematic` 一个 tag 就有 4,511 条，按 24 条/页 = **188 页**，
而 page 2+ 既无链接、又被 robots 封、还自带 noindex —— 全部是死页。

### 根因 C：Hugo → Next 迁移的 URL 变体 + 双 locale 前缀 bug

GSC example URL 暴露同一 prompt 存在 3 个索引变体：

```
/ja/prompts/2026-04/2044858955059388814-dubai-timelapse-transformation   ← 旧站格式
/ja/prompts/2026-04/2044858955059388814-dubai-timelapse-transformation/  ← 旧站+尾斜杠
/ja/prompts/2044858955059388814-dubai-timelapse-transformation          ← 现格式
```

外加旧站产生的**双 locale 前缀**垃圾：`/ja/ja/prompts/...`、`/zh-cn/zh-cn/prompts/...`。

线上实测 `src/lib/legacy-url.ts` 覆盖率：

| 旧 URL | 跳数 | 最终 | 判定 |
|---|---|---|---|
| `/ja/prompts/2026-02/{slug}/` | 2 | 200 | ✅ |
| `/zh-cn/tags/group-scene/` | 2 | 200 | ✅ |
| `/prompts/2026-04/{slug}/`（内容已删） | 1 | **410** | ✅ 正确 |
| `/ja/ja/prompts/2026-02/{slug}/` | 1 | **404** | ❌ BUG |
| `/zh-cn/zh-cn/prompts/2026-02/{slug}/` | 2 | **404** | ❌ BUG |

Bug 根因 `src/lib/legacy-url.ts:46-51`：`for` 循环里 `break` 只执行一次，
`/zh-cn/zh-cn/...` → `/zh/zh-cn/...` 后不再折叠；`LEGACY_PROMPT_RE`（:31）要求
`/{locale}/prompts/` 紧邻，故 `/zh/zh-cn/prompts/`、`/ja/ja/prompts/` 均不匹配 → 落 step 6 → 404。

> 旁证：`src/lib/legacy-url.ts:8` 的注释已记录 2026-09-08 有 5,284 条同类 404，
> 现在降到 4,265 —— 说明当时修的是"目标不存在"那一半，**双前缀这一半没修**。

### 根因 D：软 404 / noindex 桶是同一批 legacy 变体

`Excluded by 'noindex'` 的 220 条 example **全部**是 legacy 形态
（`/zh-cn/tags/...`、`/{locale}/prompts/2026-MM/...`）。
因为 404 页自带 `<meta name="robots" content="noindex"/>`，
GSC 把这批归到 noindex 桶而非 404 桶 —— **同一问题被拆到两个桶计数**，易误判。

---

## 4. 性能基线

| 测量 | 数值 |
|---|---|
| `/en/prompts/{slug}` TTFB | 1.41s / 1.05s / 1.01s / 1.46s（4 次连续） |
| `/en/tags/cinematic` TTFB | 1.51s / 1.84s / 1.89s / 2.22s |
| `/en/tags/cinematic?page=2` TTFB | 1.45s / 1.60s / 1.93s / 1.31s |
| `/zh/prompts/{slug}`（首次） | 4.11s |
| `/ja/prompts/{slug}`（首次） | 3.14s |

**⚠️ 重要警告：这些数字不能用来判断边缘缓存是否生效。**
本次审计在 CN 侧经代理访问，cf-ray 落在 EWR（Easterwood, US）。
对照组测试：静态资源 `static.awesomevideoprompts.com` TTFB 同样是 1.0–2.0s
（已测，网络地板就是这个量级）。**TTFB ≈ 网络地板 = 无法区分缓存命中与否。**

响应头实测（存在，说明配置意图正确，但**无法从客户端侧确认命中率**）：

```
cloudflare-cdn-cache-control: public, max-age=28800, stale-while-revalidate=86400
cache-control: public, max-age=0, must-revalidate
vary: rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch
```

响应头中**没有** `cf-cache-status`，也**没有** `Age` ——  inconclusive，
不能据此断言"缓存没生效"，也不能断言"生效了"。

**结论：CDN 缓存命中率与 D1 用量在本次审计中均未能测得，见 §5.0 人工补测项。**

---

## 5. 复测流程（一周后照此执行）

### 5.0 【人工】先补测成本基线（本次缺失，必须补）

本次 `wrangler` OAuth 已过期，非交互 shell 拿不到 token；
CF Dashboard 的 Billable usage 面板在本网络下卡在 "Still loading…"。
**以下两步需在交互式终端 / 能正常加载 CF Dashboard 的网络下人工执行一次，
把结果填到本节，之后每次复测都对比它。**

```bash
# 1) 交互式终端里登录（一次性）
npx wrangler login

# 2) 取 D1 近 24h / 近 7d 查询与 rows read 基线
npx wrangler d1 insights awesomevideoprompts-db
```

需要记录的基线值：

| 项 | 本次值 | 复测值 |
|---|---|---|
| D1 `rowsRead` / 24h | ❌ 未取到 | |
| D1 查询次数 / 24h | ❌ 未取到 | |
| top 3 查询的 `numberOfTimesRun` | ❌ 未取到 | |
| Workers 请求数 / 24h | ❌ 未取到 | |
| CDN 缓存命中率 | ❌ 未取到 | |

> 另注：commit `43948b8 revert(cache): 暂时关闭 Workers Cache，先观察 24h 成本`
> 说明 Workers Cache(L2) 当前是**关闭**状态。复测时不要顺手把它打开，
> 否则变量太多，无法归因。

### 5.1 GSC 收录数（自动，可复现）

```bash
opencli browser gsc open "https://search.google.com/search-console/index?resource_id=sc-domain%3Aawesomevideoprompts.com&pages=ALL_URLS&hl=en"
sleep 6
opencli browser gsc extract
```

记录：**Indexed 总数**、**Not indexed 总数**、**8 个 reason 各自 Pages 数**。
（Indexed 变化有 3–7 天延迟，**看斜率不看单点**。）

### 5.2 孤儿 prompt 数（自动，可复现）

```bash
cd /tmp
curl -sS https://awesomevideoprompts.com/sitemap.xml -o avp-sitemap.xml
grep -o 'https://awesomevideoprompts.com/en/tags/[^<]*' avp-sitemap.xml | sort -u > tags_en.txt
cat tags_en.txt | xargs -P 12 -I{} sh -c 'curl -sS --max-time 30 "{}"' > tagpages.html
grep -o 'href="/en/prompts/[^"]*"' tagpages.html | sed 's|href="/en/prompts/||;s|"$||' | sort -u > reachable_en.txt
python3 -c "
import re
r=set(open('reachable_en.txt').read().split())
s={x.rsplit('/',1)[-1] for x in re.findall(r'https://awesomevideoprompts\.com/en/prompts/[^<\s]+', open('avp-sitemap.xml').read())}
print('sitemap en prompts:',len(s)); print('reachable:',len(r&s)); print('orphaned:',len(s-r))
"
```

基线值：`6804 / 2061 / 4743`

### 5.3 legacy URL 矩阵（自动，可复现）

```bash
for u in \
"https://awesomevideoprompts.com/ja/prompts/2026-02/2019515197501603840-sanity-soup-factory-interview/" \
"https://awesomevideoprompts.com/ja/ja/prompts/2026-02/2019515197501603840-sanity-soup-factory-interview/" \
"https://awesomevideoprompts.com/zh-cn/zh-cn/prompts/2026-02/2021909649314770944-hyperspeed-fpv-diving-collapsing-coastal-cliff/" \
"https://awesomevideoprompts.com/zh-cn/tags/group-scene/" ; do
  printf "%-4s " "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$u")"
  curl -sS -o /dev/null -L -w "hops=%{num_redirects} end=%{url_effective}\n" --max-time 25 "$u"
done
```

基线值：`200 / 404 / 404 / 200`
**目标值：`200 / 200 / 200 / 200`**

### 5.4 tag 规模分布（自动，可复现）

```bash
curl -sS --max-time 40 "https://awesomevideoprompts.com/en/tags" -o tagidx.html
```

记录 median / p75 / p90 / max，以及 `cinematic`、`360`、`action` 三个头部 tag 的数量。
基线：`median 19 | p75 80 | p90 188 | max 4511`

---

## 6. 复测记录（每次复测追加一行）

| 日期 | Indexed | Not indexed | 404 | noindex | Crawled-not-ind | Discovered-not-ind | 孤儿数 | D1 rowsRead/24h | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| 2026-10-08 | **84** | 37,374 | 4,265 | 220 | 13,053 | 19,530 | **4,743** | ❌ 未取到 | 基线，改动前 |
| 2026-10-11 | 84 | 37.4K | 4,265 | 220 | 13,053 | 19,530 | 未重测 | ❌ 未取到 | **索引类报告全部无变化**（报告数据日期早于改动） |
| 2026-10-15 | **21** | 37.8K | **3,822** | 202 | 13,046 | 20,421 | 未重测 | ❌ 未取到 | **Indexed -63，但 404 -443；见下方解读** |
| 2026-10-22 | **3** | 24.6K | **3,692** | 199 | 13,056 | **7,414** | 未重测 | ≈177M/天 | **en-only 收敛生效**：zh/ja 退出 Discovered 桶（−64%，reason 转 Passed）；Indexed 已是真实值 |
| 2026-12-16 | **1** | **13.3K** | **2,992** | 254 | **9,321** | **646** | 未重测 | 未取 | **已知 URL 腰斩（24.6K→13.3K）；Discovered 桶清完（−6,768）但 Indexed 仍 1** |

### 2026-10-15 复测（部署后第 7 天）

| 指标 | 10/08 基线 | 10/15 | Δ | 判断 |
|---|---|---|---|---|
| **Indexed** | **84** | **21** | **−63** | ⚠️ 见下方解读（修复生效导致） |
| Not indexed | 37,374 | 37,800 | +426 | — |
| **Not found (404)** | 4,265 | **3,822** | **−443** | ✅ **P0 修复在生效** |
| Excluded by noindex | 220 | 202 | −18 | ✅ |
| Page with redirect | 135 | 106 | −29 | ✅ |
| Soft 404 | 161 | 173 | +12 | ⚠️ 轻微上升，需观察 |
| Server error (5xx) | 8 | 8 | 0 | ✅ 无回归 |
| Blocked by robots.txt | 2 | 2 | 0 | ✅ |
| **Crawled - not indexed** | 13,053 | **13,046** | **−7** | ⚠️ **纹丝不动，核心问题未解** |
| **Discovered - not indexed** | 19,530 | **20,421** | **+891** | 预期内（新增可发现 URL） |
| Duplicate canonical | 0 | 0 | 0 | ✅ |

**Performance：** impressions 235 → 204（−13%）／clicks 4 → 6／CTR 1.7% → 2.9%／
position 6 → 6.6。有曝光的 query 仍是 2 个。

### 解读：Indexed 84 → 21 不是回归，是 P0 修复生效的**副作用**

拉了当前 21 个 indexed URL 清单，**19 个是旧站 Hugo 格式**：

    /prompts/2026-04/{slug}/              ← 旧日期目录格式
    /zh-cn/prompts/2026-05/{slug}/        ← 旧 locale + 日期目录
    /zh-cn/tags/room/  /tags/corridor/    ← 旧无 locale 前缀
    只有 /en 与 /ja 是当前格式

**机制**：P0 修好之前，`/zh-cn/zh-cn/…`、`/ja/ja/…` 这类是 404。
修好后它们正确地 301 到新 URL。**Google 会把永久重定向的源 URL 移出索引**
（301 的语义就是"这里不是正式地址，去那边"），所以老 URL 被逐个摘掉。

实测确认跳转链路正确（308 去尾斜杠 → 301 旧→新 → 200）：

    /zh-cn/tags/room/  →  308 → /zh-cn/tags/room → 301 → /zh/tags/room → 200
    /zh-cn/tags/room   →  301 → /zh/tags/room   → 200   （1 跳）

> 308 由 CF 边缘直接返回（不经过 Worker，无额外算力成本），因此 2 跳不等于 2 次 Worker 调用。

**这暴露了一个基线本身的误导性**：10/08 的 84 里绝大部分是旧站遗留 URL，
从来不是"你的页面"。**真实属于当前站点的 indexed 一直是个位数。**

**实际损失极小**：曝光 235 → 204，少掉的约 31 次曝光对应 63 个老 URL，
且点击反而 4 → 6。老 URL 本身日均曝光不足 1。

### 仍未解决的核心问题

**Crawled - currently not indexed 13,046，7 天内只动了 −7。**
这桶是 Google **爬过之后主动拒绝**的页面，与可发现性无关。
P0/P1/P2/P3 全部完成也不会让它明显下降 —— 唯一能撬动它的是外部权重与真实搜索需求，
不是代码。

### 2026-10-11 复测结论（部署 f8fcafe 后第 3 天）

**没有任何 GSC 索引指标变化 —— 但这不能说明改动无效，因为所有索引类报告的数据日期都早于改动。**

| GSC 报告 | 数据截止 | 是否反映 10/08 的改动 |
|---|---|---|
| Sitemaps | **Oct 9, 2026** | ✅ **已反映，见下** |
| Page Indexing | 10/04 | ❌ 早于改动 |
| Crawl stats | 10/06 | ❌ 早于改动 |
| Performance | 约 60 小时前 | ⚠️ 勉强 |

**唯一反映改动的是 Sitemaps 报告，而且结果是正面的：**

```
https://awesomevideoprompts.com/sitemap.xml
  Sitemap Type : Sitemap index     ← f8fcafe 的 urlset→sitemapindex 修复已生效
  Submitted    : Oct 9, 2026
  Last read    : Oct 9, 2026
  Status       : Success
  Discovered   : 8,019 pages
```

8,019 与本地 8,004 一致（差值来自期间新发布的 prompt）。
提交量 21,468 → 8,019（**-62.7%**）已在 Google 侧确认生效。

**Performance 报告（60 小时前）：**

| 指标 | 10/08 基线 | 10/11 | 判断 |
|---|---|---|---|
| Total impressions | 235 | 227 | 噪声，无变化 |
| Total clicks | 4 | 5 | 噪声 |
| Average CTR | 1.7% | 2.2% | 噪声 |
| Average position | 6 | 5.9 | 无变化 |
| 有曝光的 query 数 | 2 | 2 | **无变化** |

**线上性能复测（是否有 CPU / 响应回归）：**

| 路径 | TTFB | 体积 |
|---|---|---|
| `/en` | 2.30s | 386 KB |
| `/en/tags/room`（小 tag） | 1.41s | 34 KB |
| `/en/tags/cinematic`（大 tag） | 1.75s | 362 KB |
| `/en/tags/cinematic/p/2`（新增分页） | 1.15–1.89s | 384 KB |
| `/en/models/seedance25` | 1.63s | 367 KB |
| `/en/prompts/{slug}` | 1.01–1.94s | 109 KB |
| `/sitemap.xml` | 1 KB（index） | — |

网络地板对照（`/favicon.svg` 静态资源）：**1.62–1.93s**。
所有页面 TTFB 与地板同量级 → **未见 PAGE_SIZE 24→48 带来的响应回归**。
（单次 8.28s 的读数为抖动，复测 5 次均落在 1.0–1.9s。）

**Crawl stats 基线（10/06，改动前）：8.94K 请求 / 301 MB 下载 / 平均响应 332ms。**
待 10/13 之后数据刷新可做差值。

### 仍然取不到的数据

- **D1 rowsRead / Workers 请求数**：wrangler OAuth 已过期
  （"Your auth token has expired"，非交互 shell 无法刷新）；
  CF Dashboard 的数据面板在此网络下只加载侧边栏、内容区始终空白
  （Workers metrics 与 D1 两个页面均复现）→ 需在可正常访问的浏览器手动查看
- **CDN 缓存命中率**：客户端侧无法判定（TTFB 与网络地板同量级，响应头无 `cf-cache-status`/`Age`）

---

## 2026-10-15 Workers CPU 优化（commit df44318）

### 背景

Workers CPU 每日超预算。历史实测（`wrangler.toml` 2026-09-08 注释内）：
CPU 181M ms/月 vs 30M 免费额度 → 约 **$3/月超额**，是唯一瓶颈
（D1 rowsRead 1.03B/月 = 免费额度 4% → $0；请求 2.76M/月 = 10M 的 28% → $0）。

### 根因定位（实测）

抓 `/en/tags/cinematic` 的 RSC flight payload（`RSC: 1` header）实测：

| 指标 | 优化前 | 优化后 | 变化 |
|---|---|---|---|
| tag 页 HTML | 376,249 B | 222,890 B | **−41%** |
| RSC flight payload | 227,238 B | 79,032 B | **−65%** |
| 48 条 description 合计 | 188,871 B（中位 2,475，最大 17,846） | 每条 ≤ 201 字符 | — |

**根因**：`PromptCard` 是 `'use client'`，props 全量序列化进 RSC payload 再嵌进 HTML，
但 UI 只渲染 `truncate(description, 180)`。服务端下发完整正文，99% 是纯浪费的序列化 CPU。

### 三项改动

1. **`[cache] enabled = true`** — 官方规则：缓存命中时 Worker 完全不执行，**CPU 计费为零**。
   更正了一条已过时的顾虑：官方明确 "Requests to static assets are free and unlimited."，
   旧注释担心的"静态资源变计费"不成立。
2. **列表页只下发 180 字符摘要** — `hydratePrompts`/`listPrompts` 加 opt-in `descriptionLimit`
   （默认不截断）；新增 `GET /api/prompt/[slug]`（复用 per-slug 缓存）；
   `PromptCard` 点击复制时懒加载全文，失败降级为摘要。
3. **observability 降采样** — `head_sampling_rate` 1 → 0.05，`invocation_logs = false`，
   traces 关闭。**2026-12-01 起 Workers Logs 改为按 GB 计费**（$0.25/GB，
   CF 估算单条均 4.84KB），全量采样成本约翻倍。

### 线上验收（2026-10-15 14:3x）

- `cf-cache-status: HIT`，`age: 15` → **Workers Cache 已生效**
- 列表页 48/48 张卡片 description 均以 `…` 结尾（摘要），最大 201 字符
- 详情页 `/en/prompts/{slug}` 正文完整，含 3 个 JSON-LD block，description 未截断
- `GET /api/prompt/{slug}` 返回 1,630 字符完整正文

### 对 SEO 的影响（预期，待复测）

- **详情页零影响**：走 `getPromptBySlug`，不传 limit，正文与 JSON-LD 完整
- **列表页正文变短**：48 条从 188,871 B → 约 9,600 B。但列表页本来只渲染 180 字符，
  Google 抓到的可见文本**没有变化**，只是不再下发隐藏的全文
- 复制功能改为一次懒加载请求（用户点击才发生）

### 仍然取不到的数据（⚠️ 未实测）

- **真实 CPU 与 cache 命中率**：CF Dashboard 在此网络下内容区空白、wrangler OAuth 过期。
  上述 −41%/−65% 是**线上实测的体积**，但**节省多少 CPU 未实测**。
  需手动在 Dashboard 看：Workers → Observability → cache hit rate + CPU time。
- **12-01 后 Workers Logs 按 GB 计费的真实账单**：需等新计费周期。

### 待办

1. 24h 后查 CF Dashboard：cache hit rate、CPU ms 是否从 181M/月 降下来
2. 手动跑 `curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" \
   https://awesomevideoprompts.com/api/admin/rebuild-aggregates`
   让 related 6→12 生效（`.dev.vars` 的 secret 与线上不一致，未做）

---

## 2026-10-22 复测 + model/tag 页内容化

### 一、GSC 复测（域名属性 `sc-domain:awesomevideoprompts.com`）

> ⚠️ GSC URL 必须用 `resource_id=sc-domain%3Aawesomevideoprompts.com`（域名属性），
> 用 `site%3A` 一律 400/404。

| 指标 | 10/08 | 10/15 | 10/22 | Δ(10/15→10/22) | 判断 |
|---|---|---|---|---|---|
| **Indexed** | 84 | 21 | **3** | −18 | ⚠️ 继续下滑，但已是**真实值**（见 10-15 解读） |
| Not indexed 合计 | 37,374 | 37.8K | **24.6K** | −13.2K | ✅ zh/ja 退出 Discovered 桶 |
| **Crawled - not indexed** | 13,053 | 13,046 | **13,056** | +10 | ⚠️ **纹丝不动**（唯一撬得动的桶） |
| Not found (404) | 4,265 | 3,822 | **3,692** | −130 | ✅ |
| Soft 404 | 161 | 173 | **171** | −2 | ✅ |
| Excluded by noindex | 220 | 202 | **199** | −3 | ✅ |
| **Discovered - not indexed** | 19,530 | 20,421 | **7,414** | **−13,007（−64%）** | ✅ **reason 状态转 Passed** |
| Page with redirect | 135 | 106 | **87** | −19 | ✅ |
| Server error (5xx) | 8 | 8 | **8** | 0 | ✅ 无回归 |
| Blocked by robots.txt | 2 | 2 | **2** | 0 | ✅ |
| Duplicate canonical | 0 | 0 | **0** | 0 | ✅ |

**Performance（3 个月）**：178 曝光 / 6 点击 / CTR 3.4% / 平均位置 6.8。
有曝光的 query 仍然只有 **2 个**。

**Links**：
- 外链 **27 条**，来自 4 个站：x.com 23 / github.com 2 / jyang.top 1 / twstalker.com 1
  → **全部指向首页**，没有任何一条指向具体的 prompt / model / tag 页
- 内链 17 条 → **全部指向 `/en`**

**Sitemaps**：`sitemap.xml` Status=Success，Discovered pages **420**（10/15 是 1,083 → 10/08 是 21,429），
最后读取时间 Oct 20。

### 二、判断：en-only 收敛生效了，但那是「收敛」不是「增长」

`Discovered - not indexed` 从 20,421 掉到 7,414（**−64%**），且 GSC 把这个 reason 的状态
从「未处理」变成 **Passed** —— 这正是 `SEO_INDEXABLE_LOCALES = ['en']`（zh/ja 走 `noindex,follow`）
想要的效果：**站点不再以三种语言形态稀释自己的可发现性**。

但方向必须说清楚：

- Discovered 桶下降，是因为**URL 被移出了可发现集合**，不是因为它们被索引了。
- Indexed 3 这个数字 —— 10/08 的 84 里绝大部分是旧站 Hugo 遗留 URL，
  **真实属于当前站点的 indexed 一直是个位数**（10-15 那轮已实测确认）。
- **Crawled - not indexed 13,056，7 天只动了 +10。** 这个桶是 Google **爬过之后主动拒绝**的页面，
  与可发现性无关，与站点有没有内容也基本无关 —— 唯一能撬动它的是外部权重与真实搜索需求。

所以三条结论：

1. **可发现性收敛完成** ✅ —— 站点现在只以 `/en` 的形态面对 Google
2. **内容质量门槛仍未跨过** ⚠️ —— 内部优化（内链、分页、结构化数据）对这 13K 无效
3. **外链是唯一的杠杆** —— 27 条外链全指首页，没有一条指向具体内容页（人力活，见 §6.1）

### 三、本轮做了什么：model / tag 页内容化（commit 9ea5a8f）

把 model 页和 tag 页从「筛选列表」升级成「内容页」。业界调研见
`docs/research-model-tag-pages-as-content-pages.md`（实测了 OpenArt / Replicate / fal.ai /
HuggingFace / AIMLAPI / Google Veo 官方 guide / Sora guide / Kling 文档 等 10+ 站点）。

**四条设计铁律**（写在 `src/lib/content-pages.ts` 文件头）：

1. **零虚构**。调研建议的「参数规格表（时长/分辨率/参考输入数）」**故意没做** ——
   本站 `data/models.yaml` 只有 `name` 字段，**没有任何规格数据源**，
   写出来就是编造，直接踩 Google `scaled content abuse` 红线。
   只写能从 D1 实际数据算出来的事实。
2. **零新增 D1 查询**。所有输入都来自调用方已加载的数据（本页 items / counts 聚合 / tags 聚合），
   新增查询 = 新增 rows read，而 D1 是本站唯一在花钱项的关联成本。
3. **每页内容必须不同**。内容由该页自己的数据（数量、占比、分布、排名）决定，
   两个不同的 tag 页不会有相同的导语与 FAQ。
   **绝不使用「固定模板句 + 变量填充」** —— 那是 scaled content 的典型形态。
4. **纯函数、可单测**。`src/lib/content-pages.ts`（24 项测试），不需要 D1 binding。

**接入点**：

| 页面 | 导语 | FAQ | 结构化数据 |
|---|---|---|---|
| tag 页 `/en/tags/{tag}` | ✅ 规模占比 + 标题词频 + model 分布 | ✅ 4 条 | ✅ CollectionPage/ItemList + FAQPage |
| model 页 `/en/models/{model}` | ✅ 规模占比 + tag 分布 + 相关 model | ✅ 4 条 | ✅ CollectionPage/ItemList + FAQPage |

**门控（防 doorway / scaled content abuse）**：

- tag 页**只在第 1 页**输出内容与结构化数据 —— 分页页 `/p/2` 与第 1 页内容重叠，
  输出会造成实质重复（Google `doorway abuse`：
  "substantially similar pages that are closer to search results than a clearly defined hierarchy"）
- model 页**只在主变体 + 第 1 页**输出 —— 带 `?tag=` 筛选的变体页与主页面高度重叠，同样不输出
- tag 页导语**排除本页自己的主题词**（`extractWordStats` 的 `excludeWords`）——
  tag 页叫 `cinematic` 时写「最常见的是 cinematic」是废话

**文案准确性自查**（零虚构铁律的落地）：初稿里写了「including the negative prompt and the
generation settings」「so what you paste is always the full version」——
核实代码后发现**站内没有 `negative_prompt` 字段**（`grep -rn "negative" src/db/ data/` 无命中），
且 `/api/prompt/[slug]` 网络失败时会降级成摘要。已全部改写成可验证的表述。

### 四、踩坑：Next.js 15 支持窗口 10-21 到期，pipeline 连续失败两次

10-22 推了 2 个 commit，**pipeline 全部 failure**（`2e340c6` 与 `9ea5a8f`），
线上跑的还是 10-18 那次部署（`39126538420`）。

失败原因与本次改动**完全无关**：

```
ERROR Next.js version 15.5.19 is not supported by the Next.js team.
Major versions are supported for 2 years from their release date.
If you want to proceed anyway, use the --dangerouslyUseUnsupportedNextVersion flag.
```

Next.js 官方支持窗口 = **major 首次发布起 2 年**：Next 15 首发 2024-10-21 → **到期 2026-10-21**。
今天是 10-22，**刚好过线一天**。10-18 的部署还能过，10-22 就过不去了 —— 这是时间炸弹，不是回归。

**关键细节**：OpenNext 的判定只看 **major 的首次发布日期**，不看 patch 版本
（源码 `@opennextjs/aws/dist/build/helper.js` 的 `NEXT_RELEASE_DATES`），
所以**换任何一个 15.x patch 都救不了**。只有两个选项：

| 方案 | 说明 | 状态 |
|---|---|---|
| ① `build:cf` 加 `--dangerouslyUseUnsupportedNextVersion` | 继续用 Next 15，构建时打印 warning 但不 exit | ✅ **本次采用**（commit `a8dabf1`） |
| ② 升级 Next 16 | Next 16 首发 2025-10-21，支持到 2027-10-21 | ⏳ 独立大工程，需单独立项 |

已本地验证：`npm run build:cf` 成功产出 `.open-next/worker.js`。

> ⚠️ 选 ① 的代价要记清楚：**Next 15 从 2026-10-21 起不再有官方安全补丁**。
> 本项目部署在 Cloudflare Workers 上，攻击面主要在 Next 的请求解析/路由层，
> 但这是**已知且被接受的风险**，升级 Next 16 应该进 backlog。

### 五、10-22 当天的返工：数字口径修正（commit 1d36789）

内容页化（9ea5a8f）上线后当天做线上验收，发现**正文里的数字是错的**：

    tag 页 /en/tags/cinematic 渲染成
    "seedance25 is the most used model for this category,
     covering 41 of the 5,018 cinematic prompts (1%)"

41 是**当前页 48 条**里的计数，5,018 是 tag 总数，两个口径混在一起。
而且**排名也错了** —— D1 实测该 tag 的真值分布是：

| model | 真值 count | 旧页面写的 |
|---|---|---|
| seedance2 | **2,854**（57%） | 没出现 |
| seedance25 | 1,074 | "41"（本页计数）+ 排在第 1 ❌ |
| kling3 | 326 | — |
| grok | 187 | — |
| minimaxh3 | 161 | — |

同样的口径错误在**共现 tag**、**标题词频**、以及 model 页的 relatedModels 上都存在。
注意这不是新引入的 bug —— tag 页的 "Most used models" 区块**改之前**就在显示本页计数。

**修法**：把三个维度做成发布时预计算的 R2 聚合（运行时零 D1）：

| 聚合 | 文件 | 大小 |
|---|---|---|
| tag → model 分布 / 共现 tag / 标题词频 | `_cache/tag-stats/{slug}.json`（**每 tag 一个文件**） | ~2.2KB |
| model → 共现 model | `_cache/model-comodels.json` | ~1KB |

- 生成时机：`rebuildAllAggregateCaches()`（publish/unpublish/delete 都会调）→ 自动保持新鲜
- 重建时 +3 次全表聚合查询（一次性）；运行时只读 R2 → **运行时 D1 查询数不增加**
- 拆成每 tag 一个文件而不是一个总文件：376 tag × (16+24+8) ≈ 700KB，
  单文件每次缓存失效都要 parse 700KB；拆开后读端几乎零成本
- 兜底：文件缺失时 `listTagStats` 退化为「只算当前 tag」的实时查询（仍是真值），
  算完写回 R2 → **逐 tag 自愈，不需要人工触发**（已实测：cinematic / portrait 都是首次访问自动生成）

**线上验收（2026-10-22 23:4x，commit 1d36789，pipeline 12/12 绿）**：

| 检查项 | 结果 |
|---|---|
| tag 页数字 | ✅ "2,854 of these prompts (57%)"、"action alone shares a prompt with 1,610" —— 与 D1 实跑值逐一吻合 |
| 交叉验证 | ✅ model→tag 聚合与 tag→model 聚合**两个独立方向**都给出 cinematic×seedance2 = 2,854 |
| model 页 | ✅ "4,198 prompts / 56.7%"、"1st of the 25 models we track"（全站排名，真值） |
| 结构化数据 | ✅ 3 个 ld+json：BreadcrumbList + CollectionPage/ItemList(48) + FAQPage(4 问) |
| 分页门控 | ✅ `/en/tags/cinematic/p/2` → content-page-body 0 处、CollectionPage 0 处 |
| 变体门控 | ✅ `/en/models/seedance2?tag=cinematic` → 同样 0 处 |
| 边缘缓存 | ✅ 全部 `cf-cache-status: HIT` |
| 体积 | tag p1 248,402 B（其中 ItemList JSON-LD 9,012 B + FAQ 1,270 B + 可见导语 2,421 B，净增 ~12.7KB） |
| 稳态 D1 | ✅ 聚合文件生成后第二次渲染纯读 R2，无 D1 |

**遗留**：`_cache/model-comodels.json` 要等下次 publish/unpublish/delete 才会生成
（实测全站只有 1 条 prompt 挂了两个 model，所以 model 页实际走的是「全站第 N 名」分支，
那条分支的数据来自早就存在的 `_cache/counts.json`，一直是真值）。

### 六、本轮尚未做 / 下一步

1. **外链 outreach** —— 10-18 文档 §6.1 判定为「唯一可能让 Indexed 离开个位数」的动作。
   当前 27 条外链**全指首页**，需要的是指向具体 prompt / model / tag 页的外链。纯人力，未启动。
2. **RSC BYPASS 修复** —— 已搁置（用户判断"会不会太复杂"）。方案 A/B/C 在
   `docs/CPU-DIAGNOSIS-2026-10-22.md` §4。它是 CPU 优化，与收录量无直接关系。
3. **`related` 6→12** —— 仍需用户手动跑（第 6 次提醒）：
   ```bash
   curl -X POST -H "Authorization: Bearer $ADMIN_SECRET" \
     https://awesomevideoprompts.com/api/admin/rebuild-aggregates
   ```
   （`.dev.vars` 的 `NEW_SITE_ADMIN_SECRET` 与线上 CF secret 不一致）
4. **Next 16 升级** —— 见上文方案 ②。

---

## 2026-12-16 复测（距上次 8 周）

### 一、GSC 全量数据

| 指标 | 10-08 | 10-15 | 10-22 | **12-16** | Δ(10-22→12-16) |
|---|---|---|---|---|---|
| **Indexed** | 84 | 21 | 3 | **1** | −2 |
| Not indexed 合计 | 37,374 | 37.8K | 24.6K | **13,314** | **−11.3K** |
| Crawled - not indexed | 13,053 | 13,046 | 13,056 | **9,321** | −3,735 |
| Not found (404) | 4,265 | 3,822 | 3,692 | **2,992** | −700 |
| Excluded by noindex | 220 | 202 | 199 | **254** | +55 |
| Soft 404 | 161 | 173 | 171 | **81** | −90 |
| Page with redirect | 135 | 106 | 87 | **8** | −79 |
| Server error (5xx) | 8 | 8 | 8 | **8** | 0 |
| Blocked by robots.txt | 2 | 2 | 2 | **2** | 0 |
| Alternate page w/ canonical | 0 | 0 | 0 | **2** | +2 |
| **Discovered - not indexed** | 19,530 | 20,421 | 7,414 | **646** | **−6,768（−91%）** |

**Sitemap**：680 条（prompts-en 300 + tags 350 + models 28 + static 4），last read **12/13**，Success。
GSC 记的 Discovered pages 也是 680。

**Performance（3 个月 9/15–12/14）**：22 clicks / 120 impressions / CTR 18.3% / position 2.6
（10-22 时 6 clicks / 178 impr / 3.4% / 6.8，窗口不同，但点击涨了）。
Top queries 仍只有 2 个：`site:awesomevideoprompts.com`(1 click/28 impr)、「视频提示词网站」(0/1)。

**Links**：**20 条外链**（10-22 是 27），4 个站：x.com 16 / github.com 2 / algorithmy.net 1 / jyang.top 1。
**全部仍指向首页 `/en`**。Internal links 2。

**Crawl stats（90 天，更新 12/14）**：
- 总抓取 **3.18K 次**（≈35 次/天）、53.9MB、平均响应 253ms
- host：apex 2,294 · static. 819 · **www 67**
- 响应：**200 75% · 301 17%** · 304 3% · **DNS error 2%** · 302 2% · 404 2%
- 目的：Refresh 80% · Discovery 20%
- 类型：HTML 26% · JS 23% · Image 23% · Other 21% · CSS 2%
- bot：Smartphone 38% · Image 27% · Page resource load 26% · Desktop 9%

**Manual actions**：none。**Core Web Vitals**：No data。**Videos**：0 indexed。

### 二、10-22 之后的站点变化

- 11-21（`71081a4`）：5 个热门模型页深度内容化（seedance25 / seedance2 / pixverse /
  minimaxh3 / kling4flash）+ 精选 300 条详情页 sitemap + sitemap 假 lastmod 修复 +
  404 页 + README 改 awesome-list
- 新增 4 个模型（Seedance 2.6 / Kling 4.5 / HappyWan / MAGI-2）→ 36 个
- published prompts：7,408 → **9,055**（+1,647）

### 三、解读

1. **Google 的「已知 URL」腰斩（24.6K → 13.3K）**：主要是 Discovered 桶清完（−6,768）
   + redirect/404 桶收缩。这是 10-15 关掉全量 sitemap 之后 Google 逐步「忘掉」那些 URL 的结果。
   方向是对的（降噪），但 **Indexed 也降到 1**。
2. **抓取极其稀疏**：90 天 3.18K 次 ≈ 35 次/天，80% 是 Refresh，只有 20%（≈7 次/天）是 Discovery。
   新提交的 300 条精选被爬到需要很久。
3. **17% 的抓取花在 301 上** + **2% DNS error**（`www.awesomevideoprompts.com` 无 DNS 记录，
   Google 90 天内仍尝试 67 次）。
4. **外链仍在退（27→20）**，且 100% 指向首页 —— §6.1 的外链 outreach 一直没启动。
5. 11-21 精选 300 的观察窗（2–4 周）已到：**没有看到收录变化**。
   且精选口径是 `orderBy(promptDate) limit 300` —— 12 月 16 天就有 295 条新 prompt，
   等于集合每两周整套轮换，是滚动窗口而不是固定集合。

### 四、12-16 执行：索引面收敛 + 精选集合稳定化（commit `34bc795`）

**判断**：GSC 12-16 的数据说得很清楚 —— Googlebot 90 天只抓了 3.18K 次请求，
其中 HTML 约 830 次（≈9 页/天），却要摊在 ~9,700 个可索引 URL 上（9,055 详情页 +
350 tag + 28 model + 分页页）。**每个 URL 几年轮不到一次重爬**，`Indexed 1` /
`Crawled - not indexed 9,321` 就是这么来的。与其继续往被拒的 9 千条详情页上追内容，
不如把可索引面收敛到质量最高的一小批页面，让抓取集中。

**改了什么**（新增 `src/lib/curated.ts` 作「索引资格唯一真源」）：

| 项 | 改前 | 改后 |
|---|---|---|
| 精选详情页闸门 | `description ≥ 600` 且按 `prompt_date DESC LIMIT 300`（**每两周整套换一茬**：12 月 16 天新增 295 条） | `LENGTH(description) ≥ 7578` 且有 tag，按长度 DESC + slug ASC 排序（今天恰好 **300 条**，集合稳定） |
| 非精选详情页 | 全部可索引（9,055 条） | **`noindex, follow`**（只剩精选 300 条可索引） |
| tag sitemap | 350 个（含 91 个 <5 条、59 个 <3 条的薄 tag） | **259 个**（`count ≥ 5`）；薄 tag 页 `noindex, follow` |
| 大小写重复 tag | POV(1)/pov(281)、VFX(2)/vfx(256) 都在 sitemap | 自动被 `<5` 闸门清出并 noindex |
| sitemap 总条数 | 680 | **591**（300 精选 + 259 tag + 28 model + 4 静态） |
| 可索引面 | ~9,700 页 | **~600 页** |

**闸门取值的来历**（D1 实测 2026-12-16）：全站最长 300 条的正文长度下限 = 7,578
（`≥7578` 且带 tag 恰好 300 条；`≥7580` 是 299 条）。`CURATED_PROMPT_LIMIT = 500`
只是容量上限。**称「稳定」是因为新 prompt 只有正文本身够长才进得来，不会因日期新就轮进来。**

**回滚方式**：精选开关 `SUBMIT_CURATED_PROMPT_PAGES` 改 false 即退出 sitemap；
详情页 noindex 由 `isCuratedPrompt` 控制（改 `curated.ts` 判据即刻恢复）。

**12-16 同步查到的两个「没做」项（不在本次代码范围内）**：

- **www 无 DNS 记录**（apex 正常；Crawl stats 90 天 67 次尝试 → DNS error 2%）。
  Cloudflare API token 没有 DNS 权限（list 返回 Authentication error），需在 Dashboard 手动加
  `www` CNAME → `awesomevideoprompts.com`（proxied）并 301 到 apex。
- **301 占 Googlebot 抓取 17%**：CF analytics 实测 301 路径全是老 URL 形态
  （`/zh-cn`、`/zh-cn/models/*`、`/prompts/2026-03/*` 等等，另外还有大量扫描器打 `/wp-login.php`）。
  这些是 Hugo 时代遗留的 URL 收敛路径，会随 Google 忘掉旧 URL 自然衰减（redirect 桶 135 → 8）。

