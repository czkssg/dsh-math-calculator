/** 单位显示归约守护（r165，第十四批压测）。
 *
 * 背景：mathjs 常把复合单位挑成冷门单一名（foe=1e44 J、erauDonumOttoman=奥斯曼面积），
 * 旧实现用黑名单 OBSCURE_NAMES 枚举抓，永远追不上（第 5 次复发）。
 * 修复改为反向白名单：单一具名 + 有标准写法 + 不在常用单位保护集 → 归约。
 *
 * ⚠ 断言的正确对象是**用户可见的 result 正文**（已按 displayPrecision 截断），
 * 不是 value 数据通道（Unit 分支保留 BigNumber 全精度，如 1 km/h 会给 65 位）。
 * 本套件成对守护：冷门单一名必须归约成标准写法；常见单位与用户显式 to 绝不能被改。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-unit-display-'))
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
  // ---- 静态：判据已从黑名单改为反向白名单 ----
  const src = readFileSync(join(root, 'src', 'core', 'format.ts'), 'utf8')
  assert('新增常用单位保护集 COMMON_DISPLAY_UNITS', /const COMMON_DISPLAY_UNITS = new Set<string>/.test(src))
  assert('判据含 isUnknownNamed 反向白名单', /isUnknownNamed\s*=/.test(src) && /!COMMON_DISPLAY_UNITS\.has\(shown\)/.test(src))
  assert('标准表补齐面积 m^2 键', /'0,2,0,0,0,0,0,0,0':\s*'m\^2'/.test(src))
  assert('标准表补齐体积 m^3 键', /'0,3,0,0,0,0,0,0,0':\s*'m\^3'/.test(src))

  // ---- 冷门单一名 → 标准写法（曾经复发的真实表达式，看 result 正文）----
  const a = await ev('10 kN/m * (6 m)^2 / 8')
  assert('10 kN/m*(6m)^2/8 不含 foe', !/foe/i.test(a), a)
  assert('10 kN/m*(6m)^2/8 归约为 J 且已截断', /J\b/.test(a) && a.length < 20, a)

  const b = await ev('45 kN*m')
  assert('45 kN*m 不含 foe', !/foe/i.test(b), b)
  assert('45 kN*m 归约为能量单位', /J\b|kJ/.test(b), b)

  const c = await ev('(6 m)^2')
  assert('(6 m)^2 不含 erauDonumOttoman', !/erau/i.test(c), c)
  assert('(6 m)^2 归约为 m^2', /m\^2/.test(c), c)

  // ---- 常见单位与用户显式 to 绝不能被改（成对放行）----
  const d = await ev('1 kN*m')
  assert('1 kN*m 保持 kJ/J（非冷门单位）', /kJ|J\b/.test(d) && !/foe/i.test(d), d)

  const e = await ev('45 kJ')
  assert('45 kJ 原样保留', /^45 kJ$/.test(e.trim()), e)

  const f = await ev('45000 J')
  assert('45000 J 归约成 45 kJ', /45 kJ/.test(f), f)

  const g = await ev('10 N/m * 36 m^2 / 8')
  assert('10 N/m*36m^2/8 = 45 J', /45 J\b/.test(g), g)

  const h = await ev('10 kN/m')
  assert('10 kN/m 复合单位保留 kN', /kN/.test(h) && !/foe/i.test(h), h)

  const k = await ev('1 kg/m^3')
  assert('1 kg/m^3 保留密度单位', /kg/.test(k) && /m\^3/.test(k) && !/erau/i.test(k), k)

  const l = await ev('45 kN*m to J')
  assert('用户显式 to J 生效', /J\b/.test(l) && !/foe/i.test(l), l)

  // ---- 速度单位：数值必须正确且正文已截断（czxxl 污染不能带偏数值）----
  const m1 = await ev('1 km/h')
  const mNum = parseFloat(m1)
  assert('1 km/h 数值 = 0.27777778 m/s', Math.abs(mNum - 0.27777778) < 1e-6, m1)
  assert('1 km/h 正文已截断（无 65 位小数）', m1.length < 25 && !/foe|czxxl|erau/i.test(m1), m1)

  const m2 = await ev('60 km/h')
  assert('60 km/h 数值 = 16.66666667 m/s', Math.abs(parseFloat(m2) - 16.66666667) < 1e-5 && m2.length < 25, m2)
} catch (err) {
  fails.push('runtime error :: ' + String(err && err.stack ? err.stack : err))
  console.log('  FAIL runtime error :: ' + String(err))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const x of fails) console.log('  - ' + x); process.exit(1) }
process.exit(0)
