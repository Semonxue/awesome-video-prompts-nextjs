/**
 * 轻量查询：仅取 slug + updatedAt（sitemap 等场景用，不 hydrate tags/models）
 */
export async function listAllSlugsForSitemap(): Promise<Array<{ slug: string; updatedAt: string }>> {
  const d1 = await getD1();
  const db = getDb(d1);
  const rows = await db
    .select({ slug: prompts.slug, updatedAt: prompts.updatedAt })
    .from(prompts)
    .where(eq(prompts.isDraft, 0))
    .orderBy(desc(prompts.promptDate));
  return rows;
}

/**
 * 精选详情页 sitemap（2026-11-21 新增；2026-12-16 改为稳定阈值闸门）
 *
 * 闸门：LENGTH(description) >= minDescLength 且至少 1 个 tag ——
 * 阈值与依据见 src/lib/curated.ts（索引资格的唯一真源，详情页 noindex 也读它）。
 *
 * ⚠️ 排序：正文长度 DESC、slug ASC（确定性）—— **不再按 prompt_date DESC**。
 *   11-21 ~ 12-16 是按日期取最新 300 条，而 12 月 16 天就新增 295 条 prompt →
 *   精选集合每两周整套换一茬，Google 每次读 sitemap 都是另一批 URL，
 *   "站点最好的 300 条"根本不固定。改成长度排序后：
 *     - 今天的精选 = 全站正文最长的 300 条（长度下限 7,578 字，D1 实测）
 *     - 新 prompt 只有正文本身够长才进入，不会因"日期新"就轮进来
 *     - slug 作 tie-break → 同一批数据每次结果完全一致
 *
 * 与 listAllSlugsForSitemap 的区别：质量闸门在 SQL 里完成，单条查询，
 * 只在构建 prompts sitemap 时调用（结果走 getCachedData + 8h 边缘缓存），
 * 运行时页面路径不经过这里 → 不增加日常 D1 成本。
 */
export async function listCuratedPromptsForSitemap(
  limit: number,
  minDescLength: number,
): Promise<Array<{ slug: string; updatedAt: string }>> {
  const d1 = await getD1();
  const db = getDb(d1);
  const rows = await db
    .select({ slug: prompts.slug, updatedAt: prompts.updatedAt })
    .from(prompts)
    .where(
      and(
        eq(prompts.isDraft, 0),
        sql`LENGTH(${prompts.description}) >= ${minDescLength}`,
        sql`EXISTS (SELECT 1 FROM prompt_tags pt WHERE pt.prompt_id = ${prompts.id})`,
      ),
    )
    .orderBy(desc(sql`LENGTH(${prompts.description})`), asc(prompts.slug))
    .limit(limit);
  return rows;
}

/**
 * 数据查询层（Page → DB 边界）
 *
 * 实现：在 Cloudflare Workers 运行时通过 getCloudflareContext() 拿 D1 binding
 *   - Drizzle queries via getDb(d1).select()...leftJoin()...
 *   - 两步法：先查主表（分页），再按 promptIds 批量查 tags/models 拼成 PromptCardData
 *   - ISR 1h 缓存已覆盖性能
 *
 * 内容不分 locale：UI 多语言由 next-intl 处理，prompt 内容是全局一份
 * 调用方：首页 (page.tsx) / 详情页 ([slug]/page.tsx) / 标签页 / 模型页
 * 部署目标：Cloudflare Workers via OpenNext
 */

import { eq, and, inArray, like, or, sql, desc, asc, ne, lt, gt } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import type { PromptCardData, ModelRef, TagRef } from '@/components/types';
import { getDb } from './index';
import { prompts, tags, models, promptTags, promptModels } from './schema';
import { getCachedData, CACHE_KEYS, getNamespacedCachedData } from './cache';
import {
  AGG_CACHE_KEYS,
  readAggregateCache,
  readAggregateCacheRaw,
  writeAggregateCache,
  invalidateAggregateCache,
  type CountsCache,
  type AdjacentMapCache,
  type AdjacentEntry,
  type RelatedMapCache,
  type TagStatsCache,
  type TagStatsEntry,
  type ModelCoModelsCache,
  tagStatsKey,
} from './aggregate-cache';
import { MODELS_DICT, TAGS_DICT } from '@/lib/dict-yaml';
import { clampDescription } from '@/lib/description';
import { PAGE_SIZE } from '@/lib/pagination';
import { extractWordStats } from '@/lib/content-pages';

/** 拿 D1 binding（OpenNext 注入 env.DB） */
async function getD1(): Promise<D1Database> {
  const ctx = await getCloudflareContext({ async: true });
  const db = ctx.env.DB;
  if (!db) throw new Error('D1 binding (env.DB) not found in Cloudflare context');
  return db;
}

/**
 * 查单个 model 的显示名（model 详情页用）。
 *
 * D1 models.name = 渲染真源（dict-sync 跟 yaml 100% 对齐）。
 * fallback 链：D1 → yaml MODELS_DICT → slug。绝不用 formatModelName 杜撰逻辑。
 * 不走 INNER JOIN（listAllModels/queryAllModels 限制只返回有 prompt 关联的 model，
 * 全新 model 还没 prompt 时也必须能拿到 name）。
 */
export async function getModelName(slug: string): Promise<string> {
  const d1 = await getD1();
  const row = await d1
    .prepare('SELECT name FROM models WHERE slug = ?')
    .bind(slug)
    .first<{ name: string }>();
  return row?.name || MODELS_DICT[slug]?.name || slug;
}

/**
 * 列表查询参数（首页/标签页/模型页共用）
 * 内容不分 locale；locale 仅用于 UI（next-intl）
 */
export interface ListPromptsArgs {
  /** 标签筛选（slug，可选） */
  tag?: string;
  /** 模型筛选（slug，可选） */
  model?: string;
  /** 关键词搜索（LIKE 兜底） */
  q?: string;
  /** 分页 */
  limit?: number;
  offset?: number;
  /**
   * description 截断长度（字符）。
   * 列表页传 LIST_DESCRIPTION_LIMIT 只下发摘要（省 RSC payload 序列化 CPU）；
   * 不传 = 全文。详情页不经过 listPrompts，无影响。
   */
  descriptionLimit?: number;
}

export interface ListPromptsResult {
  items: PromptCardData[];
  total: number;
  hasMore: boolean;
}

/**
 * 内部：从 DB 行组装成 PromptCardData（批量预查 tags/models 后拼装）
 *
 * 实现：D1 单 query 的 SQL variables 上限实测 ~461（不是 SQL 默认的 999）
 *       详情页 listPrompts({ limit: 200 }) + Drizzle inArray 会展开成 ~461 个变量 → 500
 * 修法：对 ids 分批 chunk，每批独立 query 后合并
 *       - chunk = 100：实测安全（< 200 变量 + 关联列引用 < 461 阈值）
 *       - round-trip 数 = ceil(N / 100)；100 条 prompt = 1 次；200 条 = 2 次
 *       - 4479 条 tag/model 关联进单 prompt 的 hydrate 不触发（单条走单 query）
 */
