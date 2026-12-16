/**
 * 「可索引面」的质量闸门（2026-12-16）
 *
 * 背景（GSC 12-16 实测）：
 *   - 全站 9,055 条详情页 + 350 个 tag + 28 个 model，Indexed 只有 **1**
 *   - `Crawled - currently not indexed` **9,321**（≈ 全部详情页都被爬过并拒绝）
 *   - Googlebot 90 天只抓了 3.18K 次请求，其中 HTML 约 830 次（≈ 9 页/天）
 *     → 站点把本就极少的抓取预算摊在 ~9,700 个 URL 上，每个 URL 几年轮不到一次重爬。
 *
 * 策略：**把可索引面收敛到质量最高的一小批页面**，其余一律 `noindex, follow`
 *   （仍可爬、仍传递内链权重，但不占索引名额、不稀释站点质量信号）：
 *     ① 精选详情页：正文 ≥ CURATED_PROMPT_MIN_CHARS 且有 tag （~300 条）
 *     ② tag 页：≥ TAG_MIN_INDEXABLE_PROMPTS 条 prompt （259 个；薄 tag 不提交 sitemap + noindex）
 *     ③ model 页 28 个 + 4 个静态页
 *
 * 为什么精选用「正文长度」而不是「最新」：
 *   2026-11-21 的精选是 `ORDER BY prompt_date DESC LIMIT 300` ——
 *   12 月 16 天就新增 295 条 prompt → 集合每两周整套换一茬。
 *   Google 每次读 sitemap 几乎都是另一批 URL，"站点最好的 300 条"根本不固定。
 *   按正文长度设固定阈值后集合就稳定了：只有正文本身够长的才进来，
 *   不会因为"日期新"就轮进来。
 *
 * 阈值的来历（D1 实测 2026-12-16）：
 *   全站最长 300 条的正文长度下限 = **7,578** 字符
 *   （LENGTH(description) >= 7578 且带 tag：恰好 300 条；>= 7580：299 条）。
 *   CURATED_PROMPT_LIMIT = 500 只是容量上限，不是今天的数量。
 *
 * ⚠️ 这里是「索引资格」的唯一真源 —— 详情页 metadata 与 sitemap 都读它。
 *    改阈值前先想清楚：放宽 = 把零需求长尾塞回索引面，之前两轮已验证无效。
 */

/** 一条详情页进「精选」的最低正文长度（字符数，按 code point 计） */
export const CURATED_PROMPT_MIN_CHARS = 7_578;

/** 精选详情页在 sitemap 的容量上限（今天实际 300 条） */
export const CURATED_PROMPT_LIMIT = 500;

/**
 * 一个 tag 页可被索引的最低 prompt 数
 *
 * 实测（2026-12-16）：350 个有内容的 tag 里 91 个 < 5 条
 * （其中 59 个 < 3 条，如 donut / flamenco / game-of-thrones 各 1 条），
 * 全部进了 sitemap。薄 tag 页没有检索价值，只会摊薄抓取预算。
 * 阈值取自 docs/SEO-STATUS-AND-COST-NEUTRAL-PLAN-2026-10-18.md §6.4：
 * 「内容 < 5 条的 tag 不提交 sitemap」。
 *
 * 顺带清掉了 2 组大小写重复 tag（POV 1 vs pov 281、VFX 2 vs vfx 256）——
 * 它们都在阈值以下，自动退出 sitemap 并被 noindex。
 */
export const TAG_MIN_INDEXABLE_PROMPTS = 5;

/** 与 SQLite `LENGTH()` 对齐的字符数（code point 计；JS `.length` 是 UTF-16，emoji 会算 2） */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * 一条 prompt 是否属于「精选详情页」（唯一判据）
 *
 * 必须与 `listCuratedPromptsForSitemap` 的 SQL 条件保持一致：
 *   LENGTH(description) >= CURATED_PROMPT_MIN_CHARS  AND  EXISTS(prompt_tags)
 *
 * 详情页 metadata 用它决定 robots（不在精选 → noindex, follow）。
 */
export function isCuratedPrompt(prompt: {
  description: string;
  tags: readonly unknown[];
}): boolean {
  return (
    codePointLength(prompt.description) >= CURATED_PROMPT_MIN_CHARS &&
    prompt.tags.length > 0
  );
}
