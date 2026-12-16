/**
 * 模型能力与规格（2026-12-16）
 *
 * 背景：模型页此前只有 5 个热门模型的编辑性 facts，其余模型没有任何能力/规格介绍。
 * 本层提供独立的能力规格数据，供所有收录模型的 model 页渲染（包括还没有 prompt 的新模型）。
 *
 * 铁律：
 * 1. **零运行时成本** —— 数据来自 data/model-specs.json 的静态 import，构建时打进 bundle，
 *    不新增任何 D1 / R2 / 网络查询。
 * 2. **零虚构** —— 每条规格都有 sources 出处；官方未公布的写成 "Reported …" 并标明来源性质。
 * 3. **不提价格** —— 不写价格 / 计费 / credits（model-specs.test.ts 用正则锁死）。
 * 4. **数据不是脚本** —— 维护只改 JSON；新增模型时同步 {reviewedAt, summary, specs, sources}。
 * 5. **纯函数、可单测**。
 */
import specsData from '../../data/model-specs.json';

export interface ModelSpecRow {
  label: string;
  value: string;
}

export interface ModelSpecSource {
  label: string;
  url: string;
}

export interface ModelCapabilities {
  /** 数据核实日期（YYYY-MM-DD），页面上展示给读者 */
  reviewedAt: string;
  /** 一到两句能力总览（别写价格） */
  summary: string;
  /** 规格表：时长 / 分辨率 / 参考输入数 / 原生音频 / 模式 / 访问方式 … */
  specs: ModelSpecRow[];
  /** 出处：官方文档优先，第三方需在 label 里标明 */
  sources: ModelSpecSource[];
}

const capabilities = specsData as Record<string, ModelCapabilities>;

/** 该模型是否有能力规格数据（没有 → 页面维持原数据派生内容） */
export function getModelCapabilities(modelSlug: string): ModelCapabilities | null {
  return capabilities[modelSlug] ?? null;
}

/** 已收录能力规格的 model slug（测试/审计用） */
export function listModelCapabilitySlugs(): string[] {
  return Object.keys(capabilities);
}