export async function hydratePrompts(
  rows: Array<typeof prompts.$inferSelect>,
  options?: { descriptionLimit?: number },
): Promise<PromptCardData[]> {
  if (rows.length === 0) return [];

  const descriptionLimit = options?.descriptionLimit;

  const d1 = await getD1();
  const db = getDb(d1);
  const ids = rows.map((r) => r.id);

  const CHUNK = 100;
  const tagRows: Array<{ promptId: number; slug: string }> = [];
  const modelRows: Array<{ promptId: number; slug: string; name: string }> = [];

  for (let i = 0; i < ids.length; i += CHUNK) {
    const idChunk = ids.slice(i, i + CHUNK);

    const tagChunk = await db
      .select({
        promptId: promptTags.promptId,
        slug: tags.name,
      })
      .from(promptTags)
      .innerJoin(tags, eq(promptTags.tagId, tags.id))
      .where(inArray(promptTags.promptId, idChunk));
    tagRows.push(...tagChunk);

    const modelChunk = await db
      .select({
        promptId: promptModels.promptId,
        slug: models.slug,
        name: models.name,
      })
      .from(promptModels)
      .innerJoin(models, eq(promptModels.modelId, models.id))
      .where(inArray(promptModels.promptId, idChunk));
    modelRows.push(...modelChunk);
  }

  // 按 promptId 索引
  // name 直接用 D1 models.name（渲染真源）。D1 跟 yaml 100% 对齐由 dict-sync 保证
  // （publish route + deploy.sh 双保险）。早期 import 残条（无 yaml slug）兜底到 yaml，
  // 仍找不到才回退 slug —— 绝不再走 formatModelName 这种杜撰逻辑。
  const tagsByPromptId = new Map<number, TagRef[]>();
  for (const t of tagRows) {
    const arr = tagsByPromptId.get(t.promptId) ?? [];
    arr.push({ slug: t.slug, name: TAGS_DICT[t.slug]?.en ?? t.slug });
    tagsByPromptId.set(t.promptId, arr);
  }
  const modelsByPromptId = new Map<number, ModelRef[]>();
  for (const m of modelRows) {
    const arr = modelsByPromptId.get(m.promptId) ?? [];
    arr.push({ slug: m.slug, name: m.name || MODELS_DICT[m.slug]?.name || m.slug });
    modelsByPromptId.set(m.promptId, arr);
  }

  return rows.map((r) => ({
    slug: r.slug,
    title: r.title,
    // descriptionLimit 只由列表页传入（见 ListPromptsArgs）；详情页不传 → 全文。
    // 截断在 JS 层做而非 SQL substr()：D1 仍返回完整列（rows read 口径不变，
    // 不会影响 AGENTS.md 里 D1 cost 的既有结论），省下的是序列化 + 下发的 CPU/带宽。
    description: descriptionLimit
      ? clampDescription(r.description, descriptionLimit)
      : r.description,
    coverUrl: r.coverUrl,
    videoUrl: r.videoUrl,
    sourceUrl: r.sourceUrl,
    author: r.author,
    promptDate: r.promptDate,
    // 详情页 JSON-LD 的 dateModified / uploadDate 兜底需要这两个字段。
    // R2 payload 代价：每条 +~60 字节，列表页 24 条 ≈ +1.4KB（占首页 HTML 0.5%），
    // 换来的是不用为详情页单独加一次 D1 round-trip。
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    models: modelsByPromptId.get(r.id) ?? [],
    tags: tagsByPromptId.get(r.id) ?? [],
  }));
}

/** 实时 count（R2 counts 缓存 miss 或带关键词搜索时兜底） */
async function countPrompts(whereClause: ReturnType<typeof and> | undefined): Promise<number> {
  const d1 = await getD1();
  const db = getDb(d1);
  const totalRows = await db
    .select({ c: sql<number>`count(*)` })
    .from(prompts)
    .where(whereClause);
  return Number(totalRows[0]?.c ?? 0);
}

/**
 * 列表查询 — 首页 / 标签 / 模型 页面入口
 */
export async function listPrompts(args: ListPromptsArgs): Promise<ListPromptsResult> {
  // 2026-10-18：默认 limit 原为硬编码 24，与 PAGE_SIZE(48) 不一致。
  // 调用点目前都显式传 PAGE_SIZE，所以线上没暴露；但任何漏传的调用会静默
  // 只拿 24 条，且与分页 offset 错位。改为单一真源。
  const { tag, model, q, limit = PAGE_SIZE, offset = 0, descriptionLimit } = args;

  const d1 = await getD1();
  const db = getDb(d1);

  // WHERE 基础条件（is_draft=0 必加；q 关键词搜索走 LIKE；tag/model 改 INNER JOIN 见下）
  const conditions = [eq(prompts.isDraft, 0)];

  if (q && q.trim()) {
    const kw = `%${q.trim().toLowerCase()}%`;
    conditions.push(
      or(
        like(sql`lower(${prompts.title})`, kw),
        like(sql`lower(${prompts.description})`, kw),
        like(prompts.slug, kw),
        like(sql`lower(${prompts.author})`, kw),
      )!,
    );
  }

  const whereClause = and(...conditions);

  // 1) 总数 — 同原实现：R2 counts 缓存优先，miss 时回退 countPrompts（带 q 时强制走 D1）
  let total: number;
  if (!q || !q.trim()) {
    const counts = await readAggregateCache<CountsCache>(AGG_CACHE_KEYS.counts);
    if (counts) {
      if (tag) total = counts.tags[tag] ?? 0;
      else if (model) total = counts.models[model] ?? 0;
      else total = counts.total;
    } else {
      total = await countPrompts(whereClause);
    }
  } else {
    total = await countPrompts(whereClause);
  }

  // 2) 主表分页 — 4 条路径
  //    改写背景（D1 12h dashboard 观测 2026-08-20）：
  //      原 IN 子查询版本：Q6 (tag) 3.89M rows / 991 calls = 3,925 rows/call
  //                        Q7 (model) 3.01M rows / 541 calls = 5,563 rows/call
  //      根因：IN (SELECT prompt_id FROM prompt_tags WHERE tag_id=?) 让 SQLite 展开
  //            ~3,900+ 个 id 进 IN list；外层即便走 idx_prompts_draft_date 也得每行
  //            hash probe 3,900 次，结果相当于扫了全表（5k prompts × 0.78 hit rate）。
  //      改 INNER JOIN 后：tags(name=?) → prompt_tags(tag_id, prompt_id) → prompts.id PK
  //            走 nested loop join，扫 3,900 行 prompt_tags + 24 PK lookup = ~3,924 行
  //            看似差不多，但 SQLite 实际能 push WHERE 进 join 内层（semi-join 优化），
  //            配合 idx_prompts_draft_date 做 hash probe on id 只取 top 24。
  //      selectDistinct 是必需的：一个 prompt 在 prompt_tags 里有 N 条 tag 匹配 → JOIN
  //            会展开成 N 行，必须去重避免 hydrate 拿到重复。
  //    - 无 tag/model:    原 SELECT from prompts（idx_prompts_draft_date 覆盖 WHERE+ORDER）
  //    - 仅 tag:          INNER JOIN prompt_tags + tags, selectDistinct
  //    - 仅 model:        INNER JOIN prompt_models + models, selectDistinct
  //    - tag + model:     INNER JOIN 四张表, selectDistinct（model 页 sp.tag 共存场景）
  //    注：count 子查询也用 IN (SELECT ...)，但实际生产靠 R2 counts 缓存命中，
  //        D1 兜底罕见（仅 R2 miss 时跑一次），暂不优化。
  const PROMPT_COLS = {
    id: prompts.id,
    slug: prompts.slug,
    title: prompts.title,
    description: prompts.description,
    videoUrl: prompts.videoUrl,
    coverUrl: prompts.coverUrl,
    sourceUrl: prompts.sourceUrl,
    author: prompts.author,
    promptDate: prompts.promptDate,
    isDraft: prompts.isDraft,
    createdAt: prompts.createdAt,
    updatedAt: prompts.updatedAt,
  } as const;

  let rows: Array<typeof prompts.$inferSelect>;
  if (tag && model) {
    rows = (await db
      .selectDistinct(PROMPT_COLS)
      .from(prompts)
      .innerJoin(promptTags, eq(promptTags.promptId, prompts.id))
      .innerJoin(tags, eq(promptTags.tagId, tags.id))
      .innerJoin(promptModels, eq(promptModels.promptId, prompts.id))
      .innerJoin(models, eq(promptModels.modelId, models.id))
      .where(and(...conditions, eq(tags.name, tag), eq(models.slug, model)))
      .orderBy(desc(prompts.promptDate), desc(prompts.id))
      .limit(limit)
      .offset(offset)) as Array<typeof prompts.$inferSelect>;
  } else if (tag) {
    rows = (await db
      .selectDistinct(PROMPT_COLS)
      .from(prompts)
      .innerJoin(promptTags, eq(promptTags.promptId, prompts.id))
      .innerJoin(tags, eq(promptTags.tagId, tags.id))
      .where(and(...conditions, eq(tags.name, tag)))
      .orderBy(desc(prompts.promptDate), desc(prompts.id))
      .limit(limit)
      .offset(offset)) as Array<typeof prompts.$inferSelect>;
  } else if (model) {
    rows = (await db
      .selectDistinct(PROMPT_COLS)
      .from(prompts)
      .innerJoin(promptModels, eq(promptModels.promptId, prompts.id))
      .innerJoin(models, eq(promptModels.modelId, models.id))
      .where(and(...conditions, eq(models.slug, model)))
      .orderBy(desc(prompts.promptDate), desc(prompts.id))
      .limit(limit)
      .offset(offset)) as Array<typeof prompts.$inferSelect>;
  } else {
    rows = await db
      .select()
      .from(prompts)
      .where(whereClause)
      .orderBy(desc(prompts.promptDate), desc(prompts.id))
      .limit(limit)
      .offset(offset);
  }

  // 3) hydrate（批量查 tags/models）
  const items = await hydratePrompts(rows, { descriptionLimit });

  return { items, total, hasMore: offset + rows.length < total };
}

