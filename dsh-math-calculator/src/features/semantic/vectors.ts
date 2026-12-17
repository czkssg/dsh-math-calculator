/**
 * 公式向量文件（随包发布，与 formulas.json 顺序一一对应）。
 *
 * ## 为什么是自带二进制而不是首次运行现算
 *
 * 1081 条公式在 CPU 上编码约 43 秒（docs/公式扩展工作计划_2026-12-08.md 实测口径）。
 * 若每次安装后现算，首次检索要等 43 秒——用户会以为插件卡死。
 * 所以把向量预先算好、随 npm 包发布（gzip 后 1.07 MB）。
 *
 * ## 为什么不是 int8 量化
 *
 * 实测：int8 能把 2.13 MB 压到 0.53 MB，但逐分量最大偏差 0.435、
 * 平均 0.0628，检索 top10 重合率只有 53.3%——排序都会变，
 * 省下的 0.6 MB 换来一半结果不一样，不划算。定案 float32。
 *
 * ## 文件格式（小端）
 *
 * ```text
 *   偏移 0   magic      "FVEC"（4 字节）
 *   偏移 4   version    uint8   （当前 1）
 *   偏移 5   dims       uint32  （512）
 *   偏移 9   count      uint32  （1081）
 *   偏移 13  idBytes    uint32  （所有 id 的 utf8 字节总数）
 *   偏移 17  idLens     count × uint16（每个 id 的字节长度）
 *          ids         idBytes（utf8 拼接，不含分隔符）
 *          vectors     count × dims × float32（行主序，已 L2 归一）
 * ```
 *
 * 带 magic 与 version 是为了**文件与代码不同步时明确报错**，
 * 而不是把二进制当字符串读出一堆乱码再在别处崩。
 *
 * @module dsh-math-calculator/features/semantic/vectors
 */

import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 文件魔数。 */
const MAGIC = 'FVEC'

/** 支持的格式版本。 */
const FORMAT_VERSION = 1

/** 解析后的向量表。 */
export interface VectorTable {
  /** 公式 id（与文件内顺序一致） */
  ids: string[]
  /** 维度 */
  dims: number
  /** 条数 */
  count: number
  /** 扁平向量数据（count × dims，行主序，已归一） */
  data: Float32Array
}

/** 向量文件路径（与 formulas.json 同目录，随包发布）。 */
export function vectorFilePath(): string {
  /**
   * 三层向上：lib/features/semantic/ → lib/features/ → lib/ → <包根>，
   * 再进 src/data（与 dispatch.ts 的 dataDirectory 同口径：
   * 那里从 lib/ 出发只上一级）。少上一级会指到 lib/src/data。
   */
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'data', 'formula-vectors.bin.gz')
}

/** 缓存（同一进程只解压一次；解压后约 2.13 MB）。 */
let tableCache: VectorTable | null = null

/** 缓存读取失败的原因（避免每次检索都重试解压坏文件）。 */
let loadFailure: string | null = null

/**
 * 解析向量文件字节。
 *
 * @param raw - 解压后的原始字节
 * @returns 解析结果；格式不符时抛错（由 loadVectorTable 收敛）
 */
