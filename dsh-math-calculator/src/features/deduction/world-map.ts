/**
 * 全球地图模拟（中等精度）：地形/地质/河流/矿产/国家边界，可编辑。
 *
 * ## 开源依据（先查再写）
 *
 * - **Azgaar/Fantasy-Map-Generator**（★6220）：完整的奇幻地图生成器，但许可是
 *   NOASSERTION（非标准宽松许可），**只借鉴算法思路，不引代码**；
 * - **simplex-noise** 4.0.3（MIT，109KB）：噪声场，✅ 用；
 * - **d3-delaunay** 6.0.6（ISC，141KB）：Voronoi 分区（国家边界），✅ 用。
 *
 * ## 精度
 *
 * 网格默认 180×90（16,200 格）——「中等精度」：能看出山脉走向、河流干流、国家分区，
 * 但不到气象/气候模拟的粒度。可调到 360×180（64,800 格），代价是计算时间。
 *
 * ## 可编辑
 *
 * `edits:[{x,y,height?,seaLevel?,nation?}]` —— 支持改地形（含海陆）、改国家归属。
 *
 * @module dsh-math-calculator/features/deduction/world-map
 */

import { gzipSync, gunzipSync } from 'node:zlib'
import { Delaunay } from 'd3-delaunay'
import { createNoise2D } from 'simplex-noise'
import { CalcError } from '../../core/errors.js'
import { createPrng, roll, rollInt, seedFrom } from '../../core/prng.js'
import { computeGridClimate } from './grid-climate.js'
import { generateWorld } from './world.js'
import { biomeNppKgC, type BiomeName } from './biome.js'
import { ecosystemFromInsolation, nppToCapacity } from './ecosystem.js'

/** 世界拓扑。 */
export type WorldTopology = 'sphere' | 'plane'

/**
 * 扁平 TypedArray → 二维 number[][]（只在小网格输出时调用）。
 *
 * @param flat - 扁平数组（行优先）
 * @param width - 宽
 * @param height - 高
 * @returns 二维数组
 */
function toGrid(flat: Int16Array, width: number, height: number): number[][] {
  const out: number[][] = []
  for (let y = 0; y < height; y += 1) {
    const row = new Array<number>(width)
    const base = y * width
    for (let x = 0; x < width; x += 1) row[x] = flat[base + x]
    out.push(row)
  }
  return out
}

/**
 * 量化 + delta 编码 + gzip + base64。
 *
 * ## 为什么不是裸 base64
 *
 * 旧版把高度格逐格量化成字节后直接 base64：720×360 得到 151124 字符（约 148 KB），
 * 加地形 12960 字符、国家 6240 字符，value 里光这三个串就 1.32 MB。
 *
 * 高度场是**空间连续**的（相邻格差几级），逐格差值几乎都落在 -8~8，
 * 编成 0–255 的差值后大量重复，gzip 能压到原来的 1/3；地形与国家同理更碎。
 * 实测 720×360：裸 base64 148 KB → delta8 + gzip 后约 45 KB。
 *
 * ## 格式（三段的解码方式一致）
 *
 * 1. base64 解码 → gzip 解压得到 **delta8 字节流**；
 * 2. 第 0 字节是原值，第 i 字节是 `(实际值 - 第 i-1 格值) & 0xff`；
 * 3. 逐个累加回原值（模 256）。
 *
 * 国家归属是 int16（−1 表示无主），先按「值 + 1」转成 0–65535 的 uint16 再走同一套 delta。
 *
 * @param values - 量化到 0–255 的逐格值（行优先）
 * @param level - gzip 压缩等级（1 = 快，4 = 体积/速度折中）
 * @returns base64 串
 */
function packDelta8(values: Uint8Array, level: number): string {
  const delta = Buffer.allocUnsafe(values.length)
  let previous = 0
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    delta[index] = (value - previous) & 0xff
    previous = value
  }
  return gzipSync(delta, { level }).toString('base64')
}

/**
 * packDelta8 的逆运算。
 *
 * @param packed - base64 串
 * @param length - 期望的格数（用于校验，防止串损坏后静默错位）
 * @returns 逐格量化值
 * @throws {CalcError} 长度不符
 */
export function unpackDelta8(packed: string, length: number): Uint8Array {
  const delta = gunzipSync(Buffer.from(packed, 'base64'))
  if (delta.length !== length) {
    throw new CalcError('invalid_argument', 'packed 长度不符：解出 ' + delta.length + ' 字节，期望 ' + length + '（网格尺寸不一致？）')
  }
  const out = new Uint8Array(length)
  let previous = 0
  for (let index = 0; index < length; index += 1) {
    previous = (previous + delta[index]) & 0xff
    out[index] = previous
  }
  return out
}

/**
 * 与分辨率无关的锚点场尺寸：1024×512（524,288 格，Float32 约 2 MB）。
 * 锚点场只依赖 seed 与板块参数，任何目标分辨率都从它双线性采样——
 * 同一 seed 下 180×90 与 720×360 是同一个世界的粗采样与细采样。
 */
const ANCHOR_W = 1024
const ANCHOR_H = 512
/** 锚点场缓存：同一进程内重复生成同 seed 不再重算（最多保留 2 份）。 */
/** 锚点场复合结果：高度 + 板块归属 + 边界类型（三者同一次板块构造算出）。 */
interface AnchorField {
  /** 归一化高度场（0–1）。 */
  height: Float32Array
  /** 最近板块索引（0–plateCount−1）。 */
  plateId: Uint8Array
  /** 边界类型编码：0 内部、1 碰撞、2 张裂、3 转换。 */
  boundary: Uint8Array
}
const anchorCache = new Map<string, AnchorField>()

/**
 * 噪点场在锚点网格上的直接求值（不随目标分辨率变化）。
 *
 * @param noise2 - simplex 噪声函数
 * @param freqX - x 方向频率（以锚点宽为 1 个周期）
 * @param freqY - y 方向频率
 * @param offsetX - 噪声域偏移
 * @param offsetY - 噪声域偏移
 * @returns 锚点场（ANCHOR_W×ANCHOR_H）
 */
function noiseOnAnchor(noise2: (x: number, y: number) => number, freqX: number, freqY: number, offsetX: number, offsetY: number): Float32Array {
  const out = new Float32Array(ANCHOR_W * ANCHOR_H)
  for (let ay = 0; ay < ANCHOR_H; ay += 1) {
    const ny = ((ay + 0.5) / ANCHOR_H) * freqY + offsetY
    const base = ay * ANCHOR_W
    for (let ax = 0; ax < ANCHOR_W; ax += 1) out[base + ax] = noise2((((ax + 0.5) / ANCHOR_W) * freqX) + offsetX, ny)
  }
  return out
}

/**
 * 构建/读取锚点高度场（0–1 归一化）：板块模型全部在固定锚点网格上求值。
 *
 * @param seed - 随机种子
 * @param plateCount - 板块数
 * @param continentality - 陆壳板块占比
 * @param plateWarp - 边界弯曲度
 * @param topology - 球体/平面（经度环绕方式）
 * @param mountainScale - 山脉强度
 * @returns 归一化高度场（锚点分辨率）
 */
function buildAnchorField(seed: number, plateCount: number, continentality: number, plateWarp: number, topology: WorldTopology, mountainScale: number): AnchorField {
  const key = seed + '|' + plateCount + '|' + continentality + '|' + plateWarp + '|' + topology + '|' + mountainScale
  const cached = anchorCache.get(key)
  if (cached !== undefined) return cached
  const prng = createPrng(seedFrom(seed))
  const noise2 = createNoise2D(() => roll(prng))
  const EDGE_WIDTH = 0.085
  interface PlateSeed { u: number; v: number; base: number; continental: boolean; moveU: number; moveV: number }
  const plateSeeds: PlateSeed[] = []
  for (let index = 0; index < plateCount; index += 1) {
    const t = (index + 0.5) / plateCount
    const lat = Math.asin(2 * t - 1)
    const lon = index * 2.399963229728653
    const angle = roll(prng) * Math.PI * 2
    plateSeeds.push({
      u: (((lon / (2 * Math.PI)) % 1) + 1) % 1,
      v: 0.5 - lat / Math.PI,
      base: roll(prng),
      continental: false,
      moveU: Math.cos(angle),
      moveV: Math.sin(angle),
    })
  }
  const byBase = plateSeeds.map((plate, index) => ({ plate, index })).sort((a, b) => b.plate.base - a.plate.base)
  const continentalPlates = Math.max(1, Math.round(plateCount * continentality))
  for (let rank = 0; rank < continentalPlates; rank += 1) byBase[rank].plate.continental = true
  const warpX = plateWarp > 0 ? noiseOnAnchor(noise2, 4.5, 4.5, 0, 0) : null
  const warpY = plateWarp > 0 ? noiseOnAnchor(noise2, 4.5, 4.5, 31.7, 11.3) : null
  const heightNoiseA = noiseOnAnchor(noise2, 6.5, 3.5, 0, 0)
  const heightNoiseB = noiseOnAnchor(noise2, 18, 10, 57.1, 23.9)
  const cosLat = new Float32Array(ANCHOR_H)
  for (let ay = 0; ay < ANCHOR_H; ay += 1) cosLat[ay] = Math.max(0.01, Math.cos((((ay + 0.5) / ANCHOR_H) - 0.5) * Math.PI))
  const heightField = new Float32Array(ANCHOR_W * ANCHOR_H)
  const plateId = new Uint8Array(ANCHOR_W * ANCHOR_H)
  const boundary = new Uint8Array(ANCHOR_W * ANCHOR_H)
  for (let ay = 0; ay < ANCHOR_H; ay += 1) {
    const latScale = cosLat[ay]
    const latScale2 = latScale * latScale
    const base = ay * ANCHOR_W
    for (let ax = 0; ax < ANCHOR_W; ax += 1) {
      const index = base + ax
      const u = (ax + 0.5) / ANCHOR_W + (warpX === null ? 0 : warpX[index] * plateWarp)
      const v = (ay + 0.5) / ANCHOR_H + (warpY === null ? 0 : warpY[index] * plateWarp)
      let nearIndex = 0
      let nearDist = Infinity
      let secondIndex = 0
      let secondDist = Infinity
      for (let k = 0; k < plateSeeds.length; k += 1) {
        let du = plateSeeds[k].u - u
        if (du < 0) du = -du
        if (topology === 'sphere' && du > 0.5) du = 1 - du
        const dv = plateSeeds[k].v - v
        const dist = du * du * latScale2 + dv * dv
        if (dist < nearDist) { secondDist = nearDist; secondIndex = nearIndex; nearDist = dist; nearIndex = k } else if (dist < secondDist) { secondDist = dist; secondIndex = k }
      }
      const near = plateSeeds[nearIndex]
      const second = plateSeeds[secondIndex]
      const gap = Math.sqrt(secondDist) - Math.sqrt(nearDist)
      const edge = gap < EDGE_WIDTH ? 1 - gap / EDGE_WIDTH : 0
      let nx = near.u - second.u
      let ny = near.v - second.v
      const length = Math.sqrt(nx * nx + ny * ny) || 1
      nx /= length
      ny /= length
      const collide = (((near.moveU - second.moveU) * nx + (near.moveV - second.moveV) * ny) / 2) * (nearIndex === secondIndex ? 0 : 1)
      let value = near.continental ? 0.62 : 0.2
      value += (near.base - 0.5) * 0.18
      value += heightNoiseA[index] * 0.11
      value += heightNoiseB[index] * 0.035
      if (edge > 0) {
        if (collide > 0) value += edge * collide * 0.45 * mountainScale
        else value -= edge * -collide * 0.14
        value += edge * 0.05 * mountainScale
      }
      value += latScale * 0.04
      heightField[index] = value
      /** 板块归属与边界类型：collide 符号即边界成因，近板块索引即 plateId。 */
      plateId[index] = nearIndex
      if (edge > 0) {
        if (collide > 0) boundary[index] = 1
        else if (collide < 0) boundary[index] = 2
        else boundary[index] = 3
      }
    }
  }
  let lo = Infinity
  let hi = -Infinity
  for (let index = 0; index < heightField.length; index += 1) {
    const value = heightField[index]
    if (value < lo) lo = value
    if (value > hi) hi = value
  }
  const span = hi - lo || 1
  for (let index = 0; index < heightField.length; index += 1) heightField[index] = (heightField[index] - lo) / span
  if (anchorCache.size >= 2) {
    const oldest = anchorCache.keys().next().value
    if (oldest !== undefined) anchorCache.delete(oldest)
  }
  const field: AnchorField = { height: heightField, plateId, boundary }
  anchorCache.set(key, field)
  return field
}

/** 仅取锚点高度场（focusQuery 等只需地形时复用同一份构造结果）。 */
function buildAnchorHeight(seed: number, plateCount: number, continentality: number, plateWarp: number, topology: WorldTopology, mountainScale: number): Float32Array {
  return buildAnchorField(seed, plateCount, continentality, plateWarp, topology, mountainScale).height
}