/**
 * 批量查重 — 按 twitter id 检查线上是否已存在对应 prompt
 *
 * 匹配逻辑（双保险）：
 *   - source_url 包含 `/status/<id>`（最可靠，不依赖 slug 约定）
 *   - slug 以 `<id>-` 开头（兼容 slug 前缀约定）
 *
 * 返回：已存在的 twitter id 集合
 * 调用方：/api/prompts/check-duplicates（LLM 批量预处理前查重）
 */
export async function checkDuplicateTweetIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const d1 = await getD1();
  const db = getDb(d1);

  const existing = new Set<string>();
  // D1 单 query 变量上限 ~461：每批 50 个 id × 2 条件 = 100 变量，安全
  const CHUNK = 50;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const conds = chunk.flatMap((id) => [
      like(prompts.sourceUrl, `%/status/${id}%`),
      like(prompts.slug, `${id}-%`),
    ]);
    const rows = await db
      .select({ sourceUrl: prompts.sourceUrl, slug: prompts.slug })
      .from(prompts)
      .where(or(...conds));
    for (const r of rows) {
      for (const id of chunk) {
        if (r.sourceUrl?.includes(`/status/${id}`) || r.slug?.startsWith(`${id}-`)) {
          existing.add(id);
        }
      }
    }
  }
  return existing;
}

/**
 * 单条查询 — 详情页入口（不分 locale）
 */
export async function getPromptBySlug(slug: string): Promise<PromptCardData | null> {
  const d1 = await getD1();
  const db = getDb(d1);

  const rows = await db
    .select()
    .from(prompts)
    .where(and(eq(prompts.slug, slug), eq(prompts.isDraft, 0)))
    .limit(1);

  if (rows.length === 0) return null;
  const [hydrated] = await hydratePrompts(rows);
  return hydrated;
}

/**
 * 最近 N 条 prompts（详情页相关推荐用）— 跨实例缓存
 *
 * 背景（2026-08-07 优化）：
 *   - 详情页每次渲染都调 listPrompts({ limit: 48 }) 拉全量列表做相关推荐
 *   - 该数据只在发布新 prompt 时变化，缓存 5 分钟完全合理
 *   - publish 时主动失效，保证发布后立即可见
 */
export async function listRecentPromptsCached(limit = 48): Promise<ListPromptsResult> {
  return getCachedData(`${CACHE_KEYS.recentPrompts}-${limit}`, async () => {
    return listPrompts({ limit });
  });
}

/**
 * 全部 tags — 标签页/筛选器下拉用（全局唯一，不分 locale）
 * 按 count DESC 排序；只统计有 prompt 关联的 tag（避免孤儿）
 *
 * 缓存（2026-08-07 优化）：
 *   - 原实现只有模块级缓存，但 Worker 实例频繁回收导致缓存形同虚设
 *   - 现用跨实例缓存（L1 内存 + L2 Cache API），TTL 5 分钟
 *   - publish 时主动失效，保证发布后立即可见
 */
/** 实时查询全部 tags（R2 缓存 miss 或重建时用，不走缓存） */
async function queryAllTags(): Promise<{ slug: string; name: string; count: number; updatedAt: string }[]> {
  const d1 = await getD1();
  const db = getDb(d1);

  const rows = await db
    .select({
      slug: tags.name,
      count: sql<number>`count(${promptTags.promptId})`,
      updatedAt: sql<string>`max(${prompts.updatedAt})`,
    })
    .from(tags)
    .innerJoin(promptTags, eq(promptTags.tagId, tags.id))
    .innerJoin(prompts, and(eq(prompts.id, promptTags.promptId), eq(prompts.isDraft, 0)))
    .groupBy(tags.name)
    .orderBy(desc(sql`count(${promptTags.promptId})`), tags.name);

  // name 取 yaml 真源（data/tags.yaml 默认英文）；yaml 未收录时回退到 slug
  return rows.map((r) => ({ slug: r.slug, name: TAGS_DICT[r.slug]?.en ?? r.slug, count: Number(r.count), updatedAt: r.updatedAt ?? '' }));
}

export async function listAllTags(): Promise<{ slug: string; name: string; count: number; updatedAt: string }[]> {
  // R2 聚合缓存：发布时全量重算覆盖写，读时直接取（CDN 缓存，零 D1 扫描）
  // L1+L2 由 aggregate-cache.ts 内部提供（复用 cache.ts 的 getCachedData）
  const cached = await readAggregateCache<{ slug: string; name: string; count: number; updatedAt: string }[]>(
    AGG_CACHE_KEYS.tags,
  );
  if (cached) return cached;

  // 兜底：缓存不存在（首次部署）→ 实时查询 + 写 R2
  // 注意：readAggregateCache 会把 null 写入 L1+L2，写完 R2 后必须 invalidateAggregateCache
  //       清掉这个 null，否则后续 5min 内的读仍返回 null → 反复触发兜底 queryAll
  const result = await queryAllTags();
  await writeAggregateCache(AGG_CACHE_KEYS.tags, result);
  await invalidateAggregateCache(AGG_CACHE_KEYS.tags);
  return result;
}

/**
 * 全部 models — 模型页用（全局唯一，不分 locale）
 * 跨实例缓存 5 分钟（同 listAllTags）
 */
/** 实时查询全部 models（R2 缓存 miss 或重建时用，不走缓存） */
async function queryAllModels(): Promise<{ slug: string; name: string; count: number; updatedAt: string }[]> {
  const d1 = await getD1();
  const db = getDb(d1);

  const rows = await db
    .select({
      slug: models.slug,
      name: models.name,
      count: sql<number>`count(${promptModels.promptId})`,
      updatedAt: sql<string>`max(${prompts.updatedAt})`,
    })
    .from(models)
    .innerJoin(promptModels, eq(promptModels.modelId, models.id))
    .innerJoin(prompts, and(eq(prompts.id, promptModels.promptId), eq(prompts.isDraft, 0)))
    .groupBy(models.slug, models.name)
    .orderBy(desc(sql`count(${promptModels.promptId})`), models.name);

  // name 直接用 D1 models.name（渲染真源）。yaml 兜底仅针对早期 import 残条（无 yaml slug），
  // 仍找不到才回退 slug —— 绝不再走 formatModelName 这种杜撰逻辑。
  return rows.map((r) => ({ slug: r.slug, name: r.name || MODELS_DICT[r.slug]?.name || r.slug, count: Number(r.count), updatedAt: r.updatedAt ?? '' }));
}

export async function listAllModels(): Promise<{ slug: string; name: string; count: number; updatedAt: string }[]> {
  // R2 聚合缓存：发布时全量重算覆盖写，读时直接取（CDN 缓存，零 D1 扫描）
  // L1+L2 由 aggregate-cache.ts 内部提供（复用 cache.ts 的 getCachedData）
  const cached = await readAggregateCache<{ slug: string; name: string; count: number; updatedAt: string }[]>(
    AGG_CACHE_KEYS.models,
  );
  if (cached) return cached;

  // 兜底：缓存不存在（首次部署）→ 实时查询 + 写 R2
  // 注意：readAggregateCache 会把 null 写入 L1+L2，写完 R2 后必须 invalidateAggregateCache
  //       清掉这个 null，否则后续 5min 内的读仍返回 null → 反复触发兜底 queryAll
  const result = await queryAllModels();
  await writeAggregateCache(AGG_CACHE_KEYS.models, result);
  await invalidateAggregateCache(AGG_CACHE_KEYS.models);
  return result;
}
/**
 * 单个 model 的 tag 分布 — 模型页用
 *
 * 背景（2026-08-07 Error 1102 修复）：
 *   - 之前模型页调 listPrompts({ model }) 默认 limit=24 拿 tag 分布，逻辑 bug（不全）
 *   - 而且 listPrompts 内部走 3 次 D1 round-trip + 完整 hydrate，CPU 成本高
 *   - 现改为专用 SQL：1 次 JOIN 直接 GROUP BY tag，1 次 D1 round-trip 完成
 *   - 加跨实例缓存 5 分钟（同 listAllTags 模式）
 *   - publish/unpublish/delete 时通过 listAllModels() 遍历失效对应 key
 */
/** 实时查询单个 model 的 tag 分布（R2 缓存 miss 或重建时用，不走缓存） */
async function queryModelTagDistribution(
  modelSlug: string,
): Promise<{ slug: string; name: string; count: number }[]> {
  const d1 = await getD1();
  const db = getDb(d1);
  const rows = await db
    .select({
      slug: tags.name,
      count: sql<number>`count(${promptTags.promptId})`,
    })
    .from(promptModels)
    .innerJoin(models, eq(promptModels.modelId, models.id))
    .innerJoin(promptTags, eq(promptTags.promptId, promptModels.promptId))
    .innerJoin(tags, eq(promptTags.tagId, tags.id))
    .innerJoin(prompts, and(eq(prompts.id, promptModels.promptId), eq(prompts.isDraft, 0)))
    .where(eq(models.slug, modelSlug))
    .groupBy(tags.name)
    .orderBy(desc(sql`count(${promptTags.promptId})`), tags.name);

  // name 取 yaml 真源（data/tags.yaml 默认英文）
  return rows.map((r) => ({ slug: r.slug, name: TAGS_DICT[r.slug]?.en ?? r.slug, count: Number(r.count) }));
}

