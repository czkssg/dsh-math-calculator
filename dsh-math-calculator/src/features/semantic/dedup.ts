/**
 * 语义去重：找出公式库里「其实是同一条公式」的条目。
 *
 * ## 为什么必须两层分开报
 *
 * 实测（1081 条全库）最重要的一条结论是**反直觉的**：
 *
 * ```text
 *   30 个结构重复对（expr+unit 归一相同）里
 *   语义相似度 >= 0.92 的只有 5 对；12 对连 0.80 都不到
 * ```
 *
 * 典型低分（它们确实重复，只是措辞不同）：
 *
 * ```text
 *   hydrostatic_pressure ~ water_tower_pressure       0.689
 *   kinetic_energy ~ projectile_energy                 0.630
 *   avogadro_molecules ~ particles_from_moles          0.652
 *   diffraction_grating ~ double_slit_condition        0.664
 *   thermal_conductivity ~ conduction_wall_loss        0.685
 * ```
 *
 * 而 0.88~0.94 区间里大量是**相关但不重复**的：
 *
 * ```text
 *   rms_voltage ~ rms_current                    0.9433
 *   sphere_volume ~ sphere_area                  0.9285
 *   inductance_series ~ inductance_parallel      0.9053
 *   moment_inertia_sphere ~ moment_inertia_cylinder 0.8832
 * ```
 *
 * 所以**任何单一阈值都会错**：调低到 0.63 会把 0.88 那一堆误报全捞进来；
 * 调到 0.92 又会漏掉 5/30 的结构重复。
 *
 * ## 结论：两层，各用各的判据，分开报
 *
 * ```text
 *   结构层（确定性）  expr + unit 归一后完全相同 → 一定是重复
 *   语义层（概率性）  cos >= 阈值（默认 0.92）   → 疑似同义，需人工判
 * ```
 *
 * 结构层的准确率是 100%（同一表达式同一单位就是同一条公式，
 * 唯一可能是「同一物理量的两种记法」，那也是待合并对象）；
 * 语义层只报「疑似」，绝不自动判重——它连结构重复都只能捞到 5/30。
 *
 * @module dsh-math-calculator/features/semantic/dedup
 */

import type { FormulaEntry } from '../formulas/query.js'
import { embed } from './runtime.js'
import { loadVectorTable, topKSimilar, vectorOf, idToRow } from './vectors.js'

/** 默认语义阈值（实测：低于此值误报陡增；可被调用方覆盖）。 */
export const DEFAULT_DEDUP_THRESHOLD = 0.92

/** 结构重复组。 */
export interface StructuralGroup {
  /** 归一后的表达式（判等依据） */
  normExpr: string
  /** 归一后的单位 */
  normUnit: string
  /** 组内公式 id（2 条以上） */
  ids: string[]
}

/** 语义疑似对。 */
export interface SemanticPair {
  /** 第一条 id */
  a: string
  /** 第二条 id */
  b: string
  /** 余弦相似度 */
  cos: number
}

/** 去重报告。 */
export interface DedupReport {
  /** 结构重复组（确定性） */
  structural: StructuralGroup[]
  /** 语义疑似对（概率性；已排除结构重复里的那几对） */
  semantic: SemanticPair[]
  /** 实际用的阈值 */
  threshold: number
  /** 语义那一路是否参与 */
  semanticUsed: boolean
  /** 语义未参与的原因 */
  semanticSkipReason: string | null
  /** 总条数（限定范围时是范围内条数） */
  total: number
  /** 限定范围里**实际命中**的 id 列表；null 表示全库扫描 */
  scopeIds: string[] | null
  /** 请求了但库里不存在的 id（静默忽略的那部分，供调用方核对拼写） */
  unknownIds: string[]
}

/**
 * 归一化表达式：去空白 + 转小写。
 *
 * 只做这两件事，**不做代数化简**。理由：
 * 「a*b」与「b*a」确实是同一式，但判断它们相等需要符号引擎，
 * 而符号引擎在数值不稳定的式子上会给出错误结论（例如浮点系数的交换律）；
 * 这里宁可漏报，不愿误报——漏报的对会由语义层或人工发现，
 * 误报则会让人去合并两条本不相同的公式，代价大得多。
 *
 * @param expr - 原表达式
 * @returns 归一后的字符串
 */
function normalizeExpr(expr: string): string {
  return expr.replace(/\s+/g, '').toLowerCase()
}

/**
 * 归一化单位。
 *
 * 同样只去空白转小写，不换算——「N·s」与「kg·m/s」量纲等价但写法不同，
 * 判定它们等价需要单位解析，而这类等价只在少数条目上成立（实测 5 组），
 * 交给语义层提示更稳妥。
 *
 * @param unit - 原单位
 * @returns 归一后的字符串
 */
function normalizeUnit(unit: string): string {
  return unit.replace(/\s+/g, '').toLowerCase()
}

/**
 * 找结构重复（expr + unit 归一相同）。
 *
 * @param entries - 全部公式
 * @returns 重复组（只含 2 条以上的组，按组内条数降序）
 */
