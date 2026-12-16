/**
 * model-specs.json 数据完整性（2026-12-16）
 *
 * 锁住几条不变量：
 *   1. 覆盖主流模型（≥15 个），且每个 slug 都在 data/models.yaml 里
 *   2. 每个条目结构完整（summary / ≥4 条规格 / ≥1 个 https 来源）
 *   3. 不出现价格/计费/credits 表述（用户明确要求）
 *   4. 未收录的模型返回 null（页面行为不变）
 */
import { describe, it, expect } from 'vitest';
import { getModelCapabilities, listModelCapabilitySlugs } from './model-specs';
import { MODELS_DICT } from './dict-yaml';

const slugs = listModelCapabilitySlugs();

/** 价格/计费类表述（中英文）；URL 不参与校验 */
const PRICE_RE =
  /\b(price|pricing|priced|billed|billing|cost|costs|cheap|cheaper|credit|credits|usd|rmb|dollar|discount|coupon|free|per[- ]second)\b|\$\s?\d/i;

describe('model-specs.json 数据完整性', () => {
  it('覆盖主流模型（至少 15 个）', () => {
    expect(slugs.length).toBeGreaterThanOrEqual(15);
  });

  it('每个 slug 都在 data/models.yaml 中', () => {
    for (const slug of slugs) {
      expect(MODELS_DICT[slug], `未知模型 slug: ${slug}`).toBeDefined();
    }
  });

  it.each(slugs)('%s：结构完整', (slug) => {
    const c = getModelCapabilities(slug)!;
    expect(c).not.toBeNull();
    expect(c.reviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(c.summary.length).toBeGreaterThan(20);
    expect(c.summary.length).toBeLessThanOrEqual(320);
    expect(c.specs.length).toBeGreaterThanOrEqual(4);
    for (const row of c.specs) {
      expect(row.label.length, `${slug} spec label`).toBeGreaterThan(0);
      expect(row.value.length, `${slug} spec value`).toBeGreaterThan(0);
    }
    expect(c.sources.length).toBeGreaterThanOrEqual(1);
    for (const s of c.sources) {
      expect(s.label.length, `${slug} source label`).toBeGreaterThan(0);
      expect(s.url).toMatch(/^https:\/\//);
    }
  });

  it.each(slugs)('%s：不出现价格 / 计费信息', (slug) => {
    const c = getModelCapabilities(slug)!;
    const text = [
      c.summary,
      ...c.specs.map((r) => `${r.label} ${r.value}`),
      ...c.sources.map((s) => s.label),
    ].join(' | ');
    expect(text).not.toMatch(PRICE_RE);
  });

  it('未收录的模型返回 null', () => {
    expect(getModelCapabilities('this-model-does-not-exist')).toBeNull();
  });
});