export async function listModelTagDistribution(
  modelSlug: string,
): Promise<{ slug: string; name: string; count: number }[]> {
  // R2 聚合缓存：model-tags.json 存所有 model 的 tag 分布（发布时全量重算覆盖写）
  const cached = await readAggregateCache<Record<string, { slug: string; name: string; count: number }[]>>(
    AGG_CACHE_KEYS.modelTags,
  );
  if (cached && cached[modelSlug]) return cached[modelSlug];

  // 兜底：缓存不存在（首次部署）→ 实时查询
  return queryModelTagDistribution(modelSlug);
}

/* ------------------------------------------------------------------ *
 * 2026-10-22：tag / model 页内容页化用的全量统计
 *
 * 背景：内容页正文里的每个数字都必须是**全量真值**。
 * 实测 bug（2026-10-22 上线当天发现）：
 *   tag 页的 model 分布是从**当前页 48 条**现算的，却拿去和 tag 总数比较，
 *   线上渲染成 "seedance25 covering 41 of the 5,018 cinematic prompts (1%)"
 *   —— 41 是当前页的计数，5,018 是 tag 总数，两个口径混用。
 *   共现 tag 与标题词频有同样的问题。
 *
 * 解法：把三个维度都做成**发布时预计算的 R2 聚合**（零运行时 D1）：
 *   - models：该 tag 全量的 model 分布
 *   - related：与该 tag 共现最多的其它 tag
 *   - words：该 tag 全量标题的词频
 *
 * 计算时机：rebuildAllAggregateCaches()（publish/unpublish/delete 都会调），
 * 读取时机：R2（CDN 缓存）→ 运行时 D1 查询数不增加。
 * ------------------------------------------------------------------ */

/** 单行：tag → model 计数 */
interface TagModelRow {
  tag: string;
  modelSlug: string;
  modelName: string;
  count: number;
}

/** 单行：tag → 共现 tag 计数 */
interface TagRelatedRow {
  tag: string;
  coTag: string;
  count: number;
}

/** 单行：tag → prompt 标题 */
interface TagTitleRow {
  tag: string;
  title: string;
}

/**
 * tag → model 分布（可按单个 tag 过滤）
 *
 * 语义：count = 同时挂了这个 tag 和这个 model 的 prompt 条数。
 * 因为一个 prompt 的同一个 tag 只挂一次，count 既是 prompt 数也是行数。
 */
async function queryTagModelRows(tagSlug?: string): Promise<TagModelRow[]> {
  const d1 = await getD1();
  const db = getDb(d1);
  const rows = await db
    .select({
      tag: tags.name,
      modelSlug: models.slug,
      modelName: models.name,
      count: sql<number>`count(*)`,
    })
    .from(promptTags)
    .innerJoin(tags, eq(promptTags.tagId, tags.id))
    .innerJoin(prompts, and(eq(prompts.id, promptTags.promptId), eq(prompts.isDraft, 0)))
    .innerJoin(promptModels, eq(promptModels.promptId, promptTags.promptId))
    .innerJoin(models, eq(promptModels.modelId, models.id))
    .where(tagSlug ? eq(tags.name, tagSlug) : undefined)
    .groupBy(tags.name, models.slug, models.name)
    .orderBy(desc(sql`count(*)`), tags.name);
  return rows.map((r) => ({
    tag: r.tag,
    modelSlug: r.modelSlug,
    modelName: r.modelName || MODELS_DICT[r.modelSlug]?.name || r.modelSlug,
    count: Number(r.count),
  }));
}

/**
 * tag → 共现 tag（可按单个 tag 过滤）
 *
 * 语义：count = 同时挂了这个 tag 和那个 tag 的 prompt 条数。
 */
async function queryTagRelatedRows(tagSlug?: string): Promise<TagRelatedRow[]> {
  const d1 = await getD1();
  const db = getDb(d1);
  const coTags = alias(tags, 'co_tags');
  const coPromptTags = alias(promptTags, 'co_prompt_tags');
  const rows = await db
    .select({
      tag: tags.name,
      coTag: coTags.name,
      count: sql<number>`count(*)`,
    })
    .from(promptTags)
    .innerJoin(tags, eq(promptTags.tagId, tags.id))
    .innerJoin(prompts, and(eq(prompts.id, promptTags.promptId), eq(prompts.isDraft, 0)))
    .innerJoin(coPromptTags, eq(coPromptTags.promptId, promptTags.promptId))
    .innerJoin(coTags, eq(coPromptTags.tagId, coTags.id))
    // 排除自己和自己共现（列 vs 列，恒成立）
    .where(
      and(
        ne(coTags.name, tags.name),
        tagSlug ? eq(tags.name, tagSlug) : undefined,
      ),
    )
    .groupBy(tags.name, coTags.name)
    .orderBy(desc(sql`count(*)`), tags.name);
  return rows.map((r) => ({ tag: r.tag, coTag: r.coTag, count: Number(r.count) }));
}

/**
 * tag → 该 tag 下所有 prompt 的标题（可按单个 tag 过滤）
 *
 * 用于算标题词频。返回的是全量标题，不是当前页的 48 条。
 */
async function queryTagTitleRows(tagSlug?: string): Promise<TagTitleRow[]> {
  const d1 = await getD1();
  const db = getDb(d1);
  const rows = await db
    .select({ tag: tags.name, title: prompts.title })
    .from(promptTags)
    .innerJoin(tags, eq(promptTags.tagId, tags.id))
    .innerJoin(prompts, and(eq(prompts.id, promptTags.promptId), eq(prompts.isDraft, 0)))
    .where(tagSlug ? eq(tags.name, tagSlug) : undefined);
  return rows.map((r) => ({ tag: r.tag, title: r.title ?? '' }));
}

/** 每个 tag 各维度保留的条数（导语/FAQ 只需要头部，多了浪费体积） */
const TAG_STATS_MODELS_TOP_N = 16;
const TAG_STATS_RELATED_TOP_N = 24;
const TAG_STATS_WORDS_TOP_N = 8;

/**
 * 把三份行数据组装成 tag → 全量统计
 *
 * 纯函数（无 D1 依赖），便于单测。
 */
export function assembleTagStats(params: {
  modelRows: TagModelRow[];
  relatedRows: TagRelatedRow[];
  titleRows: TagTitleRow[];
}): TagStatsCache {
  const { modelRows, relatedRows, titleRows } = params;

  // models：按 tag 分组
  const modelsByTag = new Map<string, { slug: string; name: string; count: number }[]>();
  for (const r of modelRows) {
    const list = modelsByTag.get(r.tag) ?? [];
    list.push({ slug: r.modelSlug, name: r.modelName, count: r.count });
    modelsByTag.set(r.tag, list);
  }

  // related：同上（行已按 count 降序）
  const relatedByTag = new Map<string, { slug: string; name: string; count: number }[]>();
  for (const r of relatedRows) {
    const list = relatedByTag.get(r.tag) ?? [];
    list.push({ slug: r.coTag, name: TAGS_DICT[r.coTag]?.en ?? r.coTag, count: r.count });
    relatedByTag.set(r.tag, list);
  }

  // words：先按 tag 收集全部标题，再逐 tag 算词频
  const titlesByTag = new Map<string, string[]>();
  for (const r of titleRows) {
    const list = titlesByTag.get(r.tag) ?? [];
    list.push(r.title);
    titlesByTag.set(r.tag, list);
  }

  const out: TagStatsCache = {};
  for (const [tag, titles] of titlesByTag) {
    out[tag] = {
      models: (modelsByTag.get(tag) ?? []).slice(0, TAG_STATS_MODELS_TOP_N),
      related: (relatedByTag.get(tag) ?? []).slice(0, TAG_STATS_RELATED_TOP_N),
      // 排除该 tag 自己的主题词（tag 页叫 cinematic 时，"最常见的是 cinematic" 是废话）
      words: extractWordStats(titles, TAG_STATS_WORDS_TOP_N, [tag]),
    };
  }
  // 有些 tag 可能没有标题行但有 model 行（理论上不会），兜底也写进去
  for (const [tag, list] of modelsByTag) {
    if (!out[tag]) {
      out[tag] = {
        models: list.slice(0, TAG_STATS_MODELS_TOP_N),
        related: [],
        words: [],
      };
    }
  }
  return out;
}

