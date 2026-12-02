/** 单位前缀重整守护（r166，第十五批压测）。
 *
 * 背景：mathjs 用固定前缀输出，导致 0.5*1500kg*(100km/h)^2 = 0.5787 MJ（尾数<1）。
 * 修复：normalizeDisplayedUnit 先调 rebalanceUnitPrefix，把尾数重排到 [1,1000) 的 SI 前缀；
 * 但若单位名已是该量纲标准写法（如显式 to J 得到的 J），必须原样保留——否则 1 kWh to J 会被改成 3.6 MJ。
 *
 * ⚠ 断言对象是用户可见 result 正文（按 displayPrecision 截断），不是 value 数据通道。
 * 成对守护：该重整的必须重整；显式 to / 已标准单位绝不能被改。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-unit-prefix-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
async function run(op, extra) {
  const r = await tool.execute({ operation: op, ...(extra || {}) }, {})
  return String(r && r.result !== undefined ? r.result : (r && r.value !== undefined ? r.value : ''))
}

try {
  // ---- 静态：rebalanceUnitPrefix 已存在且被 normalizeDisplayedUnit 调用 ----
  const src = readFileSync(join(root, 'src', 'core', 'format.ts'), 'utf8')
  assert('新增 SI_PREFIX_TIERS', /SI_PREFIX_TIERS/.test(src))
  assert('新增 rebalanceUnitPrefix 导出函数', /export function rebalanceUnitPrefix\b/.test(src))
  assert('normalizeDisplayedUnit 调 rebalanceUnitPrefix', /rebalanceUnitPrefix\(text, unit\)/.test(src))
  assert('含 unitStr === expected 保护（显式 to 不被重整）', /unitStr === expected\)\s*return text/.test(src))

  // ---- 该重整的：尾数 < 1 的大前缀 → 降到合适前缀 ----
  const k = await run('evaluate', { expression: '0.5 * 1500 kg * (100 km/h)^2' })
  assert('动能 (100km/h) 显示为 578.7 kJ', /578\.7/.test(k) && /kJ/.test(k) && !/MJ/.test(k) && !/0\.5787/.test(k), k)

  const j = await run('units', { unitValue: 1, unitFrom: 'kWh', unitTo: 'J' })
  assert('显式 to J：1 kWh → 3600000 J 不被改', /3600000/.test(j) && !/MJ/.test(j) && !/kJ/.test(j), j)

  // ---- 已标准单位、尾数在区间内：不动 ----
  const e1 = await run('evaluate', { expression: '45 kN*m' })
  assert('45 kN*m → 45 kJ（尾数在区间不动）', /45/.test(e1) && /kJ/.test(e1) && !/foe/.test(e1), e1)

  const e2 = await run('evaluate', { expression: '1 km/h' })
  assert('1 km/h → 0.27777778 m / s（不越界不动）', /0\.2777777/.test(e2) && /m \/ s/.test(e2), e2)

  // ---- 非单位锚点：确认第十五批其余 17 条正常算（挑稳定、不依赖内核的）----
  const t1 = await run('evaluate', { expression: '98.6 degF to degC' })
  assert('98.6 degF → 37 degC', /37/.test(t1) && /degC/.test(t1), t1)
  const t2 = await run('evaluate', { expression: '1 nmi to m' })
  assert('1 nmi → 1852 m', /1852/.test(t2), t2)
  const t3 = await run('evaluate', { expression: '1 barrel to L' })
  assert('1 barrel → 158.987 L', /158\.9/.test(t3) && /L/.test(t3), t3)
  const t4 = await run('solve', { expression: '3x^2-5x+2=0' })
  assert('3x^2-5x+2=0 含根 2/3 与 1', /0\.6666/.test(t4) && /\b1\b/.test(t4), t4)

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1) }
} catch (e) {
  console.error('r166 崩溃：', e && e.stack ? e.stack : e)
  process.exit(1)
}
process.exit(fails.length ? 1 : 0)