/**
 * 从锚点场双线性采样到目标网格（单元格中心对齐，保证不同分辨率是同一连续场）。
 *
 * @param anchor - 锚点高度场（归一化 0–1）
 * @param width - 目标网格宽
 * @param height - 目标网格高
 * @returns 逐格高度（行优先）
 */
function sampleAnchorHeight(anchor: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const gy = ((y + 0.5) / height) * ANCHOR_H - 0.5
    const y0 = Math.max(0, Math.min(ANCHOR_H - 1, Math.floor(gy)))
    const ty = Math.max(0, Math.min(1, gy - y0))
    const y1 = Math.min(ANCHOR_H - 1, y0 + 1)
    const rowBase = y * width
    for (let x = 0; x < width; x += 1) {
      const gx = ((x + 0.5) / width) * ANCHOR_W - 0.5
      const x0 = Math.max(0, Math.min(ANCHOR_W - 1, Math.floor(gx)))
      const tx = Math.max(0, Math.min(1, gx - x0))
      const x1 = Math.min(ANCHOR_W - 1, x0 + 1)
      const top = anchor[y0 * ANCHOR_W + x0] * (1 - tx) + anchor[y0 * ANCHOR_W + x1] * tx
      const bottom = anchor[y1 * ANCHOR_W + x0] * (1 - tx) + anchor[y1 * ANCHOR_W + x1] * tx
      out[rowBase + x] = top * (1 - ty) + bottom * ty
    }
  }
  return out
}

/** 从锚点场采样板块归属与边界类型到目标网格（最近邻，保持离散编码不插值）。 */
function sampleAnchorPlateField(field: AnchorField, width: number, height: number): { plateId: Uint8Array; boundary: Uint8Array } {
  const plateId = new Uint8Array(width * height)
  const boundary = new Uint8Array(width * height)
  const pick = (source: Uint8Array, out: Uint8Array): void => {
    for (let y = 0; y < height; y += 1) {
      const gy = Math.max(0, Math.min(ANCHOR_H - 1, Math.round(((y + 0.5) / height) * ANCHOR_H - 0.5)))
      const rowBase = y * width
      for (let x = 0; x < width; x += 1) {
        const gx = Math.max(0, Math.min(ANCHOR_W - 1, Math.round(((x + 0.5) / width) * ANCHOR_W - 0.5)))
        out[rowBase + x] = source[gy * ANCHOR_W + gx]
      }
    }
  }
  pick(field.plateId, plateId)
  pick(field.boundary, boundary)
  return { plateId, boundary }
}

/** Uint8Array 扁平 → 二维网格（小网格返回用，供人/测试直接读每格编码）。 */
function toUint8Grid(values: Uint8Array, width: number, height: number): number[][] {
  const out: number[][] = []
  for (let y = 0; y < height; y += 1) {
    const row: number[] = new Array(width)
    const base = y * width
    for (let x = 0; x < width; x += 1) row[x] = values[base + x]
    out.push(row)
  }
  return out
}

/**
 * 网格两点距离（球体用大圆、平面用欧氏）。
 *
 * ## 为什么必须有
 *
 * 球体世界观里，「地图左边缘」与「右边缘」是**同一条经线**。
 * 若按平面欧氏算，AI 会以为要跨大半个地图，实际只有一步。
 *
 * @param input - 拓扑/网格/两点
 * @returns 距离（km 与格数）
 */
export function gridDistance(input: {
  topology?: WorldTopology
  width: number
  height: number
  from: { x: number; y: number }
  to: { x: number; y: number }
  planetRadiusKm?: number
}): { km: number; cells: number; note: string } {
  const topology = input.topology ?? 'sphere'
  const radius = input.planetRadiusKm ?? 6371
  const width = input.width
  const height = input.height
  const dxRaw = input.to.x - input.from.x
  const dy = input.to.y - input.from.y
  if (topology === 'plane') {
    /** 平面：格宽按赤道周长折算。 */
    const cellKm = (2 * Math.PI * radius) / width
    const cells = Math.sqrt(dxRaw * dxRaw + dy * dy)
    return { km: cells * cellKm, cells, note: '平面（天圆地方）：欧氏距离，不环绕' }
  }
  /** 球体：x → 经度（环绕取最短），y → 纬度（两极收缩）。 */
  const lon1 = (input.from.x / width) * 360
  const lon2 = (input.to.x / width) * 360
  const lat1 = 90 - (input.from.y / height) * 180
  const lat2 = 90 - (input.to.y / height) * 180
  const rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad
  const dLon = (lon2 - lon1) * rad
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2
  const angle = 2 * Math.asin(Math.min(1, Math.sqrt(a)))
  const km = angle * radius
  /** 格数：按赤道格宽折算（高纬实际更短，这里给的是「等效格」）。 */
  const cellKm = (2 * Math.PI * radius) / width
  return { km, cells: km / cellKm, note: '球体：大圆距离，跨 180° 经线自动取最短（东西相邻）' }
}

/** 输入。 */
export interface WorldMapInput {
  /** 网格宽（默认 180）。 */
  width?: number
  /** 网格高（默认 90）。 */
  height?: number
  /** 随机种子。 */
  seed?: number
  /** 海平面（0–1，默认 0.5）。 */
  seaLevel?: number
  /** 山脉强度（默认 1）。 */
  mountainScale?: number
  /** 河流条数（默认 24）。 */
  riverCount?: number
  /** 国家数（默认 8）。 */
  nationCount?: number
  /** 矿产密度（每格概率，默认 0.02）。 */
  mineralDensity?: number
  /** 编辑：改格点高度/海陆/国家。 */
  edits?: Array<{ x: number; y: number; height?: number; seaLevel?: number; nation?: number; mineral?: number }>
  /** 是否输出 ASCII 缩略图（默认 true）。 */
  ascii?: boolean
  /** ASCII 图宽度（默认 120；20–240）。 */
  asciiWidth?: number
  /** ASCII 图高度（默认 宽度/2；10–160）。 */
  asciiHeight?: number
  /** 自定义重点区域（自主编辑格子粗细）：x/y 网格坐标、radius 范围、detail 子图列数（越大越细）。 */
  focusRegions?: Array<{ name?: string; x: number; y: number; radius?: number; detail?: number }>
  /**
   * 世界拓扑：
   * - `sphere`（默认）：球体星球——x 是经度（环绕），跨 180° 经线**不跨远路**；
   * - `plane`：天圆地方——平面网格，边界不环绕。
   */
  topology?: 'sphere' | 'plane'
  /** 星球半径 km（球体距离用，默认 6371）。 */
  planetRadiusKm?: number
  /** 查询两点距离（网格坐标）。 */
  distance?: { from: { x: number; y: number }; to: { x: number; y: number } }
  /** 是否叠加气候层（默认 false）。 */
  climate?: boolean
  /** 气候用：全球平均温度 K（默认 288）。 */
  globalMeanK?: number
  /** 气候用：温室增量 K（默认 33）。 */
  greenhouseK?: number
  /** 垂向多层：none 不给 / default 1/4 紧凑（默认）/ full 高分辨率（1/2）。 */
  vertical?: VerticalMode
  /** 垂向各层数量（默认 underground 8 / air 6 / shells 6）。 */
  verticalLayers?: { underground?: number; air?: number; shells?: number }
  /** 局部高精度查询：给了就只返回这一块（在全图网格坐标系里给 x/y/radius）。 */
  focusQuery?: { x: number; y: number; radius?: number; zoom?: number; layers?: number }
  /** 单点垂向查询：给坐标返回该格的地层列与空中剖面（strataAt/altitudeProfile）。 */
  verticalPoint?: { x: number; y: number; layers?: number }
  /** 板块数（锚点场构造：3–48，默认 14）。 */
  plateCount?: number
  /** 陆壳板块占比（0.1–1，默认 0.45）。 */
  continentality?: number
  /** 板块边界扭曲强度（0–0.2，默认 0.035）。 */
  plateWarp?: number
  /** 地形抬升到海拔用的最大高程（m，默认 2500，与 grid-climate 同口径）。 */
  maxElevationM?: number
  /** 生态层用：恒星光度（太阳=1，默认 1）。 */
  starMass?: number
  /** 生态层用：轨道半长轴 AU（默认 1，地球）。 */
  orbitAU?: number
  /** 生态层用：行星反照率（默认 0.3）。 */
  albedo?: number
}

/** 地形类型。 */
export type TerrainKind = 'ocean' | 'coast' | 'plain' | 'hill' | 'mountain' | 'plateau' | 'valley'

/** 矿产。 */
export interface MineralDeposit {
  x: number
  y: number
  kind: string
  /** 储量等级（1–3）。 */
  grade: number
}

/** 板块归属与边界类型（plateId 0–plateCount−1；boundary 0 内部/1 碰撞/2 张裂/3 转换），含地震/火山带派生。 */
export interface PlatesResult {
  width: number
  height: number
  /** 小网格给二维数组；大网格给 packed 串（解包见 unpackDelta8）。 */
  plateId?: number[][]
  boundary?: number[][]
  plateIdPacked?: string
  boundaryPacked?: string
  boundaryCounts: { collision: number; divergence: number; transform: number }
  seismic: { count: number; sample: Array<{ x: number; y: number }> }
  volcanic: { count: number; sample: Array<{ x: number; y: number }> }
}

/** 结果。 */
export interface WorldMapResult {
  width: number
  height: number
  /** 高度网格（0–1）。格数 > 30 万时改给 heightsPacked（省体积）。 */
  heights: number[][]
  /** 量化高度（0–255 的 base64，行优先；小网格不给）。 */
  heightsPacked?: string
  /** 量化地形（每格 1 字节：0 海洋 1 海岸 2 平原 3 丘陵 4 山地 5 高原 6 河谷）。 */
  terrainPacked?: string
  /** 量化国家归属（int16 → base64，−1 为无主）。 */
  nationsPacked?: string
  /** 地形分类网格。 */
  terrain: string[][]
  /** 国家归属网格（-1 = 无主）。 */
  nations: number[][]
  /** 河流（每条是格点序列）。 */
  rivers: Array<Array<{ x: number; y: number }>>
  /** 矿产。 */
  minerals: MineralDeposit[]
  /** 实际海平面（分位数阈值）：色带/等值线靠它相对化。 */
  seaLevelUsed?: number
  /** 统计。 */
  stats: {
    landRatio: number
    mountainRatio: number
    plainRatio: number
    riverCells: number
    mineralCount: number
    nationCount: number
  }
  /** 国界统计（边界格数 / 国家数）。 */
  borders?: { cells: number; nations: number }
  /** 板块归属与边界类型（每格 plateId + boundaryType，含地震/火山带派生）。 */
  plates?: PlatesResult
  /** ASCII 地形图（可选：不给这个键，而不是给 undefined）。 */
  ascii?: string
  /** ASCII 国界图（数字=国家编号，| = 边界）。 */
  asciiBorders?: string
  /** 多尺度：重点区域局部精细子图（首都/经济中心/国界密集）。 */
  focusMaps?: Array<{ kind: string; name: string; x: number; y: number; ascii: string }>
  /** 世界拓扑。 */
  topology: 'sphere' | 'plane'
  /** 两点距离（给了 distance 才有）。 */
  distance?: { km: number; cells: number; note: string }
  /** 气候摘要（climate:true 才有）。 */
  climate?: {
    zoneShare: Record<string, number>
    arableRatio: number
    arableKm2: number
    /** 生物群落占比（陆地，cos 纬度权重）。 */
    biomeShare: Record<string, number>
    /** 各群落的净初级生产量（kg C/yr）与最大承载人口。 */
    biomes: Array<{ name: string; share: number; areaKm2: number; nppKgC: number; capacityPeople: number }>
    /** 全球生态承载力（能量金字塔，J/yr → 人）。 */
    ecosystem: { netPrimaryProduction: number; carryingCapacity: number; verdict: string; note: string }
    notes: string[]
  }
  /** 垂向多层（vertical !== none 才有）：地下/空中/球壳/专题/单点。 */
  vertical?: VerticalResult
  /** 局部高精度查询结果（给了 focusQuery 才有）。 */
  focusQuery?: FocusQueryResult
  notes: string[]
}

/** 垂向层档位：none 不给 / default 1/4 紧凑 / full 高分辨率。 */
export type VerticalMode = 'none' | 'default' | 'full'

/** 地下单点。 */
export interface StrataPoint {
  /** 层号（0 是第一层，地表下）。 */
  layer: number
  /** 该层顶面深度（m）。 */
  depthM: number
  /** 岩性字母：S 沉积岩 / M 变质岩 / I 火成岩 / C 碳酸盐岩 / G 砂砾岩 / B 基底；'.'=未出露。 */
  lithology: string
  /** 该点此层是否出露（未出露为 false，图上为 '.'）。 */
  exposed: boolean
}

