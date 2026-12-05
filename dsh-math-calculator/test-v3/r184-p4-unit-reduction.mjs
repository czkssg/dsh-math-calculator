/** 复合单位冷门单一名归约守护（r184，批次 1 · P4）。
 *
 * 背景：规划 docs/工作计划与规划_2026-12-05.md 曾拟「对带单位复合表达式
 * 拒绝并报 invalid_argument」（§6 拍板 6）。实测当前已编译 lib 中，
 * mathjs 挑出的冷门单一名（foe=1e44 J、raddose、Ba）已由
 * format.ts 的 normalizeDisplayedUnit + rebalanceUnitPrefix 归约成
 * 标准量纲，完整通道输出正确（3 kg*9.8 m/s^2*2 m → 58.8 J，ok=true）。
 *
 * 用户裁决（m00686）：按实测，补守护不拒绝——不改拒绝逻辑，只锁定
 * 现有正确行为。本套件成对断言：
 *  · 拒绝侧：冷门单一名不得出现在用户可见 result 正文，必须归约为标准量纲；
 *  · 放行侧：常见单位、纯数值表达式、用户显式 to 绝不能被改。
 *
 * ⚠ 断言对象是 result 正文（已按 displayPrecision 截断），非 value 数据通道。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-p4-unit-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
async function ev(expr, extra) {
  const r = await tool.execute({ operation: 'evaluate', expression: expr, ...(extra || {}) }, {})
  const text = String(r && r.result !== undefined ? r.result : (r && r.value !== undefined ? r.value : ''))
  return text
}

try {
  // ---- 静态：归约判据在场且未被改动 ----
  const src = readFileSync(join(root, 'src', 'core', 'format.ts'), 'utf8')
  assert('判据 isUnknownNamed 反向白名单在场', /isUnknownNamed\s*=/.test(src))
  assert('常用保护集 COMMON_DISPLAY_UNITS 在场', /const COMMON_DISPLAY_UNITS = new Set<string>/.test(src))
  assert('标准量纲表 STANDARD_DIMENSION_UNITS 在场', /const STANDARD_DIMENSION_UNITS/.test(src))
  assert('单位重整 rebalanceUnitPrefix 在场', /function rebalanceUnitPrefix/.test(src))

  // ---- 拒绝侧：冷门单一名必须归约，不得出现在 result 正文 ----
  const a = await ev('3 kg*9.8 m/s^2*2 m')
  assert('3 kg*9.8 m/s^2*2 m 不含 foe', !/foe/i.test(a), a)
  assert('3 kg*9.8 m/s^2*2 m 归约为 58.8 J', /58\.8\s*J\b/.test(a), a)

  const b = await ev('1 N*m')
  assert('1 N*m 不含 foe', !/foe/i.test(b), b)
  assert('1 N*m 归约为 1 J', /1\s*J\b/.test(b), b)

  const c = await ev('1 J/g')
  assert('1 J/g 不含 raddose', !/raddose/i.test(c), c)
  assert('1 J/g 归约为 m^2 / s^2', /m\^2\s*\/\s*s\^2/.test(c), c)

  const d = await ev('1 N/m^2')
  assert('1 N/m^2 不含 Ba', !/ba\b/i.test(d), d)
  assert('1 N/m^2 归约为 1 Pa', /1\s*Pa\b/.test(d), d)

  const e = await ev('1 J/s')
  assert('1 J/s 归约为 1 W', /1\s*W\b/.test(e), e)

  // ---- 放行侧：常见单位 / 纯数值 / 用户显式 to 不被改 ----
  const f = await ev('1 kg*m/s^2')
  assert('1 kg*m/s^2 保留 N', /1\s*N\b/.test(f) && !/foe/i.test(f), f)

  const g = await ev('5 m/s')
  assert('5 m/s 数值 = 5', Math.abs(parseFloat(g) - 5) < 1e-6, g)
  assert('5 m/s 正文含 m/s 且无冷门名', /m\s*\/\s*s/.test(g) && !/foe|raddose|ba\b/i.test(g), g)

  const h = await ev('45 kJ')
  assert('45 kJ 原样保留', /^45\s*kJ$/.test(h.trim()), h)

  const i = await ev('1 kg/m^3')
  assert('1 kg/m^3 密度单位保留', /kg/.test(i) && /m\^3/.test(i), i)

  const j = await ev('10 hp to kW')
  assert('用户显式 to kW 保留（约 7.457 kW）', /7\.45[0-9]*\s*kW/.test(j), j)

  // ---- 纯数值表达式不受单位归约影响 ----
  const k = await ev('2 + 3')
  assert('纯数值 2 + 3 = 5', /5$/.test(k.trim()), k)
} catch (err) {
  fails.push('runtime error :: ' + String(err && err.stack ? err.stack : err))
  console.log('  FAIL runtime error :: ' + String(err))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const x of fails) console.log('  - ' + x); process.exit(1) }
process.exit(0)
