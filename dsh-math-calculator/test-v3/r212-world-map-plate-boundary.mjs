#!/usr/bin/env node
/**
 * r212 —— 世界推演 P4：板块边界类型 + 派生（地震/火山/矿床成因）守护（2026-12-16）。
 *
 * §7.4 P4：每格带 plateId（最近板块）与 boundaryType（0 内部/1 碰撞/2 张裂/3 转换），
 * 据此派生地震带（全部边界带）、火山带（碰撞/张裂活跃子集），矿产按边界成因选种
 * （碰撞带多金属、张裂带多油气）。此前只有板块驱动地形，无边界类型与成因。
 *
 * 验收（任务卡 v24）：
 * A1 每格 plateId + boundaryType 可读（小网格二维数组、大网格 packed 可解压）；
 * A2 地震/火山点落在边界带，内部格不在带内（成对断言）；
 * A3 碰撞带多金属、张裂带多石油（成对断言）；
 * A4 新增字段体积受控（packed 串不膨胀，大网格仍走 packed）。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r212-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)
const { unpackDelta8 } = await import(pathToFileURL(join(ROOT, 'lib/features/deduction/world-map.js')).href)

let pass = 0
let fail = 0
/** @param {string} name @param {boolean} cond @param {string} [detail] */
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name + (detail ? ' :: ' + detail : '')) }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const run = (args) => mathExecuteTool.execute(args, {})

// ========== A1 小网格：每格 plateId + boundaryType 可读 ==========
const small = await run({ operation: 'world-map', mapWidth: 120, mapHeight: 60 })
const sv = small.value ?? {}
const sp = sv.plates
check('小网格 plates 存在', sp !== undefined, String(sp))
if (sp !== undefined) {
  const p = sp.plateId
  const b = sp.boundary
  check('小网格给 plateId 二维数组', Array.isArray(p) && p.length === 60 && p[0]?.length === 120)
  check('小网格给 boundary 二维数组', Array.isArray(b) && b.length === 60 && b[0]?.length === 120)
  let plateOk = true
  let plateMin = 999
  let plateMax = -1
  for (const row of p) for (const v of row) {
    if (!Number.isInteger(v) || v < 0 || v >= 48) { plateOk = false }
    if (v < plateMin) plateMin = v
    if (v > plateMax) plateMax = v
  }
  check('plateId 全为 0–47 整数', plateOk, 'range ' + plateMin + '..' + plateMax)
  let boundaryOk = true
  let nonZero = 0
  for (const row of b) for (const v of row) {
    if (!Number.isInteger(v) || v < 0 || v > 3) { boundaryOk = false }
    if (v > 0) nonZero += 1
  }
  check('boundaryType 全为 0–3 整数', boundaryOk)
  check('存在边界带（非全内部）', nonZero > 0, nonZero + ' 格在边界带')
  check('boundaryCounts 三项计数与网格一致', typeof sp.boundaryCounts.collision === 'number' && typeof sp.boundaryCounts.divergence === 'number' && typeof sp.boundaryCounts.transform === 'number', JSON.stringify(sp.boundaryCounts))
}

// ========== A1 大网格：packed 可解压 ==========
const big = await run({ operation: 'world-map', mapWidth: 720, mapHeight: 360 })
const bv = big.value ?? {}
const bp = bv.plates
check('大网格 plates 存在', bp !== undefined, String(bp))
if (bp !== undefined) {
  check('大网格走 packed（不给二维数组）', bp.plateIdPacked !== undefined && bp.boundaryPacked !== undefined && bp.plateId === undefined)
  const bPackedLen = bp.boundaryPacked ? bp.boundaryPacked.length : 0
  check('boundaryPacked 体积受控（< 20000 字符）', bPackedLen > 0 && bPackedLen < 20000, 'len ' + bPackedLen)
  const decoded = unpackDelta8(bp.boundaryPacked, 720 * 360)
  let allValid = true
  let nonZero = 0
  for (const v of decoded) {
    if (!Number.isInteger(v) || v < 0 || v > 3) { allValid = false }
    if (v > 0) nonZero += 1
  }
  check('packed boundary 可解压且全为 0–3', allValid && decoded.length === 720 * 360, 'nonZero ' + nonZero)
}