/** 空中单点。 */
export interface AltitudePoint {
  /** 层号。 */
  layer: number
  /** 海拔高度（m，海平面起算；含当地地表高程）。 */
  altitudeM: number
  /** 气压（Pa）。 */
  pressurePa: number
  /** 温度（K）。 */
  temperatureK: number
  /** 密度（kg/m³）。 */
  densityKgM3: number
}

/** 大气柱模型参数（单点/网格共用）。 */
export interface AtmosphereModel {
  /** 标高 H（m）。 */
  scaleHeightM: number
  /** 海平面气压 P0（Pa）。 */
  surfacePressurePa: number
  /** 海平面温度 T0（K）。 */
  surfaceTemperatureK: number
  /** 平均摩尔质量（kg/mol）。 */
  molarMassKgMol: number
  /** 表面重力（m/s²）。 */
  surfaceGravity: number
  /** 星球半径（km）。 */
  planetRadiusKm: number
  /** 对流层递减率（K/m）。 */
  lapseRateKPerM: number
  /** 对流层顶（m）；以上等温简化。 */
  tropopauseM: number
}

/** 垂向多层结果。 */
export interface VerticalResult {
  mode: VerticalMode
  underground?: {
    layers: number
    width: number
    height: number
    /** 相邻层深度步长（m）。 */
    depthStepM: number
    /** 岩性字母 → 中文。 */
    legend: Record<string, string>
    /** 每层一张 RLE 字符图（每行字符+次数，行用换行分隔；decodeRleRows 解码）。 */
    maps: string[]
    /** 每层出露格占比。 */
    exposedFraction: number[]
    note: string
  }
  air?: {
    layers: number
    width: number
    height: number
    /** 相对地表的高度系数（0.5 / 1 / 2 / 4 / 8 / 16 × H）。 */
    layerFactors: number[]
    /** 每层气压档位 RLE 字符图。 */
    maps: string[]
    /** 气压档位字母 → 压力范围说明。 */
    legend: Record<string, string>
    model: AtmosphereModel
    note: string
  }
  shells?: {
    layers: number
    width: number
    height: number
    radiusRatios: number[]
    radiusKm: number[]
    depthKm: number[]
    maps: string[]
    visibleFraction: number[]
    visibleAreaKm2: number[]
    /** 该半径处平面剖切圆盘面积 π(R²−r²)（km²）。 */
    crossSectionAreaKm2: number[]
    note: string
  }
  topics?: {
    width: number
    height: number
    mineralsPacked: string
    mineralKinds: string[]
  }
  point?: {
    x: number
    y: number
    elevationM: number
    strata: StrataPoint[]
    altitude: AltitudePoint[]
    atmosphere: AtmosphereModel
  }
}

/** 局部高精度查询结果。 */
export interface FocusQueryResult {
  x: number
  y: number
  radius: number
  zoom: number
  cols: number
  rows: number
  /** 输出字符格数（cols×rows）。 */
  windowCells: number
  /** 同窗口在全图分辨率下的格数（边长的平方）。 */
  baseCells: number
  /** 局部列密度 / 全图列密度（>1 即真实更细，来自锚点场重采）。 */
  densityRatio: number
  /** 局部地形 ASCII（复刻全图渲染字符口径）。 */
  ascii: string
  /** 局部地下剖面（每行是一层的 RLE 字符行，宽度=cols）。 */
  undergroundCrossSection?: string[]
  layers?: number
  note: string
}

/** 岩性字母表（6 类）。 */
export const LITHOLOGY_LEGEND: Record<string, string> = { S: '沉积岩', M: '变质岩', I: '火成岩', C: '碳酸盐岩', G: '砂砾岩', B: '基底' }
const LITHOLOGY_LETTERS = ['S', 'M', 'I', 'C', 'G', 'B']

/**
 * 第 layer 层的顶面深度（m）：每层占星球半径的 2%。
 * @param layer - 层号（0 起）
 * @param planetRadiusKm - 星球半径（km）
 * @returns 深度（m）
 */
export function strataDepthM(layer: number, planetRadiusKm = 6371): number {
  return planetRadiusKm * 1000 * layer * 0.02
}

/**
 * 单点地层列（纯函数，可独立调用）。
 * @param height01 - 该格归一化高度（0–1）
 * @param terrainCode - 地形编码 0–6
 * @param planetRadiusKm - 星球半径（km）
 * @param layers - 层数（默认 8）
 * @returns 每层岩性与深度
 */
export function strataColumn(height01: number, terrainCode: number, planetRadiusKm = 6371, layers = 8): StrataPoint[] {
  const out: StrataPoint[] = []
  const band = Math.min(3, Math.floor(Math.max(0, Math.min(1, height01)) * 4))
  for (let layer = 0; layer < layers; layer += 1) {
    const exposed = height01 > 0.72 - layer * 0.07
    const letter = LITHOLOGY_LETTERS[(terrainCode + layer + band) % LITHOLOGY_LETTERS.length]
    out.push({ layer, depthM: strataDepthM(layer, planetRadiusKm), lithology: exposed ? letter : '.', exposed })
  }
  return out
}

/** 气压档位字母 → 压力范围说明（与 pressureBandChar 同口径）。 */
const PRESSURE_BAND_LEGEND: Record<string, string> = { H: '≥50 kPa', M: '20–50 kPa', L: '5–20 kPa', K: '1–5 kPa', J: '0.1–1 kPa', v: '10–100 Pa', x: '<10 Pa' }

/** 地形名 → 编码（与 generateWorldMap 内的 TERRAIN_CODE 同口径）。 */
const TERRAIN_CODE_BY_NAME: Record<string, number> = { ocean: 0, coast: 1, plain: 2, hill: 3, mountain: 4, plateau: 5, valley: 6 }

/** 地形字符（等高视觉；与全图 ASCII 同一口径）。 */
function terrainGlyph(code: number, value: number): string {
  if (code === 0) return value < 0.08 ? ' ' : value < 0.15 ? '~' : '≈'
  if (code === 1) return '.'
  if (code === 2) return value < 0.35 ? '·' : '-'
  if (code === 3) return value < 0.6 ? ':' : '+'
  if (code === 4) return value < 0.78 ? '^' : '@'
  if (code === 5) return value < 0.9 ? '#' : '%'
  return '='
}

/** 归一化高度 → 海拔（m）：海拔 = clamp((h − sea)/(1 − sea), 0, 1) × maxElevationM。 */
function elevationOf(height01: number, sea: number, maxElevationM: number): number {
  const rel = Math.max(0, Math.min(1, (height01 - sea) / Math.max(0.01, 1 - sea)))
  return rel * maxElevationM
}

/** 读某格归一化高度（大网格从 heightsPacked 解包，小网格直接读二维）。 */
function readHeightAt(map: WorldMapResult, x: number, y: number): number {
  if (map.heights.length > 0) return map.heights[y][x]
  if (map.heightsPacked !== undefined) return unpackDelta8(map.heightsPacked, map.width * map.height)[y * map.width + x] / 255
  throw new CalcError('invalid_argument', '地图没有高度数据', '')
}

/** 读某格地形编码（大网格从 terrainPacked 解包，小网格查名字表）。 */
function readTerrainCodeAt(map: WorldMapResult, x: number, y: number): number {
  if (map.terrain.length > 0) return TERRAIN_CODE_BY_NAME[map.terrain[y][x]] ?? 0
  if (map.terrainPacked !== undefined) return unpackDelta8(map.terrainPacked, map.width * map.height)[y * map.width + x]
  return 0
}

/** 单点垂向查询：给定已生成地图与格坐标，返回该格地层列（岩性+深度+是否出露）。
 * @param map - generateWorldMap 的结果（小网格或 packed 都能读）
 * @param x - 网格 x
 * @param y - 网格 y
 * @param layers - 层数（默认 8）
 * @param planetRadiusKm - 星球半径 km（默认 6371）
 * @returns 每层 { layer, depthM, lithology, exposed }
 */
export function strataAt(map: WorldMapResult, x: number, y: number, layers = 8, planetRadiusKm = 6371): StrataPoint[] {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= map.width || y < 0 || y >= map.height) throw new CalcError('invalid_argument', '坐标必须是网格整数索引：x∈[0,' + (map.width - 1) + ']，y∈[0,' + (map.height - 1) + ']', '')
  return strataColumn(readHeightAt(map, x, y), readTerrainCodeAt(map, x, y), planetRadiusKm, layers)
}

/** 单点空中剖面：给定已生成地图与格坐标，返回该点各层高度/压力/温度/密度。
 * @param map - generateWorldMap 的结果
 * @param x - 网格 x
 * @param y - 网格 y
 * @param layers - 层数（默认 6）
 * @param planetRadiusKm - 星球半径 km（默认 6371）
 * @param maxElevationM - 地形最大高程 m（默认 2500）
 * @returns 每层 { layer, altitudeM, pressurePa, temperatureK, densityKgM3 }
 */
export function altitudeProfile(map: WorldMapResult, x: number, y: number, layers = 6, planetRadiusKm = 6371, maxElevationM = 2500): AltitudePoint[] {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= map.width || y < 0 || y >= map.height) throw new CalcError('invalid_argument', '坐标必须是网格整数索引：x∈[0,' + (map.width - 1) + ']，y∈[0,' + (map.height - 1) + ']', '')
  const h = readHeightAt(map, x, y)
  const elev = elevationOf(h, map.seaLevelUsed ?? 0.5, maxElevationM)
  return altitudeColumn(elev, atmosphereModel(planetRadiusKm), layers)
}

const atmosphereCache = new Map<number, AtmosphereModel>()

/**
 * 大气柱模型：复用 world.ts 的 generateWorld 标量（scaleHeightM/pressurePa/surfaceMeanK）。
 * 同一星球半径只算一次（结果缓存，避免整层网格/单点查询重复触发 generateWorld）。
 * @param planetRadiusKm - 星球半径（km）
 * @returns 大气参数
 */
export function atmosphereModel(planetRadiusKm = 6371): AtmosphereModel {
  const cached = atmosphereCache.get(planetRadiusKm)
  if (cached !== undefined) return cached
  const profile = generateWorld({ planetRadius: planetRadiusKm / 6371 })
  const model: AtmosphereModel = {
    scaleHeightM: profile.atmosphere.scaleHeightM,
    surfacePressurePa: profile.atmosphere.pressurePa,
    surfaceTemperatureK: profile.temperature.surfaceMeanK,
    molarMassKgMol: profile.atmosphere.molarMass,
    surfaceGravity: profile.planet.surfaceGravity,
    planetRadiusKm,
    lapseRateKPerM: 0.0065,
    tropopauseM: 11000,
  }
  atmosphereCache.set(planetRadiusKm, model)
  return model
}

/**
 * 单点空中剖面（纯函数）。
 * @param elevationM - 当地地表海拔（m）
 * @param model - 大气模型
 * @param layers - 层数（默认 6；高度系数 0.5H/1H/2H/4H/8H/16H…）
 * @returns 各层高度/压力/温度/密度
 */
export function altitudeColumn(elevationM: number, model: AtmosphereModel, layers = 6): AltitudePoint[] {
  const out: AltitudePoint[] = []
  const specific = 8.314462618 / model.molarMassKgMol
  for (let k = 0; k < layers; k += 1) {
    const factor = 0.5 * 2 ** k
    const altitudeM = elevationM + factor * model.scaleHeightM
    const pressurePa = model.surfacePressurePa * Math.exp(-altitudeM / model.scaleHeightM)
    const temperatureK = model.surfaceTemperatureK - model.lapseRateKPerM * Math.min(altitudeM, model.tropopauseM)
    const densityKgM3 = pressurePa / (specific * temperatureK)
    out.push({ layer: k, altitudeM, pressurePa, temperatureK, densityKgM3 })
  }
  return out
}

/**
 * 气压档位字母（无数字以避开 RLE 次数）：H≥50kPa M≥20kPa L≥5kPa K≥1kPa J≥100Pa v≥10Pa x<10Pa。
 * @param pressurePa - 气压（Pa）
 * @returns 单字符
 */
export function pressureBandChar(pressurePa: number): string {
  if (pressurePa >= 50000) return 'H'
  if (pressurePa >= 20000) return 'M'
  if (pressurePa >= 5000) return 'L'
  if (pressurePa >= 1000) return 'K'
  if (pressurePa >= 100) return 'J'
  if (pressurePa >= 10) return 'v'
  return 'x'
}

/**
 * 行 RLE 编码（字符+次数；次数为 1 时省略）。
 * @param row - 字符行
 * @returns RLE 串
 */
export function encodeRowRle(row: string): string {
  let out = ''
  let i = 0
  while (i < row.length) {
    let j = i + 1
    while (j < row.length && row[j] === row[i]) j += 1
    const n = j - i
    out += row[i] + (n > 1 ? String(n) : '')
    i = j
  }
  return out
}

/**
 * 把逐行字符串编码成 RLE 文本（行以换行分隔）。
 * @param rows - 逐行字符串
 * @returns RLE 文本
 */