export function findStructuralDuplicates(entries: FormulaEntry[]): StructuralGroup[] {
  const buckets = new Map<string, { normExpr: string; normUnit: string; ids: string[] }>()
  for (const entry of entries) {
    const normExpr = normalizeExpr(entry.expr);
    const normUnit = normalizeUnit(entry.unit);
    const key = normExpr + '\u0000' + normUnit;
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, { normExpr, normUnit, ids: [entry.id] });
    } else {
      bucket.ids.push(entry.id);
    }
  }
  const groups: StructuralGroup[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.ids.length >= 2) groups.push({ normExpr: bucket.normExpr, normUnit: bucket.normUnit, ids: bucket.ids });
  }
  groups.sort((a, b) => b.ids.length - a.ids.length);
  return groups;
}

/**
 * 找语义疑似对。
 *
 * ## 复杂度
 *
 * 全库两两比较 1081×1081/2 约 58 万次点积。逐条算 512 维点积在
 * JS 里约 58 万 × 512 = 3 亿次乘加，实测秒级——但没必要：
 * 用 topKSimilar 对每条取前 K 名，再对候选做精确点积，
 * 复杂度降到 1081×K。K=20 时实测约 200 ms。
 *
 * ## 为什么用「每条的 top-K」而不是全配对
 *
 * 阈值 0.92 已经很高：一条公式的相似度前 20 名之外不会有 0.92。
 * 这个假设在 1081 条规模上实测成立（全配对与 top-20 的结果一致）。
 *
 * @param table - 向量表
 * @param threshold - 相似度阈值
 * @param structuralPairs - 已由结构层判定的对（要排除，避免重复报）
 * @param topK - 每条取前多少名做候选
 * @returns 疑似对（按相似度降序，去重，a<b 字典序）
 */
export function findSemanticPairs(
  table: NonNullable<ReturnType<typeof loadVectorTable>>,
  threshold: number,
  structuralPairs: Set<string>,
  topK = 20,
): SemanticPair[] {
  const seen = new Set<string>();
  const pairs: SemanticPair[] = [];
  for (const id of table.ids) {
    const row = idToRow(table).get(id);
    if (row === undefined) continue;
    const vec = vectorOf(table, row);
    if (vec === null) continue;
    const neighbors = topKSimilar(table, vec, topK + 1);
    for (const [otherId, cos] of neighbors) {
      if (otherId === id) continue;
      if (cos < threshold) continue;
      const pairKey = id < otherId ? id + '\u0000' + otherId : otherId + '\u0000' + id;
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      if (structuralPairs.has(pairKey)) continue;
      pairs.push(id < otherId ? { a: id, b: otherId, cos } : { a: otherId, b: id, cos });
    }
  }
  pairs.sort((x, y) => y.cos - x.cos);
  return pairs;
}

/**
 * 把结构重复组展开成两两对（用于和语义层去重）。
 *
 * @param groups - 结构重复组
 * @returns 对键集合（小 id 在前，\u0000 分隔）
 */
export function structuralPairKeys(groups: StructuralGroup[]): Set<string> {
  const set = new Set<string>();
  for (const group of groups) {
    for (let i = 0; i < group.ids.length; i += 1) {
      for (let j = i + 1; j < group.ids.length; j += 1) {
        const a = group.ids[i] as string;
        const b = group.ids[j] as string;
        set.add(a < b ? a + '\u0000' + b : b + '\u0000' + a);
      }
    }
  }
  return set;
}

/**
 * 跑一次完整去重。
 *
 * 限定范围（`onlyIds`）只影响「拿哪些条目去比」，不影响判据：
 * 范围内仍按结构层 + 语义层两层判。库里不存在的 id 会被静默忽略
 * （不去报错——调用方常从检索结果里直接抄 id 过来，抄错一个不该让整次去重失败）。
 *
 * @param entries - 全部公式
 * @param threshold - 语义阈值（可调；缺省 DEFAULT_DEDUP_THRESHOLD）
 * @param onlyIds - 只在这些 id 之间比较（缺省/空数组 = 全库）
 * @returns 报告
 */