/**
 * 单个 tag 的全量统计 — tag 页内容化用
 *
 * 读 R2 聚合（`_cache/tag-stats/{slug}.json`，每个 tag 一个小文件）。
 *
 * 聚合缺失时（首次部署、还没跑过 rebuild）退化为**只算这个 tag**的实时查询 ——
 * 仍然是真值，只是慢一点、且有 D1 成本。算完顺手写回 R2，下次就是纯缓存读。
 * 实时查询也失败 → 返回 null，调用方必须据此**省略**对应的句子，绝不能编数字。
 */
export async function listTagStats(tagSlug: string): Promise<TagStatsEntry | null> {
  const key = tagStatsKey(tagSlug);
  const cached = await readAggregateCache<TagStatsEntry>(key);
  if (cached) return cached;

  // 兜底：聚合未重建 → 只算当前 tag
  try {
    const [modelRows, relatedRows, titleRows] = await Promise.all([
      queryTagModelRows(tagSlug),
      queryTagRelatedRows(tagSlug),
      queryTagTitleRows(tagSlug),
    ]);
    const entry = assembleTagStats({ modelRows, relatedRows, titleRows })[tagSlug];
    if (!entry) return null;
    await writeAggregateCache(key, entry);
    // 写完必须 invalidate：readAggregateCache 把 null 写进了 L1+L2，
    // 不清掉的话接下来 5 分钟读到的还是 null（见 listAllTags 的同款注释）
    await invalidateAggregateCache(key);
    return entry;
  } catch (e) {
    console.warn('[queries] listTagStats fallback failed for', tagSlug, e);
    return null;
  }
}

/**
 * 各 model 的共现 model 分布（发布时预计算）
 *
 * 语义：count = 与该 model 出现在同一条 prompt 上的其它 model 的共现次数。
 */
async function queryModelCoModelRows(): Promise<
  { model: string; coModel: string; coName: string; count: number }[]
> {
  const d1 = await getD1();
  const db = getDb(d1);
  const coModelsT = alias(models, 'co_models');
  const coPromptModels = alias(promptModels, 'co_prompt_models');
  const rows = await db
    .select({
      model: models.slug,
      coModel: coModelsT.slug,
      coName: coModelsT.name,
      count: sql<number>`count(*)`,
    })
    .from(promptModels)
    .innerJoin(models, eq(promptModels.modelId, models.id))
    .innerJoin(prompts, and(eq(prompts.id, promptModels.promptId), eq(prompts.isDraft, 0)))
    .innerJoin(coPromptModels, eq(coPromptModels.promptId, promptModels.promptId))
    .innerJoin(coModelsT, eq(coPromptModels.modelId, coModelsT.id))
    .where(ne(coModelsT.slug, models.slug))
    .groupBy(models.slug, coModelsT.slug, coModelsT.name)
    .orderBy(desc(sql`count(*)`), models.slug);

  return rows.map((r) => ({
    model: r.model,
    coModel: r.coModel,
    coName: r.coName || MODELS_DICT[r.coModel]?.name || r.coModel,
    count: Number(r.count),
  }));
}

/** 组装 model → 共现 model 分布（纯函数，便于单测） */
export function assembleModelCoModels(
  rows: { model: string; coModel: string; coName: string; count: number }[],
): ModelCoModelsCache {
  const out: ModelCoModelsCache = {};
  for (const r of rows) {
    const list = out[r.model] ?? [];
    list.push({ slug: r.coModel, name: r.coName, count: r.count });
    out[r.model] = list;
  }
  return out;
}

/**
 * 单个 model 的共现 model — model 页内容化用
 *
 * 读 R2 聚合（model-comodels.json）。缺失时返回空数组：
 * model 页的「共现 model」只是导语里的一句，缺失就省略该句。
 */
export async function listModelCoModels(
  modelSlug: string,
): Promise<{ slug: string; name: string; count: number }[]> {
  const cached = await readAggregateCache<ModelCoModelsCache>(AGG_CACHE_KEYS.modelCoModels);
  return cached?.[modelSlug] ?? [];
}


/**
 * 单条 prompt 查询（按 slug）— 跨实例缓存版本
 *
 * 背景（2026-08-07 Error 1102 修复）：
 *   - 详情页 ISR 渲染时，generateMetadata 调一次 getPromptBySlug，
 *     default handler 再调一次（拉相关推荐前需要 prompt 详情），共 2 次 D1 round-trip
 *   - 加 slug 维度跨实例缓存后，两次调用只查 1 次 D1
 *   - publish/unpublish/delete 时主动失效对应 slug 的缓存
 *
 * 注意：cache key 包含 slug，按 slug 失效；同一个 prompt 在不同 ISR 渲染间复用缓存
 */
export async function getPromptBySlugCached(slug: string): Promise<PromptCardData | null> {
  return getCachedData(`${CACHE_KEYS.promptBySlug}-${slug}`, async () => {
    return getPromptBySlug(slug);
  });
}

/**
 * 全量重建 R2 聚合缓存 — 发布/删除/下架后调用
 *
 * 背景（2026-08-07 CPU 超时优化）：
 *   - listAllTags / listAllModels / listModelTagDistribution / listPrompts 的 count
 *     改为读 R2 中间文件（_cache/*.json），不再实时全表扫描
 *   - 这些聚合的输入只在发布时变化，而发布是人工低频操作
 *   - 本函数在发布/删除/下架时全量重算一次，覆盖写 R2，保证读端永远新鲜
 *
 * 注意：本函数会执行全表聚合（读 33M / 12M 行），但只在低频写操作时调用，
 *       慢几百 ms 完全无感。读端（listAllTags 等）不再触发全表扫描。
 */