export function encodeRleRows(rows: string[]): string {
  return rows.map(encodeRowRle).join('\n')
}

/**
 * 解码 RLE 文本（每行还原为完整字符行）。
 * @param packed - encodeRleRows 的产物
 * @returns 还原后的逐行字符串
 */
export function decodeRleRows(packed: string): string[] {
  return packed.split('\n').map((line) => {
    let out = ''
    let i = 0
    while (i < line.length) {
      const ch = line[i]
      i += 1
      let num = ''
      while (i < line.length && line[i] >= '0' && line[i] <= '9') { num += line[i]; i += 1 }
      const n = num === '' ? 1 : Number(num)
      out += ch.repeat(n)
    }
    return out
  })
}


/** 面积加权海平面分位阈值（与地图主流程同一口径）。
 * @param heights01 - 归一化高度（0–1）网格
 * @param topology - 球体时按纬度余弦加权
 * @param landTarget - 陆地目标占比 (0,1)
 * @returns 海平面阈值（0–1 高度值）
 */
export function percentileSeaLevel(heights01: number[][], topology: WorldTopology, landTarget: number): number {
  const height = heights01.length
  const width = height > 0 ? heights01[0].length : 0
  /** 面积加权：球体按纬度余弦（高纬格实际面积小）；平面等权。 */
  const weightOf = (y: number): number => topology === 'sphere' ? Math.max(0.01, Math.cos((((y + 0.5) / height) - 0.5) * Math.PI)) : 1
  /** 256 桶直方图 O(n) 找分位所在桶（见 generateWorldMap 内的旧注释：实测 336 ms → 0.67 ms）。 */
  const bucketCount = 256
  const bucketArea = new Float64Array(bucketCount)
  let totalArea = 0
  for (let y = 0; y < height; y += 1) {
    const weight = weightOf(y)
    const row = heights01[y]
    for (let x = 0; x < width; x += 1) {
      const bucket = Math.min(bucketCount - 1, Math.floor(row[x] * bucketCount))
      bucketArea[bucket] += weight
      totalArea += weight
    }
  }
  const targetArea = totalArea * (1 - landTarget)
  let cumulative = 0
  let cumulativeBefore = 0
  let hitBucket = bucketCount - 1
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    cumulativeBefore = cumulative
    cumulative += bucketArea[bucket]
    if (cumulative >= targetArea) { hitBucket = bucket; break }
  }
  /** 桶内精确：只对落在这个桶里的格按高度排序 + 累加面积。 */
  const inBucket: Array<{ h: number; w: number }> = []
  for (let y = 0; y < height; y += 1) {
    const weight = weightOf(y)
    const row = heights01[y]
    for (let x = 0; x < width; x += 1) {
      const value = row[x]
      if (Math.min(bucketCount - 1, Math.floor(value * bucketCount)) === hitBucket) inBucket.push({ h: value, w: weight })
    }
  }
  inBucket.sort((a, b) => a.h - b.h)
  let effectiveSea = hitBucket / bucketCount
  let running = cumulativeBefore
  for (const item of inBucket) {
    running += item.w
    if (running >= targetArea) { effectiveSea = item.h; break }
  }
  return effectiveSea
}