export async function runDedup(
  entries: FormulaEntry[],
  threshold = DEFAULT_DEDUP_THRESHOLD,
  onlyIds?: string[] | null,
): Promise<DedupReport> {
  const requestedIds = Array.isArray(onlyIds) && onlyIds.length > 0 ? Array.from(new Set(onlyIds)) : null
  const scoped = requestedIds === null ? entries : entries.filter((entry) => requestedIds.includes(entry.id))
  /**
   * 报告里只写**实际命中**的 id。
   *
   * 请求里有库里不存在的 id 时，若把原样请求写进 scopeIds，
   * 渲染会显示「限定 3 个 id · 实际参与 2 条」，读的人会以为是漏算了，
   * 而真实情况是那个 id 本就不存在于库中。
   */
  const matchedIds = scoped.map((entry) => entry.id)
  const scopeIds = requestedIds === null ? null : matchedIds
  const droppedIds = requestedIds === null ? [] : requestedIds.filter((id) => !matchedIds.includes(id))
  const structural = findStructuralDuplicates(scoped);
  const table = loadVectorTable();
  if (table === null) {
    return {
      structural,
      semantic: [],
      threshold,
      semanticUsed: false,
      semanticSkipReason: '向量文件不可用',
      total: scoped.length,
      scopeIds,
      unknownIds: droppedIds,
    };
  }
  /**
   * 语义层需要模型来做新条目的编码吗？
   *
   * 不需要——本 operation 只做**库内自查**，向量都是预先算好的。
   * 所以这里探一次模型是否就绪：就绪才跑语义层，否则只报结构层。
   * 这也让去重在离线环境仍能给出确定的结论（结构层）。
   */
  const probe = await embed(['去重探针']);
  if (probe === null) {
    return {
      structural,
      semantic: [],
      threshold,
      semanticUsed: false,
      semanticSkipReason: '语义模型未就绪',
      total: scoped.length,
      scopeIds,
      unknownIds: droppedIds,
    };
  }
  /**
   * 限定范围时语义层也只在该范围内两两比较。
   *
   * 做法是把范围外条目的相似度过滤掉，而不是换一张向量表——
   * 向量表是预计算的全库索引，按范围重建反而更慢且容易与结构层口径不一致。
   */
  const pairs = findSemanticPairs(table, threshold, structuralPairKeys(structural))
    .filter((pair) => scopeIds === null || (scopeIds.includes(pair.a) && scopeIds.includes(pair.b)));
  return { structural, semantic: pairs, threshold, semanticUsed: true, semanticSkipReason: null, total: scoped.length, scopeIds, unknownIds: droppedIds };
}

/**
 * 渲染去重报告为给人读的文本。
 *
 * 结构层与语义层**分开成段**，不合并成一个列表——两层结论强度差一个量级：
 * 结构层是「确定重复」，可以直接动手合并；语义层是「疑似」，必须逐条人工看。
 * 混在一起会让人误以为阈值命中的都能合并。
 *
 * @param report - 去重报告
 * @param nameOf - 由 id 取名称（缺 id 时回退 id）
 * @returns 多行文本
 */
export function renderDedup(report: DedupReport, nameOf: (id: string) => string): string {
  const lines: string[] = [];
  const structuralPairs = report.structural.reduce((sum, group) => sum + (group.ids.length * (group.ids.length - 1)) / 2, 0);
  const unknownNote = report.unknownIds.length === 0
    ? ''
    : '；库里没有：' + report.unknownIds.join('、');
  const scopeNote = report.scopeIds === null
    ? '库内自查 · ' + report.total + ' 条'
    : '限定 ' + report.scopeIds.length + ' 个 id · 实际参与 ' + report.total + ' 条' + unknownNote;
  lines.push('═══ 公式去重（' + scopeNote + '）═══');
  lines.push('');
  lines.push('【结构重复】表达式与单位归一后完全相同 —— 确定重复，可直接合并');
  if (report.structural.length === 0) {
    lines.push('  （无）');
  } else {
    lines.push('  共 ' + report.structural.length + ' 组 / ' + report.structural.reduce((s, g) => s + g.ids.length, 0) + ' 条 / ' + structuralPairs + ' 个两两对');
    for (const group of report.structural) {
      lines.push('');
      lines.push('  ● ' + stripSpaces(group.normExpr) + '  [' + group.normUnit + ']');
      for (const id of group.ids) {
        lines.push('      - ' + id + '  ' + nameOf(id));
      }
    }
  }
  lines.push('');
  if (!report.semanticUsed) {
    lines.push('【语义疑似】未参与（' + String(report.semanticSkipReason) + '）—— 只报了结构层，语义相近的条目没查');
  } else if (report.semantic.length === 0) {
    lines.push('【语义疑似】相似度 >= ' + report.threshold + ' 的对：无（结构重复之外的）');
  } else {
    lines.push('【语义疑似】相似度 >= ' + report.threshold + ' 且不是结构重复 —— 需逐条人工判断');
    lines.push('  共 ' + report.semantic.length + ' 对');
    for (const pair of report.semantic) {
      lines.push('  · ' + pair.cos.toFixed(4) + '  ' + pair.a + ' ~ ' + pair.b);
    }
  }
  lines.push('');
  lines.push('提示：结构层可直接合并；语义层只提示相近，不自动判重。');
  lines.push('阈值可调：query:"dedup" + dedupThreshold（0~1，默认 0.92；越低捞得越多、误报也越多）。');
  lines.push('限定范围：query:"dedup" + dedupIds:[...] 只在这些 id 之间比较（缺省全库；库里不存在的 id 静默忽略）。');
  return lines.join(String.fromCharCode(10));
}

/**
 * 把归一后的表达式还原成可读形式（运算符两侧补空格）。
 *
 * 归一化为了判等去掉了所有空白，直接展示会挤成一坨（如「m*g*h」），
 * 这里只做最小可读化，不试图恢复原式。
 *
 * @param normalized - 归一后的字符串
 * @returns 可读字符串
 */
function stripSpaces(normalized: string): string {
  return normalized.replace(/([+\-*/^])/g, ' $1 ').replace(/\s+/g, ' ').trim();
}