export async function rebuildAllAggregateCaches(): Promise<void> {
  // 必须走实时查询（query* 内部函数），不能走 listAll*（会读 R2 旧缓存）
  // counts.total 必须直接从 prompts 表 count 真实行数，不能用 sum(tag counts)：
  //   - 一个 prompt 通常挂多个 tag，tag counts 加总会把同一个 prompt 算 N 次
  //   - 历史上用 sum 算出的 total 比真实值大 N 倍（典型 ~4-5×），参见
  //     2026-08-07 Header "Collected N prompts" 统计口径 bug
  const [tags, models, totalRow, modelRows] = await Promise.all([
    queryAllTags(),
    queryAllModels(),
    (async () => {
      const d1 = await getD1();
      const db = getDb(d1);
      const r = await db
        .select({ c: sql<number>`count(*)` })
        .from(prompts)
        .where(eq(prompts.isDraft, 0));
      return Number(r[0]?.c ?? 0);
    })(),
    // 一次 group by(tag, model) 拿到 tag×model 计数，同时喂 model-tags.json 和 tag-stats
    // 2026-11-17：旧实现按 model 逐个查询（32 条发布 → 32 次 4 表 JOIN 全表扫描），
    // 是 publish 里仅次于 related-map 的第二大耗时项（约 10-15s 墙钟）。
    queryTagModelRows(),
  ]);

  // counts.json：total（真实 published prompt 数） + 各 tag/model 的 count
  const counts: CountsCache = {
    total: totalRow,
    tags: Object.fromEntries(tags.map((t) => [t.slug, t.count])),
    models: Object.fromEntries(models.map((m) => [m.slug, m.count])),
  };
  await writeAggregateCache(AGG_CACHE_KEYS.counts, counts);

  // model-tags.json：所有 model 的 tag 分布（一个文件全量）
  // 来自上面那次 group by(tag, model)，不再为每个 model 单独跑聚合查询。
  // 没有 prompt 的 model 也保留空数组（读侧 listModelTagDistribution 会回退实时查询，
  // 这里给出空数组可避免每次请求都打 D1）。
  const modelTags: Record<string, { slug: string; name: string; count: number }[]> = {};
  for (const m of models) modelTags[m.slug] = [];
  for (const r of modelRows) {
    (modelTags[r.modelSlug] ??= []).push({
      slug: r.tag,
      name: TAGS_DICT[r.tag]?.en ?? r.tag,
      count: r.count,
    });
  }
  await writeAggregateCache(AGG_CACHE_KEYS.modelTags, modelTags);

  // 修复（2026-08-10）：补写 tags.json / models.json
  // 之前只重算并写 counts.json + model-tags.json，漏了 listAllTags/listAllModels 用的
  // 两个完整数组（带 slug+name+count+updatedAt），导致 Header 的 model/tag tabs
  // 永远停在首次部署的 R2 快照上。
  await writeAggregateCache(AGG_CACHE_KEYS.tags, tags);
  await writeAggregateCache(AGG_CACHE_KEYS.models, models);

  // 2026-08-18 D1 cost 静态化：预计算 related-map + adjacent-map
  // 这两个聚合输入只在 publish 时变化，运行时从 R2 读完全消除 D1 扫描
  // （Query 1: 1.48M runs / 7.6B rows read → 0）
  const [relatedMap, adjacentMap] = await Promise.all([
    computeRelatedMap(),
    computeAdjacentMap(),
  ]);
  await writeAggregateCache(AGG_CACHE_KEYS.relatedMap, relatedMap);
  await writeAggregateCache(AGG_CACHE_KEYS.adjacentMap, adjacentMap);

  // 2026-10-22 内容页化：预计算 tag 全量统计 + model 共现 model
  //
  // 为什么必须预计算：tag 页正文里的数字必须是**全量真值**。
  // 只用当前页 48 条现算，会把"本页计数"和"tag 总数"混在一起
  // （实测：cinematic 5,018 条却渲染成 "covering 41 of the 5,018"）。
  //
  // 成本：+3 次全表聚合查询（重建时一次性，不是每次请求）+ N 个小 R2 文件写入。
  // 运行时只读 R2 → **D1 查询数不增加**。
  const [relatedRows, titleRows, coModelRows] = await Promise.all([
    queryTagRelatedRows(),
    queryTagTitleRows(),
    queryModelCoModelRows(),
  ]);
  const tagStats = assembleTagStats({ modelRows, relatedRows, titleRows });
  // 每个 tag 一个小文件（~2KB），读端几乎零成本。
  //
  // 2026-11-17 publish 提速：只重写**内容变了**的 tag 文件。
  // 旧实现每次发布无条件 PUT 376 个对象（376 次 R2 往返），而实测一次发布
  // 通常只影响 1-4 个 tag。manifest 记 slug → 内容指纹（一次裸 R2 GET 拿到旧值），
  // 因此只有受影响的少数文件会真正落盘。
  const manifestKey = `${AGG_CACHE_KEYS.tagStatsPrefix}_manifest.json`;
  const prevManifest = (await readAggregateCacheRaw<Record<string, string>>(manifestKey)) ?? {};
  const nextManifest: Record<string, string> = {};
  const changedEntries: [string, TagStatsEntry][] = [];
  for (const [slug, entry] of Object.entries(tagStats)) {
    const fingerprint = fnv1a(JSON.stringify(entry));
    nextManifest[slug] = fingerprint;
    if (prevManifest[slug] !== fingerprint) changedEntries.push([slug, entry]);
  }
  // 分批写，避免一次几百个并发 PUT 打爆 R2 限流（正常情况下只有个位数）
  for (let i = 0; i < changedEntries.length; i += 20) {
    await Promise.all(
      changedEntries.slice(i, i + 20).map(([slug, entry]) =>
        writeAggregateCache(tagStatsKey(slug), entry),
      ),
    );
  }
  if (changedEntries.length > 0 || Object.keys(prevManifest).length !== Object.keys(nextManifest).length) {
    await writeAggregateCache(manifestKey, nextManifest);
  }
  await writeAggregateCache(
    AGG_CACHE_KEYS.modelCoModels,
    assembleModelCoModels(coModelRows),
  );
  console.log(
    `[agg] tag-stats rewritten ${changedEntries.length}/${Object.keys(nextManifest).length} tags`,
  );
}

/** FNV-1a 32-bit 指纹（把内容压成短字符串做「是否变化」比对，非加密用途） */
function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * 详情页上下篇 — 按 id 单调排序，仅取 3 个导航字段
 *
 * 背景（2026-08-07 Error 1102 修复 Phase 2）：
 *   - 之前：listRecentPromptsCached(48) → in-memory findIndex by promptDate
 *     → 每次详情页 SSR 拉 48 行 + hydrate 48 份 tags/models（最大头）
 *   - 现在：3 次轻量 D1 查询（id + prev + next），不 hydrate，仅 3 个字段
 *   - id 是 auto-increment 单调，与 promptDate 同向；用 id 排序更稳定（不依赖 ISO 8601 字符串比较）
 *
 * 返回：prev/next 可能为 null（详情页已是最新/最旧时）
 */
export interface AdjacentPrompt {
  slug: string;
  title: string;
  coverUrl: string | null;
}

export async function getAdjacentPrompts(
  slug: string,
): Promise<{ prev: AdjacentPrompt | null; next: AdjacentPrompt | null }> {
  const d1 = await getD1();
  const db = getDb(d1);

  // 1) 查 target id（只 select id，极轻量）
  const targetRows = await db
    .select({ id: prompts.id })
    .from(prompts)
    .where(and(eq(prompts.slug, slug), eq(prompts.isDraft, 0)))
    .limit(1);

  if (targetRows.length === 0) return { prev: null, next: null };
  const targetId = targetRows[0].id;

  // 2) 并发查 prev/next，各 1 行，仅 select 导航字段
  const [prevRows, nextRows] = await Promise.all([
    db
      .select({ slug: prompts.slug, title: prompts.title, coverUrl: prompts.coverUrl })
      .from(prompts)
      .where(and(ne(prompts.id, targetId), eq(prompts.isDraft, 0), lt(prompts.id, targetId)))
      .orderBy(desc(prompts.id))
      .limit(1),
    db
      .select({ slug: prompts.slug, title: prompts.title, coverUrl: prompts.coverUrl })
      .from(prompts)
      .where(and(ne(prompts.id, targetId), eq(prompts.isDraft, 0), gt(prompts.id, targetId)))
      .orderBy(prompts.id)
      .limit(1),
  ]);

  return {
    prev: prevRows[0] ?? null,
    next: nextRows[0] ?? null,
  };
}

/**
 * 详情页相关推荐 — 按共享 tag/model 打分取 top N
 *
 * 背景（2026-08-07 Error 1102 修复 Phase 2）：
 *   - 之前：listRecentPromptsCached(48) → in-memory 全量 hydrate + 过滤打分
 *     → 每次详情页 SSR hydrate 48 份 tags/models（最大头）
 *   - 现在：只取共享 tag/model 的候选集合（远 < 48）→ hydrate 候选 → JS 打分取 6
 *   - 极端情况（共享 tag/model 很少）：返回空数组，UI 只隐藏 "You Might Also Like"
 *
 * 打分规则（同原实现）：
 *   - 共享 model：+10/个
 *   - 共享 tag：+2/个
 *   - 排序：分数 DESC，再 promptDate DESC
 */
export async function getRelatedPrompts(
  sourcePrompt: PromptCardData,
  limit: number = 6,
): Promise<PromptCardData[]> {
  const tagNames = sourcePrompt.tags.map((t) => t.slug);
  const modelSlugs = sourcePrompt.models.map((m) => m.slug);
  if (tagNames.length === 0 && modelSlugs.length === 0) return [];

  const d1 = await getD1();
  const db = getDb(d1);

  // 1) 找共享 tag / model 的 promptId 集合（去重）
  //    两个独立 query 并发；为空时跳过对应 query
  const tagIdsPromise: Promise<Array<{ id: number }>> = tagNames.length > 0
    ? db
        .select({ id: promptTags.promptId })
        .from(promptTags)
        .innerJoin(tags, eq(promptTags.tagId, tags.id))
        .where(inArray(tags.name, tagNames))
    : Promise.resolve([]);

  const modelIdsPromise: Promise<Array<{ id: number }>> = modelSlugs.length > 0
    ? db
        .select({ id: promptModels.promptId })
        .from(promptModels)
        .innerJoin(models, eq(promptModels.modelId, models.id))
        .where(inArray(models.slug, modelSlugs))
    : Promise.resolve([]);

  const [tagRows, modelRows] = await Promise.all([tagIdsPromise, modelIdsPromise]);
  const candidateIds = new Set<number>();
  for (const r of tagRows) candidateIds.add(r.id);
  for (const r of modelRows) candidateIds.add(r.id);
  if (candidateIds.size === 0) return [];

  // 2) 取候选的卡片字段（排除自己，限制 30 避免 hydrate 过量）
  const CANDIDATE_CAP = 30;
  const candidateIdArr = Array.from(candidateIds);

  // D1 单 query 的 SQL variables 上限实测 ~461。
  // 热门 tag/model（cinematic/realistic/multi-shot/drama/happyhorse 等）单条 prompt
  // 共享的候选集实测 3000+（如 2085641595437912197-maya-award-press-wall-confrontation = 3354），
  // 单条 inArray 直塞会爆 → 必须分批。
  // 修法（2026-08-08 修复）：CHUNK=50 保守值（实测 100 也炸，故减半），不分批 LIMIT，
  // 全部取回后在 JS 端 dedupe + 排序裁剪到 CANDIDATE_CAP。
  // 并发：CONCURRENCY=6 控制 D1 连接池（与 getAdjacentPrompts 并行的 3 query 一起也在同一池里）。
  const CHUNK = 50;
  const CONCURRENCY = 6;
  const chunks: number[][] = [];
  for (let i = 0; i < candidateIdArr.length; i += CHUNK) {
    chunks.push(candidateIdArr.slice(i, i + CHUNK));
  }
  const candidateRows: Array<typeof prompts.$inferSelect> = [];
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map((idChunk) =>
        db
          .select()
          .from(prompts)
          .where(
            and(
              inArray(prompts.id, idChunk),
              eq(prompts.isDraft, 0),
              ne(prompts.slug, sourcePrompt.slug),
            ),
          )
          .orderBy(desc(prompts.promptDate), desc(prompts.id)),
      ),
    );
    for (const r of batchResults) candidateRows.push(...r);
  }

  if (candidateRows.length === 0) return [];

  // dedupe by id（一个 prompt 可能因多 tag 重复进候选）+ 按 prompt_date DESC 裁剪
  // 3354 候选 → 1.6MB JSON，D1 完全能扛；JS 端 sort 3354 项也是 ms 级
  const rows = Array.from(new Map(candidateRows.map((r) => [r.id, r])).values())
    .sort(
      (a, b) =>
        (b.promptDate ?? '').localeCompare(a.promptDate ?? '') || b.id - a.id,
    )
    .slice(0, CANDIDATE_CAP);

  // 3) hydrate 候选（行数 ≤ 30，最多 1 chunk，2 次 D1 round-trip）
  const hydrated = await hydratePrompts(rows);

  // 4) JS 端按相关性打分
  const sourceTagSlugs = new Set(tagNames);
  const sourceModelSlugs = new Set(modelSlugs);
  const scored = hydrated
    .map((p) => {
      let score = 0;
      if (p.models.some((m) => sourceModelSlugs.has(m.slug))) score += 10;
      const overlap = p.tags.reduce(
        (n, t) => (sourceTagSlugs.has(t.slug) ? n + 1 : n),
        0,
      );
      score += overlap * 2;
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.p.promptDate ?? '').localeCompare(a.p.promptDate ?? ''),
    )
    .slice(0, limit)
    .map((x) => x.p);

  return scored;
}