function parse(raw: Buffer): VectorTable {
  if (raw.length < 17) throw new Error('文件过短（' + String(raw.length) + ' 字节）')
  const magic = raw.toString('ascii', 0, 4)
  if (magic !== MAGIC) throw new Error('魔数不是 ' + MAGIC + '（实际 ' + magic + '）')
  const version = raw.readUInt8(4)
  if (version !== FORMAT_VERSION) throw new Error('格式版本 ' + String(version) + ' 与本代码支持的 ' + String(FORMAT_VERSION) + ' 不符')
  const dims = raw.readUInt32LE(5)
  const count = raw.readUInt32LE(9)
  const idBytes = raw.readUInt32LE(13)
  let offset = 17
  const idLens: number[] = []
  for (let i = 0; i < count; i += 1) {
    idLens.push(raw.readUInt16LE(offset))
    offset += 2
  }
  const ids: string[] = []
  let cursor = offset
  for (let i = 0; i < count; i += 1) {
    const len = idLens[i] ?? 0
    ids.push(raw.toString('utf8', cursor, cursor + len))
    cursor += len
  }
  offset += idBytes
  const expectedBytes = count * dims * 4
  const available = raw.length - offset
  if (available < expectedBytes) {
    throw new Error('向量区不足：需要 ' + String(expectedBytes) + ' 字节，实际 ' + String(available))
  }
  /**
   * 复制而不是直接 views：Buffer 可能与其它结构共享底层 ArrayBuffer，
   * 且这里要做字节序转换（文件是小端，运行平台 x64 也是小端，
   * 但 Float32Array 构造要求 offset 4 字节对齐，复制一次最稳）。
   */
  const data = new Float32Array(expectedBytes / 4)
  for (let i = 0; i < data.length; i += 1) {
    data[i] = raw.readFloatLE(offset + i * 4)
  }
  return { ids, dims, count, data }
}

/**
 * 读取向量表（带缓存）。
 *
 * @returns 向量表；文件缺失或损坏时返回 null（不抛，检索静默退回纯字面）
 */
export function loadVectorTable(): VectorTable | null {
  if (tableCache !== null) return tableCache
  if (loadFailure !== null) return null
  const path = vectorFilePath()
  if (!existsSync(path)) {
    loadFailure = '向量文件不存在：' + path
    return null
  }
  try {
    tableCache = parse(gunzipSync(readFileSync(path)))
    return tableCache
  } catch (error) {
    loadFailure = error instanceof Error ? error.message : String(error)
    return null
  }
}

/** 向量不可用的原因（用于 notice 文案）。 */
export function vectorLoadFailure(): string | null {
  return loadFailure
}

/**
 * 按 id 建立行号索引。
 *
 * 每次检索都现建一次 Map（1081 条，微秒级），
 * 避免为缓存再引一层状态——这是「宁可多算一次也不多存一份」的取舍。
 *
 * @param table - 向量表
 * @returns id → 行号
 */
export function idToRow(table: VectorTable): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = 0; i < table.ids.length; i += 1) {
    const id = table.ids[i]
    if (id !== undefined) map.set(id, i)
  }
  return map
}

/**
 * 取第 row 行的向量（返回视图，不复制）。
 *
 * @param table - 向量表
 * @param row - 行号
 * @returns 该行向量；行号越界返回 null
 */
export function vectorOf(table: VectorTable, row: number): Float32Array | null {
  if (row < 0 || row >= table.count) return null
  const start = row * table.dims
  return table.data.subarray(start, start + table.dims)
}

/**
 * 用查询向量对全库算余弦相似度并取 top-K。
 *
 * ## 为什么直接用点积
 *
 * 文件里的向量在写入前已做 L2 归一（编码时 normalize:true），
 * 查询向量同样归一（embed 里也是 normalize:true），
 * 归一之后点积**就是**余弦——省掉每次 1081 次开方。
 *
 * @param table - 向量表
 * @param query - 已归一的查询向量
 * @param topK - 取前多少名
 * @returns 按相似度降序的 [id, 相似度]；维度不符时返回空数组
 */
export function topKSimilar(table: VectorTable, query: Float32Array | number[], topK: number): Array<[string, number]> {
  const dims = table.dims
  if (query.length !== dims) return []
  const scored: Array<[string, number]> = []
  for (let row = 0; row < table.count; row += 1) {
    const start = row * dims
    let sum = 0
    for (let d = 0; d < dims; d += 1) {
      const q = query[d]
      const v = table.data[start + d]
      if (q === undefined || v === undefined) continue
      sum += q * v
    }
    const id = table.ids[row]
    if (id !== undefined) scored.push([id, sum]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, Math.max(0, topK))
}

/** 重置缓存（测试用）。 */
export function resetVectorCache(): void {
  tableCache = null
  loadFailure = null
}
