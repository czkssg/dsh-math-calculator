/** 真实场景多域锚点守护（r167，第十六批压测）。
 *
 * 背景：第十六批以 20 条真实工程/电学/运动/代数/概率/线代/内核场景压测，全部通过、无缺陷；
 * 本套件把这些锚点固化，防未来回归。
 * ⚠ 断言对象是用户可见 result 正文（displayPrecision 截断），不是 value 数据通道。
 * 其中 2 条走 Python 内核（linalg eig / special erfc），无内核时自动降级——此处断言内核输出。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r167-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
async function run(args) {
  const r = await tool.execute(args, {})
  return String(r && r.result !== undefined ? r.result : (r && r.value !== undefined ? r.value : ''))
}
const E = (expression) => ({ operation: 'evaluate', expression })
const K = (capability, extra) => ({ operation: 'kernel', capability, ...extra })

try {
  // ---- 单位链：显示必须是标准复合单位，不得被冷门单一名污染 ----
  let s = await run(E('10 kN/m^2 * 2 m^2'))
  assert('10 kN/m^2*2m^2 → 20 kN', /20 kN/.test(s), s)
  s = await run(E('5 N * 3 m'))
  assert('5 N*3 m → 15 J', /15 J/.test(s), s)
  s = await run(E('2 kg * 3 m/s^2'))
  assert('2 kg*3 m/s^2 → 6 N', /6 N/.test(s), s)
  s = await run(E('1000 kg/m^3 * 0.01 m^3'))
  assert('1000 kg/m^3*0.01m^3 → 10 kg', /10 kg/.test(s), s)
  s = await run(E('1 kW * 3600 s'))
  assert('1 kW*3600 s → 3.6 MJ', /3\.6 MJ/.test(s), s)
  s = await run(E('2000 W / 220 V'))
  assert('2000 W/220 V → 9.09 A', /9\.09/.test(s) && /A/.test(s), s)
  s = await run(E('50 km / (0.5 h)'))
  assert('50 km/0.5 h → 27.7778 m/s（速度归约 m/s）', /27\.7777/.test(s) && /m \/ s/.test(s), s)
  s = await run(E('1.5 m^2 * 2 m'))
  assert('1.5 m^2*2 m → 3 m^3', /3 m\^3/.test(s), s)

  // ---- 代数 / 三角 / 大数 ----
  s = await run({ operation: 'solve', equation: '3x+7=22' })
  assert('3x+7=22 → x=5', /x = 5/.test(s), s)
  s = await run({ operation: 'solve', equation: 'x^2-6x+5=0' })
  assert('x^2-6x+5=0 → 1 与 5', /x = 1/.test(s) && /x = 5/.test(s), s)
  s = await run({ operation: 'solve', equation: 'exp(x)=10' })
  assert('exp(x)=10 → 2.302585093', /2\.302585/.test(s), s)
  s = await run(E('sin(pi/6) + cos(pi/3)'))
  assert('sin(pi/6)+cos(pi/3) → 1', /(^|\D)1($|\D)/.test(s), s)
  s = await run(E('2^100'))
  assert('2^100 → 1267650600228229401496703205376', s.replace(/,/g, '').includes('1267650600228229401496703205376'), s)

  // ---- 概率分布 ----
  s = await run({ operation: 'dist', distribution: 'normal', params: [10, 2], x: 14 })
  assert('正态(10,2) CDF(14) → 0.97724987', /0\.97724987/.test(s), s)
  s = await run({ operation: 'dist', distribution: 'binomial', params: [10, 0.5], x: 5 })
  assert('二项(10,0.5) P(X=5) → 0.24609375', /0\.24609375/.test(s), s)

  // ---- 线代 ----
  s = await run({ operation: 'matrix', matrix: [[4, 7], [2, 6]], method: 'det' })
  assert('det [[4,7],[2,6]] → 10', /行列式 10/.test(s), s)
  s = await run({ operation: 'matrix', matrix: [[4, 7], [2, 6]], method: 'inverse' })
  const inv = await tool.execute({ operation: 'matrix', matrix: [[4, 7], [2, 6]], method: 'inverse' }, {})
  const iv = inv && inv.value && inv.value.inverse
  assert('inverse [[4,7],[2,6]] → [[0.6,-0.7],[-0.2,0.4]]',
    Array.isArray(iv) && Math.abs(iv[0][0] - 0.6) < 1e-9 && Math.abs(iv[0][1] + 0.7) < 1e-9
    && Math.abs(iv[1][0] + 0.2) < 1e-9 && Math.abs(iv[1][1] - 0.4) < 1e-9, JSON.stringify(iv))

  // ---- 回归 ----
  s = await run({ operation: 'regression', data: [0, 1, 2, 3], dataY: [0, 1, 4, 9], degree: 2 })
  assert('二次回归 y~x^2 R²=1', /R² = 1/.test(s) && /x\^2/.test(s), s)

  // ---- Python 内核 ----
  s = await run(K('linalg', { op: 'eig', matrix: [[4, 1], [2, 3]] }))
  assert('内核 eig [[4,1],[2,3]] → 5.0, 2.0', /5(\.0)?,?\s*2(\.0)?/.test(s), s)
  s = await run(K('special', { op: 'erfc', x: 1 }))
  assert('内核 erfc(1) → 0.157299207050285', /0\.157299207050285/.test(s), s)

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1) }
} catch (e) {
  console.error('r167 崩溃：', e && e.stack ? e.stack : e)
  process.exit(1)
}
process.exit(fails.length ? 1 : 0)