/**
 * getRelatedPrompts 的跨实例缓存版本（namespace: 'related'）
 *
 * 背景（2026-08-15 D1 cost 优化）：
 *   - 详情页每次 ISR 刷新都调 getRelatedPrompts，2-12 D1 round-trips
 *   - 13,437 detail URL × 1h ISR × 24h = 322K/天 D1 调用，~1B rows read
 *   - 占 D1 Rows Read 总成本的主体
 *
 * 缓存策略：
 *   - 用 namespace version stamp（见 cache.ts NAMESPACE_VERSION_KEYS）
 *   - key = `related-v${VERSION}-${slug}-${limit}`
 *   - publish/unpublish/delete 调 bumpNamespaceVersion('related') 让旧 key 不可达
 *   - L1+L2 共享 version stamp，跨实例一致
 *
 * 调用方：详情页
 */
export async function getRelatedPromptsCached(
  sourcePrompt: PromptCardData,
  limit: number = RELATED_PER_PROMPT,
): Promise<PromptCardData[]> {
  return getNamespacedCachedData<PromptCardData[]>(
    'related',
    `${sourcePrompt.slug}-${limit}`,
    () => getRelatedPrompts(sourcePrompt, limit),
  );
}

/**
 * getAdjacentPrompts 的跨实例缓存版本（namespace: 'adjacent'）
 *
 * 背景（2026-08-15 D1 cost 优化）：
 *   - 详情页每次 ISR 刷新都调 getAdjacentPrompts，3 D1 round-trips
 *   - 13,437 detail URL × 1h ISR × 24h = 322K/天 D1 调用
 *
 * 缓存策略：同 getRelatedPromptsCached（namespace version stamp）
 *   - publish/unpublish/delete 调 bumpNamespaceVersion('adjacent')
 *   - key = `adjacent-v${VERSION}-${slug}`
 *
 * 调用方：详情页
 */
export async function getAdjacentPromptsCached(
  slug: string,
): Promise<{ prev: AdjacentPrompt | null; next: AdjacentPrompt | null }> {
  return getNamespacedCachedData<{ prev: AdjacentPrompt | null; next: AdjacentPrompt | null }>(
    'adjacent',
    slug,
    () => getAdjacentPrompts(slug),
  );
}

// ============================================================
// 预计算：Related + Adjacent Maps（2026-08-18 D1 cost 静态化）
// ============================================================
// 背景：getRelatedPrompts 是 D1 cost 的头号杀手（Query 1: 1.48M runs, 7.6B rows read）。
//       related/adjacent 结果的输入（全表 prompts + 关联）只在 publish 时变化，
//       却每次 ISR refresh 都在 Worker 运行时实时计算。
//
// 方案：在 publish 时全量预计算一次，存 R2 聚合缓存。详情页读 R2 → 零 D1 扫描。
//       related-map.json：slug → top 6 related slug[]
//       adjacent-map.json：slug → { prev, next }（含 title/coverUrl 导航字段）
//
// 打分规则（与 getRelatedPrompts 一致）：
//   - 共享 model：+10/个
//   - 共享 tag：+2/个
//   - 排序：分数 DESC，再 promptDate DESC
//
// 性能：~13,500 prompts × avg ~300 候选 → JS 端全量打分 ~5-10s，
//       只在 publish 时执行一次（人工低频操作），完全可接受。
// ============================================================

/** 预计算所有 prompt 的 top N related slugs（全量内存打分，不走 D1 per-prompt 查询） */
/**
 * 每个 prompt 预计算多少条 related（2026-10-08 P1-4：6 → 12）
 *
 * 读侧 getRelatedPromptsFromMap 的默认 limit 与预计算上限必须一致，
 * 否则读侧要的比存的还多，页面上就少渲染。
 */
export const RELATED_PER_PROMPT = 12;

async function computeRelatedMap(): Promise<RelatedMapCache> {
  const d1 = await getD1();
  const db = getDb(d1);

  // 1) 一次性加载全表（3 次 D1 round-trip，替代 13,500 次 per-slug round-trip）
  const [allPrompts, allPromptTags, allPromptModels] = await Promise.all([
    db
      .select({ id: prompts.id, slug: prompts.slug, promptDate: prompts.promptDate })
      .from(prompts)
      .where(eq(prompts.isDraft, 0))
      .orderBy(desc(prompts.promptDate), desc(prompts.id)),
    db
      .select({ promptId: promptTags.promptId, tagName: tags.name })
      .from(promptTags)
      .innerJoin(tags, eq(promptTags.tagId, tags.id)),
    db
      .select({ promptId: promptModels.promptId, modelSlug: models.slug })
      .from(promptModels)
      .innerJoin(models, eq(promptModels.modelId, models.id)),
  ]);

  // 2) 构建正向索引：promptId → tags / models
  const promptTagsMap = new Map<number, Set<string>>();
  for (const pt of allPromptTags) {
    const s = promptTagsMap.get(pt.promptId) ?? new Set<string>();
    s.add(pt.tagName);
    promptTagsMap.set(pt.promptId, s);
  }
  const promptModelsMap = new Map<number, Set<string>>();
  for (const pm of allPromptModels) {
    const s = promptModelsMap.get(pm.promptId) ?? new Set<string>();
    s.add(pm.modelSlug);
    promptModelsMap.set(pm.promptId, s);
  }

  // 3) 为每个 prompt 计算 top 12 related slugs
  //    反向索引 / rank 查找表都在 buildRelatedMap 内部构建（纯函数，可单测）
  return buildRelatedMap({
    prompts: allPrompts.map((p) => ({ id: p.id, slug: p.slug, promptDate: p.promptDate ?? '' })),
    tagByPromptId: promptTagsMap,
    modelByPromptId: promptModelsMap,
  });
}

/** 候选池大小：每个 prompt 只在「按发布时间最新的 N 个共享 tag/model 的 prompt」里打分 */
export const RELATED_CANDIDATE_LIMIT = 100;

export interface RelatedMapInput {
  /** **必须已按 rank 排好序**（promptDate DESC, id DESC）——归并算法依赖这个顺序 */
  prompts: { id: number; slug: string; promptDate: string }[];
  tagByPromptId: Map<number, Set<string>>;
  modelByPromptId: Map<number, Set<string>>;
}

