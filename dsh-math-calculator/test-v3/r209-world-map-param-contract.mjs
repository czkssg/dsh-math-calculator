#!/usr/bin/env node
/**
 * r209 —— 世界推演 P2：world-map 参数契约守护（2026-12-16）。
 *
 * §7.6 第 3 条/缺陷 A（P2）：world-map 的参数直接决定网格大小与耗时，
 * 拼错的键（如 mapWidht）或嵌套结构（如 worldMap）此前被静默忽略、
 * ok=true 但按默认值算，调用方以为生效。现在在 dispatch 的 world-map 分支
 * 用白名单校验：白名单外的非 undefined 键明确抛 unknown_argument。
 * 工具级全局键（precision/displayPrecision/saveAs 等）不属 world-map 参数，
 * 必须放行，否则合法调用会被误拒。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r209-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)

let pass = 0
let fail = 0
/** 记录一条断言。 @param {string} name @param {boolean} cond @param {string} [detail] */
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name + (detail ? ' :: ' + detail : '')) }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const run = (args) => mathExecuteTool.execute(args, {})

// ========== 拼错键被拒 ==========
{
  const r = await run({ operation: 'world-map', mapWidht: 300 })
  check('mapWidht 被拒（ok=false）', r.ok === false, 'ok=' + r.ok)
  check('mapWidht 错误类型 unknown_argument', r.error?.type === 'unknown_argument', String(r.error?.type))
  check('mapWidht 拒绝提示点名参数', /mapWidht/.test(String(r.error?.message ?? '') + String(r.notice ?? '')), String(r.error?.message).slice(0, 120))
}

// ========== 嵌套结构被拒 ==========
{
  const r = await run({ operation: 'world-map', worldMap: { width: 100, height: 50 } })
  check('worldMap 嵌套被拒（ok=false）', r.ok === false, 'ok=' + r.ok)
  check('worldMap 错误类型 unknown_argument', r.error?.type === 'unknown_argument', String(r.error?.type))
}

// ========== 合法参数放行 ==========
{
  const r1 = await run({ operation: 'world-map', mapWidth: 120 })
  check('mapWidth 合法放行（ok=true）', r1.ok === true, 'ok=' + r1.ok)
  check('mapWidth 结果含网格尺寸', /网格 120/.test(String(r1.result ?? '')), String(r1.result ?? '').slice(0, 60))
  const r2 = await run({ operation: 'world-map', mapHeight: 60 })
  check('mapHeight 合法放行（ok=true）', r2.ok === true, 'ok=' + r2.ok)
  const r3 = await run({ operation: 'world-map', mapSeed: 7, seaLevel: 0.6 })
  check('mapSeed+seaLevel 合法放行', r3.ok === true, 'ok=' + r3.ok)
}

// ========== 工具级全局键不误拒 ==========
{
  const r1 = await run({ operation: 'world-map', mapWidth: 120, precision: 32 })
  check('带全局 precision 不被误拒', r1.ok === true, 'ok=' + r1.ok)
  const r2 = await run({ operation: 'world-map', mapHeight: 60, displayPrecision: 4 })
  check('带全局 displayPrecision 不被误拒', r2.ok === true, 'ok=' + r2.ok)
  const r3 = await run({ operation: 'world-map', mapWidth: 120, saveAs: 'r209-map' })
  check('带全局 saveAs 不被误拒', r3.ok === true, 'ok=' + r3.ok)
}

// ========== 白名单内参数不被误拒（抽样边界键） ==========
{
  const r = await run({ operation: 'world-map', vertical: 'default', focusRegions: [{ name: 'x', x: 100, y: 50, radius: 8 }] })
  check('白名单内 vertical/focusRegions 不被误拒', r.ok === true, 'ok=' + r.ok)
}

console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
