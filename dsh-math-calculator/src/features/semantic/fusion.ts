/**
 * 字面检索与语义检索的融合（RRF）。
 *
 * ## 为什么必须两路都给
 *
 * 16 条基准查询、判「top10 里有没有相关公式」的实测：
 *
 * ```text
 *   纯字面              13/16    漏掉口语长句
 *   纯语义              16/16    但精确 id 查询不如字面稳
 *   RRF(k=60)           16/16    ← 采用
 *   归一化加权 w=0.3    16/16
 *   归一化加权 w=0.5    16/16
 *   归一化加权 w=0.7    13/16
 * ```
 *
 * 字面漏掉的 3 条全是自然语言长句：「电阻电容充电要多久」
 * 「钢水要多少度才熔化」「一亩地能产多少稻子」——
 * 这类查询里没有任何一个词与公式的 id/keys/name 字面重合，
 * 但语义上指向明确。
 *
 * ## 为什么用 RRF 而不是加权求和
 *
 * 加权求和要先把两路分数**归一化到可比的量纲**（minisearch 的分是
 * 无上界的启发式分数，余弦是 [-1,1]），而归一化窗口怎么选是个
 * 额外假设；w 还必须调（实测 w=0.7 就掉回 13/16）。
 *
 * RRF 只用**排名**：
 *
 * ```text
 *   score(d) = 1/(k + rank_literal(d)) + 1/(k + rank_semantic(d))
 *   k = 60（原论文经验值，也是本处实测用的值）
 * ```
 *
 * 一个只在一路里靠前、在另一路缺席的文档，得分上限是 1/(k+1)；
 * 而两路都中等靠前的文档能拿到两倍——这正是「两种判据都认为相关」
 * 应得的奖励。无需归一化、无需调参，也不会因为某一路分数尺度突变而失稳。
 *
 * @module dsh-math-calculator/features/semantic/fusion
 */

import { embed } from './runtime.js'
import { loadVectorTable, topKSimilar } from './vectors.js'

/** RRF 常数（k=60。越小则「一路第一名」优势越大）。 */
export const RRF_K = 60

/** 融合后的命中。 */
export interface FusedHit {
  /** 公式 id */
  id: string
  /** 融合分数（RRF 值；若只有字面则退化成分数倒数名次） */
  score: number
  /** 字面名次（从 1 起；未命中为 null） */
  literalRank: number | null
  /** 语义名次（从 1 起；未命中为 null） */
  semanticRank: number | null
}

/** 融合结论。 */
export interface FusionOutcome {
  /** 融合后的命中（降序） */
  hits: FusedHit[]
  /** 语义这一路是否真的参与了 */
  semanticUsed: boolean
  /** 语义未参与的原因（供 notice 一行说明；参与时为 null） */
  semanticSkipReason: string | null
}

/**
 * 把两路检索结果按 RRF 融合。
 *
 * @param literalIds - 字面检索的 id 列表（已按相关度降序）
 * @param semanticIds - 语义检索的 id 列表（已按相似度降序）
 * @param limit - 最终取多少条
 * @returns 融合后的命中（降序）
 */
export function rrfFuse(literalIds: string[], semanticIds: string[], limit: number): FusedHit[] {
  const literalRank = new Map<string, number>()
  literalIds.forEach((id, index) => {
    if (!literalRank.has(id)) literalRank.set(id, index + 1)
  })
  const semanticRank = new Map<string, number>()
  semanticIds.forEach((id, index) => {
    if (!semanticRank.has(id)) semanticRank.set(id, index + 1)
  })
  const allIds = new Set<string>([...literalIds, ...semanticIds])
  const fused: FusedHit[] = []
  for (const id of allIds) {
    const lr = literalRank.get(id) ?? null
    const sr = semanticRank.get(id) ?? null
    let score = 0
    if (lr !== null) score += 1 / (RRF_K + lr)
    if (sr !== null) score += 1 / (RRF_K + sr)
    fused.push({ id, score, literalRank: lr, semanticRank: sr });
  }
  /**
   * 排序稳定性：分数相同时按字面名次、再按语义名次——
   * 语义名次单独靠前的条目不会被随机打乱（同一输入必须同一输出）。
   */
  fused.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const la = a.literalRank ?? Number.MAX_SAFE_INTEGER
    const lb = b.literalRank ?? Number.MAX_SAFE_INTEGER
    if (la !== lb) return la - lb
    const sa = a.semanticRank ?? Number.MAX_SAFE_INTEGER
    const sb = b.semanticRank ?? Number.MAX_SAFE_INTEGER
    return sa - sb
  });
  return fused.slice(0, Math.max(0, limit))
}

/**
 * 语义那一路：编码查询并取 top-K。
 *
 * @param query - 查询原文
 * @param topK - 取前多少名
 * @returns 命中的 [id, 相似度]；不可用时返回 null 并给出原因
 */
async function semanticTopK(query: string, topK: number): Promise<{ hits: Array<[string, number]> | null; reason: string | null }> {
  const table = loadVectorTable()
  if (table === null) return { hits: null, reason: '向量文件不可用' }
  const vectors = await embed([query])
  if (vectors === null || vectors.length === 0 || vectors[0] === undefined) {
    return { hits: null, reason: '语义模型未就绪' }
  }
  /**
   * 维度校验：向量文件与模型版本不符时，点积会算出无意义的数；
   * 直接判不可用，比让它返回一堆乱序结果安全。
   */
  if (vectors[0].length !== table.dims) {
    return { hits: null, reason: '向量维度不符（' + String(vectors[0].length) + ' vs ' + String(table.dims) + '）' };
  }
  return { hits: topKSimilar(table, vectors[0], topK), reason: null };
}

/**
 * 融合检索：字面 top-K + 语义 top-K → RRF。
 *
 * @param literalHits - 字面检索结果（已降序，含 id）
 * @param query - 查询原文（给语义那一路编码用）
 * @param limit - 最终取多少条
 * @returns 融合结论
 */
export async function fuseWithSemantics(
  literalHits: Array<{ id: string }>,
  query: string,
  limit: number,
): Promise<FusionOutcome> {
  /**
   * 两路各取 K 而不是各取 limit：
   * RRF 需要「另一路靠前但本路没那么靠前」的候选才有意义。
   * 取 limit 会让融合退化成「两路各自前 8 名做集合合并」，
   * 实测这样会漏掉那些在本路排 12 名但两路都在场的条目。
   */
  const K = Math.max(limit * 3, 30);
  const literalIds = literalHits.map((h) => h.id).slice(0, K);
  const semantic = await semanticTopK(query, K);
  if (semantic.hits === null) {
    /**
     * 语义不可用：只用字面，**保留原有相对顺序**（不重排）。
     *
     * ⚠ 必须截到 `limit`：上面两路各取了 K=`max(limit*3,30)` 条，
     * 这里若直接返回 K 条，调用方会拿到比 `limit` 多得多的结果
     * （实测 `limit=8` 时「电阻电容充电要多久」返回 30 条）。
     * 语义那一支由 `rrfFuse` 内部 `slice(0, limit)` 收口，
     * 这条降级分支要自己截。
     */
    return {
      hits: literalIds
        .slice(0, Math.max(0, limit))
        .map((id, index) => ({ id, score: 1 / (RRF_K + index + 1), literalRank: index + 1, semanticRank: null })),
      semanticUsed: false,
      semanticSkipReason: semantic.reason,
    };
  }
  const semanticIds = semantic.hits.map(([id]) => id);
  return {
    hits: rrfFuse(literalIds, semanticIds, limit),
    semanticUsed: true,
    semanticSkipReason: null,
  };
}