/**
 * 纯函数：计算 slug → top N related slugs（无 D1 依赖，可单测）
 *
 * 2026-11-17 publish 提速重写 —— **输出与原实现逐字一致**（用线上 8,092 条真实数据验证：
 * 8,092 个 slug 的 related 列表 100% 相同）。
 *
 * 原实现（publish 单次要 15.9s CPU，是发布慢的头号原因）：
 *   每个 prompt 先把「共享任一 tag/model 的全部 prompt」塞进 Set
 *   （线上 cinematic 一个 tag 就覆盖 5,512/8,092 条 → 平均每 prompt 5,783 个候选），
 *   再 `Array.from(set).sort(by rank)` 取前 100。
 *   → 8,092 × 5,783 次 Set 插入 + 8,092 次上万元素排序 ≈ 1.6 亿次比较。
 *   而且全站只在 publish 时用一次，却每条发布都从零重算。
 *
 * 新实现：allPrompts 已是 rank 顺序，所以「每个 tag/model 的成员列表」
 *   天然按 rank 升序。对每个 prompt 做 k 路有序归并（k = 自己的 tag+model 个数，约 6），
 *   取前 100 个不同候选即可 —— 与「全量候选按 rank 排序取前 100」结果完全等价，
 *   复杂度从 O(N log N) 降到 O(100·k)。实测 15,897ms → 438ms（−97%）。
 */
export function buildRelatedMap(
  input: RelatedMapInput,
  perPrompt: number = RELATED_PER_PROMPT,
  candidateLimit: number = RELATED_CANDIDATE_LIMIT,
): RelatedMapCache {
  const { prompts: allPrompts, tagByPromptId, modelByPromptId } = input;

  const rankMap = new Map<number, number>();
  const promptDateMap = new Map<number, string>();
  const idToSlug = new Map<number, string>();
  for (let i = 0; i < allPrompts.length; i++) {
    const p = allPrompts[i];
    rankMap.set(p.id, i);
    promptDateMap.set(p.id, p.promptDate ?? '');
    idToSlug.set(p.id, p.slug);
  }

  // 反向索引：tag / model → promptIds（按 allPrompts 顺序 push，天然按 rank 升序）
  const tagToIds = new Map<string, number[]>();
  const modelToIds = new Map<string, number[]>();
  for (const p of allPrompts) {
    for (const t of tagByPromptId.get(p.id) ?? EMPTY_STR_SET) {
      const arr = tagToIds.get(t);
      if (arr) arr.push(p.id);
      else tagToIds.set(t, [p.id]);
    }
    for (const m of modelByPromptId.get(p.id) ?? EMPTY_STR_SET) {
      const arr = modelToIds.get(m);
      if (arr) arr.push(p.id);
      else modelToIds.set(m, [p.id]);
    }
  }

  const result: RelatedMapCache = {};

  for (const prompt of allPrompts) {
    const myTags = tagByPromptId.get(prompt.id) ?? EMPTY_STR_SET;
    const myModels = modelByPromptId.get(prompt.id) ?? EMPTY_STR_SET;

    // 归并来源：自己的每个 tag / model 的成员列表（只有自己一个人的列表跳过）
    const lists: number[][] = [];
    for (const t of myTags) {
      const arr = tagToIds.get(t);
      if (arr && arr.length > 1) lists.push(arr);
    }
    for (const m of myModels) {
      const arr = modelToIds.get(m);
      if (arr && arr.length > 1) lists.push(arr);
    }
    const k = lists.length;
    if (k === 0) {
      result[prompt.slug] = [];
      continue;
    }

    // k 路归并取「按发布时间最新的 100 个不同候选」
    const cursors = new Array<number>(k).fill(0);
    const seen = new Set<number>();
    const candidates: number[] = [];
    while (candidates.length < candidateLimit) {
      let bestList = -1;
      let bestRank = Infinity;
      for (let i = 0; i < k; i++) {
        const arr = lists[i];
        let c = cursors[i];
        while (c < arr.length && arr[c] === prompt.id) c++; // 跳过自己
        cursors[i] = c;
        if (c >= arr.length) continue;
        const rank = rankMap.get(arr[c]) ?? Infinity;
        if (rank < bestRank) {
          bestRank = rank;
          bestList = i;
        }
      }
      if (bestList === -1) break;
      const cid = lists[bestList][cursors[bestList]];
      cursors[bestList]++;
      if (seen.has(cid)) continue;
      seen.add(cid);
      candidates.push(cid);
    }

    // 打分：共享 model +10 / 共享 tag +2；排序：分数 DESC，再 promptDate DESC
    const scored = candidates.map((cid) => {
      const cTags = tagByPromptId.get(cid) ?? EMPTY_STR_SET;
      const cModels = modelByPromptId.get(cid) ?? EMPTY_STR_SET;
      let score = 0;
      for (const m of myModels) if (cModels.has(m)) score += 10;
      for (const t of myTags) if (cTags.has(t)) score += 2;
      return { id: cid, score, promptDate: promptDateMap.get(cid) ?? '' };
    });

    scored.sort(
      (a, b) => b.score - a.score || (b.promptDate ?? '').localeCompare(a.promptDate ?? ''),
    );

    result[prompt.slug] = scored
      .slice(0, perPrompt)
      .map((s) => idToSlug.get(s.id)!)
      .filter(Boolean);
  }

  return result;
}

/** 共享的空 Set（避免为无 tag/model 的 prompt 反复分配） */
const EMPTY_STR_SET: Set<string> = new Set<string>();

/** 预计算所有 prompt 的上下篇（按 id 排序，取导航字段） */
async function computeAdjacentMap(): Promise<AdjacentMapCache> {
  const d1 = await getD1();
  const db = getDb(d1);

  const rows = await db
    .select({ id: prompts.id, slug: prompts.slug, title: prompts.title, coverUrl: prompts.coverUrl })
    .from(prompts)
    .where(eq(prompts.isDraft, 0))
    .orderBy(prompts.id);

  const result: AdjacentMapCache = {};

  for (let i = 0; i < rows.length; i++) {
    const prev: AdjacentEntry | null =
      i > 0
        ? { slug: rows[i - 1].slug, title: rows[i - 1].title, coverUrl: rows[i - 1].coverUrl }
        : null;
    const next: AdjacentEntry | null =
      i < rows.length - 1
        ? { slug: rows[i + 1].slug, title: rows[i + 1].title, coverUrl: rows[i + 1].coverUrl }
        : null;
    result[rows[i].slug] = { prev, next };
  }

  return result;
}

/**
 * 从预计算 related-map 读 related prompts（2026-08-18 D1 cost 静态化）
 *
 * 替代 getRelatedPromptsCached：不再运行时调 D1 计算，改为读 publish 时预计算好的
 * R2 related-map.json → 拿 6 个 slug → 调 getPromptBySlugCached（已有 per-slug 缓存）
 *
 * 容错：map 不存在（首次部署尚未 rebuild）→ fallback 到旧的 getRelatedPromptsCached
 */
export async function getRelatedPromptsFromMap(
  sourcePrompt: PromptCardData,
  limit: number = RELATED_PER_PROMPT,
): Promise<PromptCardData[]> {
  const map = await readAggregateCache<RelatedMapCache>(AGG_CACHE_KEYS.relatedMap);
  if (!map) {
    // 兜底：R2 没有预计算结果（首次部署）→ 走旧的 namespace cache
    return getRelatedPromptsCached(sourcePrompt, limit);
  }

  const relatedSlugs = map[sourcePrompt.slug];
  if (!relatedSlugs || relatedSlugs.length === 0) return [];

  // 批量取详情（per-slug cache 已覆盖，多次调用共享 L1+L2）
  const items = await Promise.all(
    relatedSlugs.slice(0, limit).map((s) => getPromptBySlugCached(s)),
  );
  return items.filter((p): p is PromptCardData => p !== null);
}

/**
 * 从预计算 adjacent-map 读上下篇（2026-08-18 D1 cost 静态化）
 *
 * 替代 getAdjacentPromptsCached：不再运行时调 D1，改为读 publish 时预计算的
 * R2 adjacent-map.json（已含 title/coverUrl 导航字段）
 *
 * 容错：map 不存在 → fallback 到旧的 getAdjacentPromptsCached
 */
export async function getAdjacentPromptsFromMap(
  slug: string,
): Promise<{ prev: AdjacentPrompt | null; next: AdjacentPrompt | null }> {
  const map = await readAggregateCache<AdjacentMapCache>(AGG_CACHE_KEYS.adjacentMap);
  if (!map) {
    return getAdjacentPromptsCached(slug);
  }

  const entry = map[slug];
  if (!entry) return { prev: null, next: null };

  return {
    prev: entry.prev ? { slug: entry.prev.slug, title: entry.prev.title, coverUrl: entry.prev.coverUrl } : null,
    next: entry.next ? { slug: entry.next.slug, title: entry.next.title, coverUrl: entry.next.coverUrl } : null,
  };
}