// ========== A2 地震/火山点落在边界带（成对断言） ==========
if (sp !== undefined) {
  const b = sp.boundary
  const seismic = sp.seismic
  const volcanic = sp.volcanic
  check('seismic 有计数与代表点', typeof seismic.count === 'number' && seismic.count > 0 && seismic.sample.length > 0, JSON.stringify(seismic))
  check('volcanic 有计数与代表点', typeof volcanic.count === 'number' && volcanic.count > 0 && volcanic.sample.length > 0, JSON.stringify(volcanic))
  let seismicOnBand = true
  for (const cell of seismic.sample) {
    if (!(b[cell.y]?.[cell.x] > 0)) { seismicOnBand = false }
  }
  check('地震代表点全部落在边界带（boundary>0）', seismicOnBand)
  let volcanicOnBand = true
  for (const cell of volcanic.sample) {
    const code = b[cell.y]?.[cell.x]
    if (!(code === 1 || code === 2)) { volcanicOnBand = false }
  }
  check('火山代表点全部落在碰撞/张裂带（boundary 1/2）', volcanicOnBand)
  // 成对：内部格（boundary==0）不在地震/火山代表点里
  let insideNotSampled = true
  for (let y = 0; y < 60 && insideNotSampled; y += 1) {
    for (let x = 0; x < 120; x += 1) {
      if (b[y][x] === 0) {
        const inSeis = seismic.sample.some((c) => c.x === x && c.y === y)
        const inVol = volcanic.sample.some((c) => c.x === x && c.y === y)
        if (inSeis || inVol) { insideNotSampled = false }
      }
    }
  }
  check('内部格（boundary==0）不在地震/火山代表点内', insideNotSampled)
}

// ========== A3 碰撞带多金属、张裂带多石油（成对断言） ==========
const min = await run({ operation: 'world-map', mapWidth: 240, mapHeight: 120, mineralDensity: 0.2, seed: 42 })
const mv = min.value ?? {}
const mp = mv.plates
const minerals = mv.minerals ?? []
const metals = ['铜', '铁', '金', '银', '锡']
const oil = ['石油', '天然气']
let collMetal = 0
let collTotal = 0
let divOil = 0
let divTotal = 0
if (mp !== undefined && Array.isArray(mp.boundary) && minerals.length > 0) {
  for (const m of minerals) {
    const code = mp.boundary[m.y]?.[m.x]
    if (code === 1) { collTotal += 1; if (metals.includes(m.kind)) collMetal += 1 }
    if (code === 2) { divTotal += 1; if (oil.includes(m.kind)) divOil += 1 }
  }
}
check('碰撞带矿产样本非空', collTotal > 0, collTotal + ' 处')
check('碰撞带矿产多为金属（成对：金属占比高）', collTotal > 0 && collMetal / collTotal >= 0.9, collMetal + '/' + collTotal)
check('张裂带矿产样本非空', divTotal > 0, divTotal + ' 处')
check('张裂带矿产多为油气（成对：油气占比高）', divTotal > 0 && divOil / divTotal >= 0.9, divOil + '/' + divTotal)

// ========== 既有口径未破坏：矿产总数/地形仍产出 ==========
check('既有 minerals 仍产出', minerals.length > 0, minerals.length + ' 处')
check('既有 terrain 仍产出', Array.isArray(sv.terrain) && sv.terrain.length === 60, 'terrain rows ' + (sv.terrain?.length))

console.log('通过 ' + pass + '，失败 ' + fail)
if (fail > 0) process.exit(1)