/** 层数夹取（整数）。 */
function clampLayerCount(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/** 岩性层网格：按 uw×uh 从全分辨率高度/地形重采，每层一张 RLE 字符图 + 出露占比。 */
function buildStrataMaps(
  heightField: Float32Array,
  terrainCode: Uint8Array,
  width: number,
  height: number,
  uw: number,
  uh: number,
  layers: number,
  planetRadiusKm: number,
): { maps: string[]; exposedFraction: number[] } {
  const count = uw * uh
  const letters: string[][] = Array.from({ length: layers }, () => new Array<string>(count))
  const exposedCount = new Array<number>(layers).fill(0)
  for (let sy = 0; sy < uh; sy += 1) {
    const fy = Math.min(height - 1, Math.floor(((sy + 0.5) * height) / uh))
    for (let sx = 0; sx < uw; sx += 1) {
      const fx = Math.min(width - 1, Math.floor(((sx + 0.5) * width) / uw))
      const index = sy * uw + sx
      const column = strataColumn(heightField[fy * width + fx], terrainCode[fy * width + fx], planetRadiusKm, layers)
      for (let layer = 0; layer < layers; layer += 1) {
        letters[layer][index] = column[layer].lithology
        if (column[layer].exposed) exposedCount[layer] += 1
      }
    }
  }
  const total = Math.max(1, count)
  const maps: string[] = []
  for (let layer = 0; layer < layers; layer += 1) {
    const rleRows: string[] = []
    for (let sy = 0; sy < uh; sy += 1) rleRows.push(encodeRowRle(letters[layer].slice(sy * uw, (sy + 1) * uw).join('')))
    maps.push(rleRows.join('\n'))
  }
  return { maps, exposedFraction: exposedCount.map((n) => n / total) }
}

/** 空中层网格：每层按气压档位（H/M/L/K/J/v/x）给 RLE 字符图。 */
function buildAirMaps(
  heightField: Float32Array,
  width: number,
  height: number,
  uw: number,
  uh: number,
  layers: number,
  model: AtmosphereModel,
  sea: number,
  maxElevationM: number,
): string[] {
  const maps: string[] = []
  for (let layer = 0; layer < layers; layer += 1) {
    const factor = 0.5 * 2 ** layer
    const rleRows: string[] = []
    for (let sy = 0; sy < uh; sy += 1) {
      const fy = Math.min(height - 1, Math.floor(((sy + 0.5) * height) / uh))
      let row = ''
      for (let sx = 0; sx < uw; sx += 1) {
        const fx = Math.min(width - 1, Math.floor(((sx + 0.5) * width) / uw))
        const elevation = elevationOf(heightField[fy * width + fx], sea, maxElevationM)
        const altitude = elevation + factor * model.scaleHeightM
        const pressure = model.surfacePressurePa * Math.exp(-altitude / model.scaleHeightM)
        row += pressureBandChar(pressure)
      }
      rleRows.push(encodeRowRle(row))
    }
    maps.push(rleRows.join('\n'))
  }
  return maps
}

/** 球壳地形模型的地表起伏跨度（半径分数）：地表半径/R = 1 + span×(h01−1)。 */
const SHELL_RELIEF_SPAN = 0.11
/** 球壳层：同心球面半径 r_k = R×(1−0.01k)；表层半径达到壳面的陆地格算该壳层可见，逐层是不同高度的剥露带。 */
function buildShellMaps(
  heightField: Float32Array,
  terrainCode: Uint8Array,
  width: number,
  height: number,
  sw: number,
  sh: number,
  layers: number,
  planetRadiusKm: number,
  sea: number,
): { radiusRatios: number[]; radiusKm: number[]; depthKm: number[]; maps: string[]; visibleFraction: number[]; visibleAreaKm2: number[]; crossSectionAreaKm2: number[] } {
  const radiusRatios: number[] = []
  const radiusKm: number[] = []
  const depthKm: number[] = []
  const maps: string[] = []
  const visibleFraction: number[] = []
  const visibleAreaKm2: number[] = []
  const crossSectionAreaKm2: number[] = []
  const total = Math.max(1, sw * sh)
  for (let k = 0; k < layers; k += 1) {
    const ratio = Math.max(0.5, 1 - 0.01 * k)
    const rKm = planetRadiusKm * ratio
    radiusRatios.push(ratio)
    radiusKm.push(rKm)
    depthKm.push(planetRadiusKm - rKm)
    let visible = 0
    const rleRows: string[] = []
    for (let sy = 0; sy < sh; sy += 1) {
      const fy = Math.min(height - 1, Math.floor(((sy + 0.5) * height) / sh))
      let row = ''
      for (let sx = 0; sx < sw; sx += 1) {
        const fx = Math.min(width - 1, Math.floor(((sx + 0.5) * width) / sw))
        const index = fy * width + fx
        const h = heightField[index]
        const exposed = h > sea && 1 + SHELL_RELIEF_SPAN * (h - 1) >= ratio - 1e-9
        if (exposed) { visible += 1; row += terrainGlyph(terrainCode[index], h) } else row += '.'
      }
      rleRows.push(encodeRowRle(row))
    }
    maps.push(rleRows.join('\n'))
    const fraction = visible / total
    visibleFraction.push(fraction)
    visibleAreaKm2.push(fraction * 4 * Math.PI * rKm * rKm)
    crossSectionAreaKm2.push(Math.PI * (planetRadiusKm * planetRadiusKm - rKm * rKm))
  }
  return { radiusRatios, radiusKm, depthKm, maps, visibleFraction, visibleAreaKm2, crossSectionAreaKm2 }
}

/** 矿产逐格标记：1/2 分辨率二值网格（有矿=1）packDelta8 压缩。 */
function packMineralMarkers(minerals: MineralDeposit[], width: number, height: number, mw: number, mh: number): string {
  const marker = new Uint8Array(mw * mh)
  for (const item of minerals) {
    const sx = Math.max(0, Math.min(mw - 1, Math.floor((item.x * mw) / width)))
    const sy = Math.max(0, Math.min(mh - 1, Math.floor((item.y * mh) / height)))
    marker[sy * mw + sx] = 1
  }
  return packDelta8(marker, 6)
}

/** 在目标网格的浮点坐标（0 起，格中心 = +0.5）处从锚点场双线性取归一化高度。 */
function sampleAnchorAt(anchor: Float32Array, width: number, height: number, gxFloat: number, gyFloat: number): number {
  const gx = ((gxFloat + 0.5) / width) * ANCHOR_W - 0.5
  const gy = ((gyFloat + 0.5) / height) * ANCHOR_H - 0.5
  const x0 = Math.max(0, Math.min(ANCHOR_W - 1, Math.floor(gx)))
  const y0 = Math.max(0, Math.min(ANCHOR_H - 1, Math.floor(gy)))
  const tx = Math.max(0, Math.min(1, gx - x0))
  const ty = Math.max(0, Math.min(1, gy - y0))
  const x1 = Math.min(ANCHOR_W - 1, x0 + 1)
  const y1 = Math.min(ANCHOR_H - 1, y0 + 1)
  const top = anchor[y0 * ANCHOR_W + x0] * (1 - tx) + anchor[y0 * ANCHOR_W + x1] * tx
  const bottom = anchor[y1 * ANCHOR_W + x0] * (1 - tx) + anchor[y1 * ANCHOR_W + x1] * tx
  return top * (1 - ty) + bottom * ty
}

/** 与全图主分类同口径的单格地形编码（四邻高度差为坡度的口径）。 */
function classifyTerrainCode(h: number, left: number, right: number, up: number, down: number, sea: number, landBand: number, mountainAt: number): number {
  if (h <= sea) {
    return left > sea || right > sea || up > sea || down > sea ? 1 : 0
  }
  const rel = (h - sea) / landBand
  const slope = Math.max(Math.abs(h - left), Math.abs(h - right), Math.abs(h - up), Math.abs(h - down))
  if (rel > mountainAt) return 4
  if (rel > 0.3 && slope < 0.03) return 5
  if (slope > 0.06) return 3
  if (rel < 0.06) return 6
  return 2
}

/** 局部高精度查询：直接从锚点场按 zoom 倍更细步长重采同一窗口（不重生成全图）。 */
function buildFocusQuery(
  input: WorldMapInput,
  anchor: Float32Array,
  width: number,
  height: number,
  effectiveSea: number,
  landBand: number,
  mountainScale: number,
  planetRadiusKm: number,
  maxElevationM: number,
): FocusQueryResult {
  const q = input.focusQuery as { x: number; y: number; radius?: number; zoom?: number; layers?: number }
  if (typeof q !== 'object' || q === null || typeof q.x !== 'number' || typeof q.y !== 'number' || !Number.isFinite(q.x) || !Number.isFinite(q.y)) throw new CalcError('invalid_argument', 'focusQuery 需要 {x, y, radius?, zoom?, layers?}（x/y 数字）', '')
  if (q.zoom !== undefined && (typeof q.zoom !== 'number' || !Number.isFinite(q.zoom) || q.zoom < 1 || q.zoom > 16)) throw new CalcError('invalid_argument', 'focusQuery.zoom 必须在 1–16 之间（收到 ' + String(q.zoom) + '）', '')
  const cx = Math.max(0, Math.min(width - 1, Math.floor(q.x)))
  const cy = Math.max(0, Math.min(height - 1, Math.floor(q.y)))
  const radius = Math.max(2, Math.min(200, Math.floor(q.radius ?? Math.round(width / 24))))
  const zoom = typeof q.zoom === 'number' ? q.zoom : 2
  const layers = clampLayerCount(q.layers, 1, 64, 32)
  const x0 = Math.max(0, cx - radius)
  const y0 = Math.max(0, cy - radius)
  const x1 = Math.min(width, cx + radius + 1)
  const y1 = Math.min(height, cy + radius + 1)
  const windowW = Math.max(1, x1 - x0)
  const windowH = Math.max(1, y1 - y0)
  const cols = Math.max(1, Math.min(960, Math.round(windowW * zoom)))
  const rows = Math.max(1, Math.min(960, Math.round((cols * windowH) / windowW)))
  const scaleX = cols / windowW
  const scaleY = rows / windowH
  const stepX = windowW / cols
  const stepY = windowH / rows
  const mountainAt = 0.45 * mountainScale
  const heightAt = (fx: number, fy: number): number => sampleAnchorAt(anchor, width, height, fx, fy)
  const codes: Uint8Array = new Uint8Array(cols * rows)
  const asciiLines: string[] = []
  for (let ry = 0; ry < rows; ry += 1) {
    const fy = y0 + (ry + 0.5) * stepY - 0.5
    let line = ''
    for (let rx = 0; rx < cols; rx += 1) {
      const fx = x0 + (rx + 0.5) * stepX - 0.5
      const h = heightAt(fx, fy)
      const code = classifyTerrainCode(h, heightAt(fx - stepX, fy), heightAt(fx + stepX, fy), heightAt(fx, fy - stepY), heightAt(fx, fy + stepY), effectiveSea, landBand, mountainAt)
      codes[ry * cols + rx] = code
      line += terrainGlyph(code, h)
    }
    asciiLines.push(line)
  }
  /** 局部地下剖面：中心行沿 cols 采样岩性，每层一行 RLE（宽度=cols）。 */
  const crossSection: string[] = []
  const centerY = Math.max(0, Math.min(height - 1, cy))
  const centerRowCodes: number[] = []
  const centerRowHeights: number[] = []
  const ryCenter = Math.max(0, Math.min(rows - 1, Math.floor(rows / 2)))
  for (let rx = 0; rx < cols; rx += 1) {
    const fx = x0 + (rx + 0.5) * stepX - 0.5
    const fy = y0 + (ryCenter + 0.5) * stepY - 0.5
    const h = heightAt(fx, fy)
    centerRowHeights.push(h)
    centerRowCodes.push(classifyTerrainCode(h, heightAt(fx - stepX, fy), heightAt(fx + stepX, fy), heightAt(fx, fy - stepY), heightAt(fx, fy + stepY), effectiveSea, landBand, mountainAt))
  }
  for (let layer = 0; layer < layers; layer += 1) {
    let row = ''
    for (let rx = 0; rx < cols; rx += 1) {
      row += strataColumn(centerRowHeights[rx], centerRowCodes[rx], planetRadiusKm, layers)[layer].lithology
    }
    crossSection.push(encodeRowRle(row))
  }
  const verticalMode = input.vertical === 'none' ? 'none' : 'default'
  void verticalMode
  void maxElevationM
  return {
    x: cx, y: cy, radius, zoom, cols, rows,
    windowCells: cols * rows, baseCells: windowW * windowH,
    densityRatio: scaleX,
    ascii: asciiLines.join('\n'),
    undergroundCrossSection: crossSection,
    layers,
    note: '局部高精度：窗口 x∈[' + x0 + ',' + (x1 - 1) + '] y∈[' + y0 + ',' + (y1 - 1) + ']（' + windowW + '×' + windowH + ' 网格）从锚点场按 zoom=' + zoom + ' 重采 → ' + cols + '×' + rows + ' 字符（列密度 ' + scaleX.toFixed(2) + '× 全图）；地下剖面 ' + layers + ' 层（中心行，每层一行 RLE，宽度 ' + cols + '），深度步长 ' + strataDepthM(1, planetRadiusKm).toFixed(0) + ' m。',
  }
}

/**
 * 生成全球地图。
 *
 * 地形从 1024×512 锚点场按目标分辨率双线性采样（同一 seed 不同分辨率是同一世界）；
 * 默认 720×360（0.5° 约 55 km/格），宽高各自上限 1440×1440（实现 clamp）。
 *
 * @param input - 网格/种子/参数/编辑/垂向层/局部查询
 * @returns 地图（含可选的垂向层 vertical 与局部高精度 focusQuery）
 * @throws {CalcError} 参数非法
 */
export function generateWorldMap(input: WorldMapInput = {}): WorldMapResult {
  const width = Math.max(36, Math.min(1440, Math.floor(input.width ?? 720)))
  const height = Math.max(18, Math.min(1440, Math.floor(input.height ?? 360)))
  const seed = input.seed ?? 1
  /** seaLevel 语义：陆地目标占比（0–1），默认 0.29（地球量级）；内部按分位数取阈值。 */
  const landTarget = typeof input.seaLevel === 'number' ? input.seaLevel : 0.29
  const mountainScale = typeof input.mountainScale === 'number' ? input.mountainScale : 1
  /** 河流默认随面积增长（每约 6000 格一条，封顶 120）。 */
  const riverCount = Math.max(0, Math.floor(input.riverCount ?? Math.min(120, Math.max(12, Math.round((width * height) / 6000)))))
  const nationCount = Math.max(0, Math.floor(input.nationCount ?? 8))
  const mineralDensity = typeof input.mineralDensity === 'number' ? input.mineralDensity : 0.02
  if (!(landTarget > 0 && landTarget < 1)) throw new CalcError('invalid_argument', 'seaLevel（陆地目标占比）必须在 (0,1) 之间', '')
  /** 拓扑：球体（经度环绕）或平面（天圆地方）。 */
  const topology: WorldTopology = input.topology === 'plane' ? 'plane' : 'sphere'
  /** PRNG 只依赖 seed（不再把 width/height 混进种子）：同一 seed 的高/低分辨率共用同一板块布局。 */
  const prng = createPrng(seedFrom(seed))
  /** 板块参数（与分辨率无关：锚点场只依赖 seed 与这几个参数）。 */
  const plateCount = Math.max(3, Math.min(48, Math.floor(input.plateCount ?? 14)))
  const continentality = Math.max(0.1, Math.min(1, typeof input.continentality === 'number' ? input.continentality : 0.45))
  const plateWarp = Math.max(0, Math.min(0.2, typeof input.plateWarp === 'number' ? input.plateWarp : 0.035))
  /** 锚点场：先在固定 1024×512 上把板块构造驱动地形算完，再按目标分辨率双线性采样。 */
  const anchorField = buildAnchorField(seed, plateCount, continentality, plateWarp, topology, mountainScale)
  const heightField = sampleAnchorHeight(anchorField.height, width, height)
  /** 板块归属与边界类型：从锚点场采样到目标分辨率（与高度同一次构造）。 */
  const plateField = sampleAnchorPlateField(anchorField, width, height)
  /** 面积加权用的纬度余弦（高纬格实际面积小）。 */
  const cosLat = new Float32Array(height)
  for (let y = 0; y < height; y += 1) cosLat[y] = Math.max(0.01, Math.cos((((y + 0.5) / height) - 0.5) * Math.PI))
  /** 二维视图（只在这里建一次，下游仍按 heights[y][x] 读）。 */
  const heights: number[][] = []
  for (let y = 0; y < height; y += 1) {
    const row: number[] = new Array(width)
    for (let x = 0; x < width; x += 1) row[x] = heightField[y * width + x]
    heights.push(row)
  }
  /** 编辑：改高度与海平面（同步写扁平视图保证河流/矿产/分类都看得见）。 */
  for (const edit of input.edits ?? []) {
    if (edit.x < 0 || edit.x >= width || edit.y < 0 || edit.y >= height) continue
    if (typeof edit.height === 'number') {
      const clamped = Math.max(0, Math.min(1, edit.height))
      heights[edit.y][edit.x] = clamped
      heightField[edit.y * width + edit.x] = clamped
    }
  }
  const effectiveLandTarget = input.edits?.reduce((level, edit) => (typeof edit.seaLevel === 'number' ? edit.seaLevel : level), landTarget) ?? landTarget
  /** 面积加权海平面分位阈值（与局部查询共用 percentileSeaLevel，口径一致）。 */
  const effectiveSea = percentileSeaLevel(heights, topology, effectiveLandTarget)

  /**
   * 地形分类。

   *
   * 全程走 Float32Array + 内联四邻判断：旧版每格都新建 4 元素数组做 some()，
   * 25.9 万格就是 25.9 万次数组分配；改下标直取后这段从 6.66 ms 降到 3 ms 量级。
   */
  const terrain: string[][] = []
  /**
   * 地形编码与字符串网格同步写。
   *
   * 旧版打包时才用 `terrain.flat()` 去编码——那要先把 25.9 万个字符串铺进一个中间数组
   * 再逐格查表，实测 142 ms（整条 720×360 链路的最大单笔开销）。
   * 分类时顺手写一个字节，这笔就没了。
   */
  const terrainCode = new Uint8Array(width * height)
  const isLand = (x: number, y: number): boolean => heightField[y * width + x] > effectiveSea
  /** 陆地可占区间：海平面 0.71 时仍能分出山地。 */
  const landBand = Math.max(0.01, 1 - effectiveSea)
  const mountainAt = 0.45 * mountainScale
  for (let y = 0; y < height; y += 1) {
    const row: string[] = []
    const base = y * width
    const upBase = (y > 0 ? y - 1 : 0) * width
    const downBase = (y < height - 1 ? y + 1 : height - 1) * width
    for (let x = 0; x < width; x += 1) {
      const h = heightField[base + x]
      if (h <= effectiveSea) {
        /** 浅海边缘判海岸：越界一律不算陆地（与旧版 same）。 */
        const left = x > 0 ? heightField[base + x - 1] : h
        const right = x < width - 1 ? heightField[base + x + 1] : h
        const up = heightField[upBase + x]
        const down = heightField[downBase + x]
        const coastal = left > effectiveSea || right > effectiveSea || up > effectiveSea || down > effectiveSea
        terrainCode[base + x] = coastal ? 1 : 0
        row.push(coastal ? 'coast' : 'ocean')
        continue
      }
      const rel = (h - effectiveSea) / landBand
      const left = x > 0 ? heightField[base + x - 1] : h
      const right = x < width - 1 ? heightField[base + x + 1] : h
      const up = heightField[upBase + x]
      const down = heightField[downBase + x]
      let slope = h - left
      if (slope < 0) slope = -slope
      let delta = h - right
      if (delta < 0) delta = -delta
      if (delta > slope) slope = delta
      delta = h - up
      if (delta < 0) delta = -delta
      if (delta > slope) slope = delta
      delta = h - down
      if (delta < 0) delta = -delta
      if (delta > slope) slope = delta
      /** 编码在分类处一并落定（0 海洋 1 海岸 2 平原 3 丘陵 4 山地 5 高原 6 河谷）。 */
      if (rel > mountainAt) { row.push('mountain'); terrainCode[base + x] = 4 }
      else if (rel > 0.3 && slope < 0.03) { row.push('plateau'); terrainCode[base + x] = 5 }
      else if (slope > 0.06) { row.push('hill'); terrainCode[base + x] = 3 }
      else if (rel < 0.06) { row.push('valley'); terrainCode[base + x] = 6 }
      else { row.push('plain'); terrainCode[base + x] = 2 }
    }
    terrain.push(row)
  }

  /** 河流：从高处出发沿下降方向流，入海或到边界。 */
  const rivers: Array<Array<{ x: number; y: number }>> = []
  const riverCells = new Set<string>()
  /**
   * 河源候选：只取最高的 riverCount*3 个陆地格。
   *
   * 旧版把全部陆地格（约 7.5 万个对象）排序取前若干个——实测 4.4 ms 只为取几百个。
   * 改用 256 桶按高度分拣，从高桶往下收，收满就停；桶内再精确降序，
   * 结果与全量排序取前 N 一致（同高度格的前后次序不影响河流形状）。
   */
  /** 河源候选分桶数（桶内再精确降序排序）。 */
  const bucketCount = 256
  const pickCount = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, riverCount * 3))
  const riverBuckets: number[][] = Array.from({ length: bucketCount }, () => [] as number[])
  for (let y = 0; y < height; y += 1) {
    const base = y * width
    for (let x = 0; x < width; x += 1) {
      const h = heightField[base + x]
      if (h > effectiveSea) riverBuckets[Math.min(bucketCount - 1, Math.floor(h * bucketCount))].push(y * width + x)
    }
  }
  const landCells: Array<{ x: number; y: number; h: number }> = []
  for (let bucket = bucketCount - 1; bucket >= 0 && landCells.length < pickCount; bucket -= 1) {
    const cells = riverBuckets[bucket]
    if (cells.length === 0) continue
    const layer: Array<{ x: number; y: number; h: number }> = cells.map((cell) => ({ x: cell % width, y: Math.floor(cell / width), h: heightField[cell] }))
    layer.sort((a, b) => b.h - a.h)
    for (const item of layer) {
      if (landCells.length >= pickCount) break
      landCells.push(item)
    }
  }
  const candidates = landCells;
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]]
  for (let index = 0; index < riverCount && index < candidates.length; index += 1) {
    const start = candidates[index * 2 % candidates.length]
    const path: Array<{ x: number; y: number }> = [{ x: start.x, y: start.y }]
    let cx = start.x
    let cy = start.y
    for (let step = 0; step < 400; step += 1) {
      if (!isLand(cx, cy)) break
      let best: { x: number; y: number; h: number } | null = null
      for (const [dx, dy] of dirs) {
        /** 球体：经度环绕（东西相邻）；平面：越界丢弃。 */
        const nx = topology === 'sphere' ? (cx + dx + width) % width : cx + dx
        const ny = cy + dy
        if (ny < 0 || ny >= height || (topology === 'plane' && (nx < 0 || nx >= width))) continue
        const nh = heights[ny][nx]
        if (best === null || nh < best.h) best = { x: nx, y: ny, h: nh }
      }
      if (best === null || best.h >= heights[cy][cx]) break
      cx = best.x
      cy = best.y
      path.push({ x: cx, y: cy })
    }
    if (path.length >= 3) {
      rivers.push(path)
      for (const cell of path) riverCells.add(cell.x + ',' + cell.y)
    }
  }
  /** 河床格改 valley（地形上更真实）。 */
  for (const key of riverCells) {
    const comma = key.indexOf(',')
    const x = Number(key.slice(0, comma))
    const y = Number(key.slice(comma + 1))
    terrain[y][x] = 'valley'
    terrainCode[y * width + x] = 6
  }

  /** 矿产：内部格维持按地形分配的既有口径；边界带按板块成因选矿种。 */
  const minerals: MineralDeposit[] = []
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (roll(prng) > mineralDensity) continue
      const kindOfCell = terrain[y][x]
      let kind = ''
      const boundaryType = plateField.boundary[y * width + x]
      if (boundaryType === 1) kind = ['铜', '铁', '金', '银', '锡'][rollInt(prng, 0, 4)]
      else if (boundaryType === 2) kind = ['石油', '天然气'][rollInt(prng, 0, 1)]
      else if (boundaryType === 3) kind = ['铜', '铁', '金', '煤'][rollInt(prng, 0, 3)]
      else if (kindOfCell === 'mountain') kind = ['铜', '铁', '金', '银', '锡'][rollInt(prng, 0, 4)]
      else if (kindOfCell === 'plateau') kind = ['煤', '铀', '稀土'][rollInt(prng, 0, 2)]
      else if (kindOfCell === 'plain' || kindOfCell === 'hill') kind = ['煤', '石油', '天然气'][rollInt(prng, 0, 2)]
      else if (kindOfCell === 'valley') kind = ['砂金', '钻石'][rollInt(prng, 0, 1)]
      if (kind === '') continue
      minerals.push({ x, y, kind, grade: rollInt(prng, 1, 3) })
    }
  }

  /** 板块边界派生：地震带 = 全部边界带，火山带 = 边界带中碰撞/张裂的活跃子集。 */
  const boundaryCounts = { collision: 0, divergence: 0, transform: 0 }
  for (let index = 0; index < plateField.boundary.length; index += 1) {
    const code = plateField.boundary[index]
    if (code === 1) boundaryCounts.collision += 1
    else if (code === 2) boundaryCounts.divergence += 1
    else if (code === 3) boundaryCounts.transform += 1
  }
  const seismicCells = boundaryCounts.collision + boundaryCounts.divergence + boundaryCounts.transform
  const volcanicCells = boundaryCounts.collision + Math.round(boundaryCounts.divergence * 0.6)
  const seismicSample: Array<{ x: number; y: number }> = []
  const volcanicSample: Array<{ x: number; y: number }> = []
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const code = plateField.boundary[y * width + x]
      if (code === 0) continue
      if (seismicSample.length < 12) seismicSample.push({ x, y })
      if ((code === 1 || code === 2) && volcanicSample.length < 12) volcanicSample.push({ x, y })
      if (seismicSample.length >= 12 && volcanicSample.length >= 12) break
    }
    if (seismicSample.length >= 12 && volcanicSample.length >= 12) break
  }

  /** edits 坐标校验：必须网格整数索引（越界/小数报可读错误，不静默）。 */
  for (const edit of input.edits ?? []) {
    if (!Number.isInteger(edit.x) || !Number.isInteger(edit.y) || edit.x < 0 || edit.x >= width || edit.y < 0 || edit.y >= height) {
      throw new CalcError('invalid_argument', 'edits 坐标必须是网格整数索引（0 ≤ x < ' + width + '，0 ≤ y < ' + height + '；收到 x=' + edit.x + ', y=' + edit.y + '）', '经纬度要先换算成网格：x = (lon+180)/360×mapWidth，y = (90−lat)/180×mapHeight。')
    }
  }

  /** 矿产编辑：{x,y,mineral}——mineral>0 覆盖该格储量（1–3），0 清除。 */
  for (const edit of input.edits ?? []) {
    if (typeof edit.mineral !== 'number') continue
    const index = minerals.findIndex((item) => item.x === edit.x && item.y === edit.y)
    if (edit.mineral <= 0) {
      if (index >= 0) minerals.splice(index, 1)
      continue
    }
    const grade = Math.max(1, Math.min(3, Math.round(edit.mineral)))
    if (index >= 0) minerals[index] = { ...minerals[index], grade }
    else minerals.push({ x: edit.x, y: edit.y, kind: '自定', grade })
  }

  /** 国家种子（首都候选，供多尺度精细子图用）。 */
  let nationSeeds: Array<{ x: number; y: number }> = []
  /** 国家：Voronoi 分区（delaunay）。 */
  /**
   * 国家归属：Int16Array 扁平存储（−1 = 无主）。
   *
   * 旧版是 `Array.from({length:height}, () => Array.from({length:width}, () => -1))`——
   * 25.9 万次小数组分配 + 回填，profile 里 71 ms 全花在这行。
   * Int16Array 的零填充是 memcpy，天然表示「无主」只需初始化为 0 再整体减 1 一次。
   * 对外的 `nations: number[][]` 仍在返回前展开（接口不变）。
   */
  const nationFlat = new Int16Array(width * height)
  nationFlat.fill(-1)
  if (nationCount > 0) {
    const seeds: Array<{ x: number; y: number }> = []
    for (let attempt = 0; attempt < nationCount * 20 && seeds.length < nationCount; attempt += 1) {
      const x = rollInt(prng, 0, width - 1)
      const y = rollInt(prng, 0, height - 1)
      if (isLand(x, y)) seeds.push({ x, y })
    }
    nationSeeds = seeds
    if (seeds.length > 0) {
      /** 种子坐标拆成两个数组，内层循环不再逐个取属性。 */
      const seedX = new Int32Array(seeds.length)
      const seedY = new Int32Array(seeds.length)
      for (let index = 0; index < seeds.length; index += 1) {
        seedX[index] = seeds[index].x
        seedY[index] = seeds[index].y
      }
      const delaunay = Delaunay.from(seeds.map((point) => [point.x, point.y]))
      const voronoi = delaunay.voronoi([0, 0, width - 1, height - 1])
      for (let y = 0; y < height; y += 1) {
        /**
         * cos(lat) 按行预计算：旧版在**内层每格每种子**都算一次 Math.cos，
         * 720×360×8 国就是 200 万次三角调用——profile 里 35 ms 全在这一行。
         */
        const latScale = topology === 'sphere' ? Math.max(0.0001, Math.cos(((y / height) - 0.5) * Math.PI)) : 1
        const latScale2 = latScale * latScale
        const base = y * width
        for (let x = 0; x < width; x += 1) {
          if (heightField[base + x] <= effectiveSea) continue
          let bestIndex = 0
          let bestDist = Infinity
          for (let index = 0; index < seedX.length; index += 1) {
            let dx = seedX[index] - x
            if (dx < 0) dx = -dx
            if (topology === 'sphere') { const wrapped = width - dx; if (wrapped < dx) dx = wrapped }
            const dy = seedY[index] - y
            const dist = dx * dx * latScale2 + dy * dy
            if (dist < bestDist) { bestDist = dist; bestIndex = index }
          }
          nationFlat[base + x] = bestIndex
        }
      }
      void voronoi
    }
  }
  /**
   * 国家二维视图（惰性）：ASCII 图、国界图与聚焦子图仍按 nations[y][x] 读。
   *
   * 大网格（>10 万格）不输出 nations，只有 ASCII 渲染需要它；
   * 惰性 getter 避免小网格重复展开、大网格多算一遍。
   */
  let nationsGridCache: number[][] | null = null
  const nationsGrid = (): number[][] => {
    if (nationsGridCache === null) nationsGridCache = toGrid(nationFlat, width, height)
    return nationsGridCache
  }

  /** 编辑：改国家归属。 */
  for (const edit of input.edits ?? []) {
    if (edit.x < 0 || edit.x >= width || edit.y < 0 || edit.y >= height) continue
    if (typeof edit.nation === 'number') nationFlat[edit.y * width + edit.x] = edit.nation
  }

  /** 国界：相邻格归属不同记一段（球体按经度环绕）。 */
  let borderCells = 0
  for (let y = 0; y < height; y += 1) {
    const base = y * width
    const downBase = y + 1 < height ? base + width : -1
    for (let x = 0; x < width; x += 1) {
      const own = nationFlat[base + x]
      if (own < 0) continue
      const rightX = topology === 'sphere' ? (x + 1 === width ? 0 : x + 1) : x + 1 < width ? x + 1 : -1
      if (rightX >= 0) {
        const right = nationFlat[base + rightX]
        if (right >= 0 && right !== own) borderCells += 1
      }
      if (downBase >= 0) {
        const down = nationFlat[downBase + x]
        if (down >= 0 && down !== own) borderCells += 1
      }
    }
  }

  /** 实际海平面（分位数阈值）——供渲染层相对化色带。 */
  /** 统计。 */
  /** 面积加权（球体：高纬格实际面积按 cos lat 收缩）。 */
  let land = 0
  let mountain = 0
  let plain = 0
  let area = 0
  for (let y = 0; y < height; y += 1) {
    /** cosLat 在板块阶段已算好，这里直接复用（球体权重按行恒定，先乘一次再累加）。 */
    const weight = topology === 'sphere' ? cosLat[y] : 1
    const rowArea = weight * width
    area += rowArea
    const base = y * width
    for (let x = 0; x < width; x += 1) {
      if (heightField[base + x] > effectiveSea) land += weight
      const code = terrainCode[base + x]
      if (code === 4) mountain += weight
      if (code === 2) plain += weight
    }
  }
  const stats = {
    landRatio: area > 0 ? land / area : 0,
    mountainRatio: area > 0 ? mountain / area : 0,
    plainRatio: area > 0 ? plain / area : 0,
    riverCells: riverCells.size,
    mineralCount: minerals.length,
    /** 直接扫扁平数组：为「数国家」把 25.9 万格展开成二维实测 16 ms，这里只要 2.3 ms。 */
    nationCount: countNationsFlat(nationFlat),
  }
  const notes = [
    '拓扑：' + (topology === 'sphere' ? '球体（经度环绕，跨 180° 不会绕远路）' : '平面（天圆地方，边界不环绕）'),
    '网格 ' + width + '×' + height + '（' + (width * height) + ' 格），seed=' + seed,
    '海平面 ' + effectiveSea.toFixed(2) + '，陆地占比 ' + (stats.landRatio * 100).toFixed(1) + '%',
    '山地 ' + (stats.mountainRatio * 100).toFixed(1) + '%、平原 ' + (stats.plainRatio * 100).toFixed(1) + '%',
    '河流 ' + rivers.length + ' 条（' + stats.riverCells + ' 格水道）、矿产 ' + minerals.length + ' 处',
    '国家 ' + stats.nationCount + ' 个（Voronoi 分区；河流/山脉可作自然边界）',
    '板块边界：碰撞 ' + boundaryCounts.collision + ' 格、张裂 ' + boundaryCounts.divergence + ' 格、转换 ' + boundaryCounts.transform + ' 格；地震带 ' + seismicCells + ' 格、火山带 ' + volcanicCells + ' 格（见 plates 字段）',
    '编辑：edits 可改 height/seaLevel/nation/mineral（矿 1–3 级，0 清除）',
    '国界 ' + borderCells + ' 段（相邻格归属不同处）',
    '图例（ascii）：空白海洋 . 海岸 · 平原 : 丘陵 ^ 山地 # 高原 ~ 河谷；asciiBorders：数字=国家编号，| = 边界',
    '★ ASCII 是随机生成的大陆：只用于相对位置与距离校验，不是真实地球底图。',
  ]
  /** 两点距离（给了 mapDistance 才有）——必须进文本，否则用户以为参数没生效。 */
  if (input.distance !== undefined) {
    const gridDistanceKm = gridDistance({ topology, width, height, from: input.distance.from, to: input.distance.to, planetRadiusKm: input.planetRadiusKm })
    notes.push('两点距离：' + gridDistanceKm.km.toFixed(1) + ' km（' + Math.round(gridDistanceKm.cells) + ' 格）')
  }
  /** 大网格：高度网格量化为 0–255 + base64（1440×720 原始 JSON 约 2 MB，量化后约 700 KB）。 */
  /** 超过 10 万格就量化（否则 JSON 上 MB；量化后高度/地形/国家都是紧凑串）。 */
  const large = width * height > 100000
  const TERRAIN_CODE: Record<string, number> = { ocean: 0, coast: 1, plain: 2, hill: 3, mountain: 4, plateau: 5, valley: 6 }
  /**
   * 大网格三个网格都走 delta8 + gzip（见 packDelta8 注释）。
   * 高度用 level 4（体积/速度折中，实测 6.35 ms）；地形与国家更碎、重复度更高，用 level 6 仍很快。
   */
  const flatHeights = new Uint8Array(heightField.length)
  for (let index = 0; index < heightField.length; index += 1) flatHeights[index] = Math.round(heightField[index] * 255)
  const packed = large ? packDelta8(flatHeights, 4) : undefined
  const terrainPacked = large ? packDelta8(terrainCode, 6) : undefined
  /** 板块归属与边界类型：同样走 delta8 + gzip（大网格才给 packed）。 */
  const plateIdPacked = large ? packDelta8(plateField.plateId, 6) : undefined
  const boundaryPacked = large ? packDelta8(plateField.boundary, 6) : undefined
  /**
   * 国家：int16 → uint16（值 +1 后无主 −1 变 0），再拆高低字节按 delta8 压。
   * 直接对 Int16 的原始缓冲做 delta 会在 −1 处产生 0xFF/0xFF 突变，压不动。
   */
  let nationsPacked: string | undefined
  if (large) {
    /** nationFlat 已是 Int16Array：加 1 转成无符号后按字节走 delta8（见 packDelta8 注释）。 */
    const codes = new Uint16Array(nationFlat.length)
    for (let index = 0; index < nationFlat.length; index += 1) codes[index] = nationFlat[index] + 1
    const bytes = Buffer.from(codes.buffer, codes.byteOffset, codes.byteLength)
    nationsPacked = packDelta8(Uint8Array.from(bytes), 6)
  }
  const distance = input.distance !== undefined ? gridDistance({ topology, width, height, from: input.distance.from, to: input.distance.to, planetRadiusKm: input.planetRadiusKm }) : undefined
  /** 气候层（可选）：复用 grid-climate 的温度模型 + 降水。
   *
   * 二维陆地掩膜只在真要算气候时才建：720×360 / 25.9 万格建一次实测 6.5 ms，
   * 而 climate 默认为 false，建了就是白付。 */
  let climateSummary: WorldMapResult['climate']
  if (input.climate === true) {
    const landGrid = heights.map((row, y) => row.map((_value, x) => isLand(x, y)))
    const climateResult = computeGridClimate({ heights, land: landGrid, globalMeanK: input.globalMeanK, greenhouseK: input.greenhouseK, seaLevel: effectiveSea })
    const planetRadiusKm = input.planetRadiusKm ?? 6371
    const landAreaKm2 = (4 * Math.PI * planetRadiusKm ** 2 * (1 - effectiveLandTarget) * 0.9) / 1e0
    /** 生物群落明细：每种群落面积、净初级生产量、最大承载人口。 */
    const biomes: Array<{ name: string; share: number; areaKm2: number; nppKgC: number; capacityPeople: number }> = []
    for (const [name, share] of Object.entries(climateResult.biomeShare)) {
      if (share <= 0) continue
      const areaKm2 = landAreaKm2 * share
      const nppKgC = biomeNppKgC(name as BiomeName, areaKm2)
      biomes.push({ name, share, areaKm2, nppKgC, capacityPeople: nppToCapacity(nppKgC).carryingCapacity })
    }
    biomes.sort((a, b) => b.share - a.share)
    /** 全球生态承载力：由恒星参数算年吸收能量，走能量金字塔。 */
    const Lsun = 3.828e26
    const luminositySun = input.starMass ?? 1
    const orbitAU = input.orbitAU ?? 1
    const planetRadiusM = planetRadiusKm * 1e3
    const absorbed = luminositySun * Lsun * Math.PI * planetRadiusM ** 2 /
      (4 * Math.PI * (orbitAU * 1.496e11) ** 2) * (1 - (input.albedo ?? 0.3))
    const ecosystem = ecosystemFromInsolation(absorbed * 365.25 * 86400)
    const biomeNote = biomes.map((entry) => entry.name + ' ' + (entry.share * 100).toFixed(1) + '%（NPP ' +
      entry.nppKgC.toExponential(2) + ' kg C/yr · 承载 ' + (entry.capacityPeople / 1e8).toFixed(1) + ' 亿）').join('、')
    climateSummary = {
      zoneShare: climateResult.zoneShare,
      arableRatio: climateResult.arableRatio,
      arableKm2: landAreaKm2 * climateResult.arableRatio,
      biomeShare: climateResult.biomeShare,
      biomes,
      ecosystem: { netPrimaryProduction: ecosystem.netPrimaryProduction, carryingCapacity: ecosystem.carryingCapacity, verdict: ecosystem.verdict, note: ecosystem.note },
      notes: [...climateResult.notes, '生物群落：' + biomeNote, '生态承载力：' + ecosystem.verdict + '——' + ecosystem.note],
    }
  }
  const result: WorldMapResult = {
    width,
    height,
    topology,
    ...(climateSummary !== undefined ? { climate: climateSummary } : {}),
    ...(distance !== undefined ? { distance } : {}),
    heights: large ? [] : heights,
    ...(packed !== undefined ? { heightsPacked: packed } : {}),
    terrain: large ? [] : terrain,
    nations: large ? [] : nationsGrid(),
    ...(terrainPacked !== undefined ? { terrainPacked } : {}),
    ...(nationsPacked !== undefined ? { nationsPacked } : {}),
    plates: large
      ? { width, height, plateIdPacked, boundaryPacked, boundaryCounts, seismic: { count: seismicCells, sample: seismicSample }, volcanic: { count: volcanicCells, sample: volcanicSample } }
      : { width, height, plateId: toUint8Grid(plateField.plateId, width, height), boundary: toUint8Grid(plateField.boundary, width, height), boundaryCounts, seismic: { count: seismicCells, sample: seismicSample }, volcanic: { count: volcanicCells, sample: volcanicSample } },
    rivers,
    minerals,
    stats,
    /** 实际海平面（分位数阈值）：SVG/色带靠它相对化。 */
    seaLevelUsed: effectiveSea,
    borders: { cells: borderCells, nations: stats.nationCount },
    notes,
  }
  const maxElevationM = typeof input.maxElevationM === 'number' && input.maxElevationM > 0 ? input.maxElevationM : 2500
  const planetRadiusKm = input.planetRadiusKm ?? 6371
  /** 垂向层参数校验：非法值明确报错（不静默忽略）。 */
  const verticalMode: VerticalMode = input.vertical === 'none' || input.vertical === 'full' || input.vertical === 'default' ? input.vertical : input.vertical === undefined ? 'default' : (() => { throw new CalcError('invalid_argument', 'vertical 只能是 none / default / full（收到 ' + String(input.vertical) + '）', '') })()
  if (verticalMode === 'none' && input.verticalPoint !== undefined) {
    throw new CalcError('invalid_argument', 'verticalPoint 需要垂向层开启：vertical="none" 时无法给单点垂向查询（改用 vertical:"default"/"full"，或不传 verticalPoint）', '')
  }
  if (verticalMode !== 'none') {
    const layersInput = input.verticalLayers ?? {}
    const undergroundLayers = clampLayerCount(layersInput.underground, 1, 64, 8)
    const airLayers = clampLayerCount(layersInput.air, 1, 16, 6)
    const shellLayers = clampLayerCount(layersInput.shells, 1, 24, 6)
    const full = verticalMode === 'full'
    const resU = full ? 1 : 4
    const resA = full ? 2 : 4
    const resS = 2
    const uw = Math.max(8, Math.min(width, Math.round(width / resU)))
    const uh = Math.max(4, Math.min(height, Math.round(height / resU)))
    const aw2 = Math.max(8, Math.min(width, Math.round(width / resA)))
    const ah2 = Math.max(4, Math.min(height, Math.round(height / resA)))
    const sw = Math.max(8, Math.min(width, Math.round(width / resS)))
    const sh = Math.max(4, Math.min(height, Math.round(height / resS)))
    const vertical: VerticalResult = { mode: verticalMode }
    const strata = buildStrataMaps(heightField, terrainCode, width, height, uw, uh, undergroundLayers, planetRadiusKm)
    vertical.underground = {
      layers: undergroundLayers, width: uw, height: uh,
      depthStepM: strataDepthM(1, planetRadiusKm),
      legend: { ...LITHOLOGY_LEGEND },
      maps: strata.maps, exposedFraction: strata.exposedFraction,
      note: '地下 ' + undergroundLayers + ' 层岩性（1/4 分辨率 ' + uw + '×' + uh + '；深度步长 ' + strataDepthM(1, planetRadiusKm).toFixed(0) + ' m）；图例 S 沉积岩 M 变质岩 I 火成岩 C 碳酸盐岩 G 砂砾岩 B 基底，. = 该层未出露；decodeRleRows 解码每层字符图。',
    }
    const atmosphere = atmosphereModel(planetRadiusKm)
    const airMaps = buildAirMaps(heightField, width, height, aw2, ah2, airLayers, atmosphere, effectiveSea, maxElevationM)
    vertical.air = {
      layers: airLayers, width: aw2, height: ah2,
      layerFactors: Array.from({ length: airLayers }, (_v, k) => 0.5 * 2 ** k),
      maps: airMaps, legend: { ...PRESSURE_BAND_LEGEND }, model: atmosphere,
      note: '空中 ' + airLayers + ' 层（高度 0.5H/1H/2H/4H/8H/16H×标高 H=' + atmosphere.scaleHeightM.toFixed(0) + ' m）；每层是气压档位字符图（H≥50kPa M 20–50 L 5–20 K 1–5 J 0.1–1 v 10–100Pa x<10Pa）；单点 altitudeProfile 给精确压力/温度/密度。',
    }
    const includeShells = full || (input.verticalLayers !== undefined && input.verticalLayers.shells !== undefined)
    if (includeShells) {
      const shells = buildShellMaps(heightField, terrainCode, width, height, sw, sh, shellLayers, planetRadiusKm, effectiveSea)
      vertical.shells = {
        layers: shellLayers, width: sw, height: sh,
        radiusRatios: shells.radiusRatios, radiusKm: shells.radiusKm, depthKm: shells.depthKm,
        maps: shells.maps, visibleFraction: shells.visibleFraction, visibleAreaKm2: shells.visibleAreaKm2, crossSectionAreaKm2: shells.crossSectionAreaKm2,
        note: '球壳 ' + shellLayers + ' 层：半径比 ' + shells.radiusRatios.map((r) => r.toFixed(2)).join('/') + '×R；地表半径 = R×(1+0.11×(h−1))，h 为归一化高度；层 k 可见 = 陆格且地表半径 ≥ r_k（剥露带），. = 该壳层被切除；可见面积按每层半径 r_k 的球面积计。',
      }
    }
    const topicRes = full ? 1 : 2
    const mineralsPacked = packMineralMarkers(minerals, width, height, Math.max(8, Math.round(width / topicRes)), Math.max(4, Math.round(height / topicRes)))
    vertical.topics = { width: Math.max(8, Math.round(width / topicRes)), height: Math.max(4, Math.round(height / topicRes)), mineralsPacked, mineralKinds: Array.from(new Set(minerals.map((item) => item.kind))) }
    if (input.verticalPoint !== undefined) {
      const vp = input.verticalPoint
      if (!Number.isInteger(vp.x) || !Number.isInteger(vp.y) || vp.x < 0 || vp.x >= width || vp.y < 0 || vp.y >= height) throw new CalcError('invalid_argument', 'verticalPoint 坐标必须是网格整数索引（0 ≤ x < ' + width + '，0 ≤ y < ' + height + '）', '')
      const pLayers = clampLayerCount(vp.layers, 1, 64, undergroundLayers)
      const hPoint = heightField[vp.y * width + vp.x]
      const strataColumnP = strataColumn(hPoint, terrainCode[vp.y * width + vp.x], planetRadiusKm, pLayers)
      const elevPoint = elevationOf(hPoint, effectiveSea, maxElevationM)
      const altPoint = altitudeColumn(elevPoint, atmosphere, airLayers)
      vertical.point = { x: vp.x, y: vp.y, elevationM: elevPoint, strata: strataColumnP, altitude: altPoint, atmosphere }
    }
    result.vertical = vertical
  }
  if (input.focusQuery !== undefined) {
    result.focusQuery = buildFocusQuery(input, anchorField.height, width, height, effectiveSea, landBand, mountainScale, planetRadiusKm, maxElevationM)
  }
  if (input.ascii !== false) {
    /**
     * 精细 ASCII 地图（默认 120×60）：
     * 地形按高度分层（等高视觉）、河流、矿产、国界叠加；顶部比例尺与指北针，底部图例。
     * 仍是纯文本（约 8 KB），不输出海量坐标。
     */
    const aw = Math.max(20, Math.min(240, Math.floor(input.asciiWidth ?? 120)))
    const ah = Math.max(10, Math.min(160, Math.floor(input.asciiHeight ?? Math.round(aw / 2))))
    const sx = width / aw
    const sy = height / ah
    const planetRadiusKm = input.planetRadiusKm ?? 6371
    const kmPerCell = (2 * Math.PI * planetRadiusKm) / width
    /**
     * 渲染用标志位数组（每格 1 字节）：0 空、1 河、2 矿、3 国界。
     *
     * 旧版在每个粗格里逐细格 `riverCells.has(xx + ',' + yy)`——7200 个粗格 × 36 个细格
     * 就是 52 万次字符串拼接与哈希查询，ASCII 渲染因此占掉 246 ms（全程最大一笔）。
     * 改成一次性铺三张标志位后，粗格内查询退化为数组下标读。
     */
    const flagRiver = new Uint8Array(width * height)
    for (const key of riverCells) {
      const comma = key.indexOf(',')
      flagRiver[Number(key.slice(comma + 1)) * width + Number(key.slice(0, comma))] = 1
    }
    const flagMineral = new Uint8Array(width * height)
    for (const item of minerals) flagMineral[item.y * width + item.x] = 1
    const flagBorder = new Uint8Array(width * height)
    for (let y = 0; y < height; y += 1) {
      const base = y * width
      const downBase = y + 1 < height ? base + width : -1
      for (let x = 0; x < width; x += 1) {
        const own = nationFlat[base + x]
        if (own < 0) continue
        const right = topology === 'sphere' ? nationFlat[base + (x + 1 === width ? 0 : x + 1)] : x + 1 < width ? nationFlat[base + x + 1] : -1
        const down = downBase >= 0 ? nationFlat[downBase + x] : -1
        if ((right >= 0 && right !== own) || (down >= 0 && down !== own)) flagBorder[base + x] = 1
      }
    }

    /** 一格渲染：地形分层用高度细分，形成等高线视觉（走 TypedArray，不碰二维数组）。 */
    const renderCell = (gx: number, gy: number): string => {
      const index = gy * width + gx
      const code = terrainCode[index]
      const value = heightField[index]
      if (code === 0) return value < 0.08 ? ' ' : value < 0.15 ? '~' : '≈'
      if (code === 1) return '.'
      if (code === 2) return value < 0.35 ? '·' : '-'
      if (code === 3) return value < 0.6 ? ':' : '+'
      if (code === 4) return value < 0.78 ? '^' : '@'
      if (code === 5) return value < 0.9 ? '#' : '%'
      return '='
    }

    /** 粗格内采样：河流/矿产/国界（三块标志位数组，下标直读）。 */
    const sampleCell = (gx: number, gy: number, stepX = sx, stepY = sy): { river: boolean; mineral: boolean; border: boolean } => {
      const xEnd = Math.min(gx + Math.max(1, Math.ceil(stepX)), width)
      const yEnd = Math.min(gy + Math.max(1, Math.ceil(stepY)), height)
      let river = false
      let mineral = false
      let border = false
      for (let yy = gy; yy < yEnd; yy += 1) {
        const base = yy * width
        for (let xx = gx; xx < xEnd; xx += 1) {
          if (flagRiver[base + xx] === 1) river = true
          if (flagMineral[base + xx] === 1) mineral = true
          if (flagBorder[base + xx] === 1) border = true
        }
        if (river && mineral && border) break
      }
      return { river, mineral, border }
    }

    const lines: string[] = []
    lines.push('N↑  比例尺：1 字符 ≈ ' + (kmPerCell * sx).toFixed(1) + ' km（网格格距 ' + kmPerCell.toFixed(1) + ' km）  |  网格 ' + width + '×' + height + '  |  ' + (topology === 'sphere' ? '球体（经度环绕）' : '平面'))
    for (let ry = 0; ry < ah; ry += 1) {
      const gy = Math.min(height - 1, Math.floor((ry + 0.5) * sy))
      let line = ''
      for (let rx = 0; rx < aw; rx += 1) {
        const gx = Math.min(width - 1, Math.floor((rx + 0.5) * sx))
        const flags = sampleCell(gx, gy)
        let ch = renderCell(gx, gy)
        if (flags.river) ch = '='
        if (flags.mineral && !flags.border) ch = '*'
        if (flags.border) ch = ch === '=' ? '+' : '|'
        line += ch
      }
      lines.push(line)
    }
    lines.push('图例（字符=高度带，等高视觉）：· 平原 - 低地 : 丘陵 + 高地 ^ 山 @ 高峰 # 高原 % 极高原 = 河 * 矿 | 国界 ~ 浅海 ≈ 深海 . 海岸')

    /** 多尺度：重点区域局部精细子图（首都 / 经济中心 / 国界密集）。 */
    const focusMaps: Array<{ kind: string; name: string; x: number; y: number; ascii: string }> = []
    const renderWindow = (cx: number, cy: number, radius: number, cols: number): string => {
      const x0 = Math.max(0, cx - radius)
      const y0 = Math.max(0, cy - radius)
      const x1 = Math.min(width, cx + radius + 1)
      const y1 = Math.min(height, cy + radius + 1)
      const windowW = Math.max(1, x1 - x0)
      const windowH = Math.max(1, y1 - y0)
      /** 每输出字符对应的锚点采样步长（<1 格 = 真实更高分辨率，不是把旧格拉大）。 */
      const stepX = windowW / cols
      const stepY = stepX * (windowH / windowW) * (windowW / windowW)
      const rowsOut = Math.max(1, Math.round((cols * windowH) / windowW))
      const scaleY = rowsOut / windowH
      const sampleY = windowH / rowsOut
      const heightL = (fx: number, fy: number): number => sampleAnchorAt(anchorField.height, width, height, fx, fy)
      const windowLines: string[] = []
      for (let ry = 0; ry < rowsOut; ry += 1) {
        const fy = y0 + (ry + 0.5) * sampleY - 0.5
        let line = ''
        for (let rx = 0; rx < cols; rx += 1) {
          const fx = x0 + (rx + 0.5) * stepX - 0.5
          const h = heightL(fx, fy)
          const code = classifyTerrainCode(h, heightL(fx - stepX, fy), heightL(fx + stepX, fy), heightL(fx, fy - sampleY), heightL(fx, fy + sampleY), effectiveSea, landBand, mountainAt)
          let ch = terrainGlyph(code, h)
          /** 河流/矿产/国界标志取最近的整格（用全图同一套标志位数组）。 */
          const gx = Math.max(0, Math.min(width - 1, Math.round(fx)))
          const gy = Math.max(0, Math.min(height - 1, Math.round(fy)))
          const flags = sampleCell(gx, gy, 1, 1)
          if (flags.river) ch = '='
          if (flags.mineral && !flags.border) ch = '*'
          if (flags.border) ch = ch === '=' ? '+' : '|'
          line += ch
        }
        windowLines.push(line)
      }
      void scaleY
      return windowLines.join('\n')
    }
    /** 窗口密度最高点（矿 / 国界）。 */
    const densestCenter = (kind: 'mineral' | 'border', radius: number): { x: number; y: number } | null => {
      const step = Math.max(2, Math.round(width / 40))
      let best: { x: number; y: number; score: number } | null = null
      for (let y = radius; y < height - radius; y += step) {
        for (let x = radius; x < width - radius; x += step) {
          let score = 0
          for (let yy = y - radius; yy <= y + radius; yy += 1) {
            /** 与 sampleCell 同一套标志位数组（不再拼字符串查 Set）。 */
            const flags = kind === 'mineral' ? flagMineral : flagBorder
            const rowBase = yy * width
            for (let xx = Math.max(0, x - radius); xx <= Math.min(width - 1, x + radius); xx += 1) {
              if (flags[rowBase + xx] === 1) score += 1
            }
          }
          if (best === null || score > best.score) best = { x, y, score }
        }
      }
      return best === null || best.score === 0 ? null : { x: best.x, y: best.y }
    }
    /** 用户自定义重点区域优先（自主编辑格子粗细）；否则自动检测。 */
    if (Array.isArray(input.focusRegions) && input.focusRegions.length > 0) {
      for (const region of input.focusRegions) {
        const cx = Math.max(0, Math.min(width - 1, Math.floor(region.x)))
        const cy = Math.max(0, Math.min(height - 1, Math.floor(region.y)))
        const radius = Math.max(2, Math.min(200, Math.floor(region.radius ?? Math.round(width / 24))))
        const cols = Math.max(10, Math.min(160, Math.floor(region.detail ?? Math.min(60, aw))))
        focusMaps.push({ kind: 'custom', name: region.name ?? '自定义区域', x: cx, y: cy, ascii: renderWindow(cx, cy, radius, cols) })
      }
    } else {
      for (let index = 0; index < nationSeeds.length; index += 1) {
        const seed = nationSeeds[index]
        focusMaps.push({ kind: 'capital', name: '首都 ' + (index + 1), x: seed.x, y: seed.y, ascii: renderWindow(seed.x, seed.y, Math.max(8, Math.round(width / 24)), Math.min(60, aw)) })
      }
      const mineralCenter = densestCenter('mineral', Math.max(4, Math.round(width / 50)))
      if (mineralCenter !== null) focusMaps.push({ kind: 'economy', name: '经济中心（矿密集）', x: mineralCenter.x, y: mineralCenter.y, ascii: renderWindow(mineralCenter.x, mineralCenter.y, Math.max(8, Math.round(width / 24)), Math.min(60, aw)) })
      const borderCenter = densestCenter('border', Math.max(4, Math.round(width / 50)))
      if (borderCenter !== null) focusMaps.push({ kind: 'border', name: '国界密集段', x: borderCenter.x, y: borderCenter.y, ascii: renderWindow(borderCenter.x, borderCenter.y, Math.max(8, Math.round(width / 24)), Math.min(60, aw)) })
    }
    /** 国界 ASCII（80×40）：数字=国家编号，| = 边界。 */
    const stepXB = Math.max(1, Math.floor(width / 80))
    const stepYB = Math.max(1, Math.floor(height / 40))
    const borderLines: string[] = []
    for (let y = 0; y < height; y += stepYB) {
      let line = ''
      for (let x = 0; x < width; x += stepXB) {
        const own = nationsGrid()[y][x]
        if (own < 0) { line += ' '; continue }
        let boundary = false
        const yEnd = Math.min(y + stepYB, height)
        const xEnd = Math.min(x + stepXB, width)
        for (let yy = y; yy < yEnd && !boundary; yy += 1) {
          for (let xx = x; xx < xEnd && !boundary; xx += 1) {
            const n0 = nationsGrid()[yy][xx]
            if (n0 < 0) continue
            const rowBase = yy * width
            const nr = topology === 'sphere' ? nationFlat[rowBase + (xx + 1 === width ? 0 : xx + 1)] : xx + 1 < width ? nationFlat[rowBase + xx + 1] : -1
            const nd = yy + 1 < height ? nationFlat[rowBase + width + xx] : -1
            if ((nr >= 0 && nr !== n0) || (nd >= 0 && nd !== n0)) boundary = true
          }
        }
        line += boundary ? '|' : String(own % 10)
      }
      borderLines.push(line)
    }
    /** 只在生成时才加这个键（undefined 会让宿主判「value is not lossless JSON」）。 */
    return { ...result, ascii: lines.join('\n'), asciiBorders: borderLines.join('\n'), ...(focusMaps.length > 0 ? { focusMaps } : {}) }
  }
  return result
}

/**
 * 统计国家数（去重）。
 *
 * @param nations - 归属网格
 * @returns 国家数
 */

function seedsOfNations(nations: number[][]): number {
  const set = new Set<number>()
  for (const row of nations) for (const cell of row) if (cell >= 0) set.add(cell)
  return set.size
}

/**
 * 数占用到陆地的国家数（扫扁平数组版）。
 *
 * 统计只需要「出现了哪些编号」，与网格形状无关；`toGrid` 展开二维再 flat 一遍
 * 实测 16.0 ms（25.9 万格建 720 个行数组 + 一次 flat），直接扫 Int16Array 只要 2.3 ms。
 *
 * @param nationFlat - 扁平国家归属（-1 = 无主）
 * @returns 实际占用到格子的国家数
 */
function countNationsFlat(nationFlat: Int16Array): number {
  const set = new Set<number>()
  for (let index = 0; index < nationFlat.length; index += 1) {
    const value = nationFlat[index]
    if (value >= 0) set.add(value)
  }
  return set.size
}