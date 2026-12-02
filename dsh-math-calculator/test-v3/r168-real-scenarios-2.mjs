/** 真实场景多域锚点守护 2（r168，第十七批压测）。
 *
 * 第十七批以 20 条物理/化学/天文/金融/概率/统计/内核场景压测，全部通过、无缺陷。
 * 注：单摆用例必须写成 2*pi*sqrt(1 m / (9.81 m/s^2))——不加括号时 mathjs 左结合
 * 解析为 ((1m)/(9.81m))/s² 得到 Hz²，sqrt 后成 Hz，那是表达式歧义而非产品缺陷。
 * ⚠ 断言对象是用户可见 result 正文。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r168-'))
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
  return String(r && r.result !== undefined ? r.result : '')
}
const E = (expression) => ({ operation: 'evaluate', expression })
const K = (capability, extra) => ({ operation: 'kernel', capability, ...extra })

try {
  // ---- 物理 ----
  let s = await run(E('2*pi*sqrt(1 m / (9.81 m/s^2))'))
  assert('单摆 T → 2.00606668 s', /2\.00606668 s/.test(s) && !/Hz/.test(s), s)
  s = await run(E('8.9875517923e9 N*m^2/C^2 * 1e-6 C * 2e-6 C / (0.1 m)^2'))
  assert('库仑力 → 1.7975 N', /1\.79751/.test(s) && /N/.test(s), s)
  s = await run(E('sqrt(1.4 * 287 J/(kg*K) * 293 K)'))
  assert('声速 → 343.11 m/s', /343\.11/.test(s) && /m \/ s/.test(s), s)
  s = await run(E('sqrt(2 * 6.674e-11 m^3/(kg*s^2) * 5.972e24 kg / 6.371e6 m)'))
  assert('逃逸速度 → 11185.7 m/s', /11185\.7/.test(s) && /m \/ s/.test(s), s)

  // ---- 化学 ----
  s = await run(E('0.5 mol / (2 L)'))
  assert('摩尔浓度 → 0.25 mol/L', /0\.25 mol \/ L/.test(s), s)
  s = await run(E('1 mol * 8.314 J/(mol*K) * 298 K / 101325 Pa'))
  assert('理想气体 → 24.4517 L', /24\.4517/.test(s), s)

  // ---- 金融 / 单位 ----
  s = await run(E('1000 * (1 + 0.05)^10'))
  assert('复利 → 1628.89', /1628\.89/.test(s), s)
  s = await run({ operation:'units', unitValue:300, unitFrom:'K', unitTo:'degC' })
  assert('300 K → 26.85 degC', /26\.85 degC/.test(s), s)
  s = await run({ operation:'units', unitValue:1, unitFrom:'bar', unitTo:'psi' })
  assert('1 bar → 14.5038 psi', /14\.5037/.test(s) && /psi/.test(s), s)
  s = await run(E('1 eV to J'))
  assert('1 eV → 1.602e-19 J', /1\.6021/.test(s) && /J/.test(s), s)

  // ---- 概率分布 ----
  s = await run({ operation:'dist', distribution:'poisson', params:[2], x:3 })
  assert('泊松 λ=2 P(X=3) → 0.18044704', /0\.18044704/.test(s), s)
  s = await run({ operation:'dist', distribution:'exponential', params:[0.5], x:2 })
  assert('指数 λ=0.5 CDF(2) → 0.63212056', /0\.63212056/.test(s), s)
  s = await run({ operation:'dist', distribution:'chisquare', params:[3], x:5 })
  assert('卡方 df=3 CDF(5) → 0.82820286', /0\.82820286/.test(s), s)

  // ---- 统计回归 ----
  s = await run({ operation:'regression', data:[1,2,3,4], dataY:[2.1,3.9,6.2,7.8], degree:1 })
  assert('线性回归 y≈1.94x', /1\.94/.test(s) && /R² = 0\.99/.test(s), s)

  // ---- 光学（方程，含伪解 v=0）----
  s = await run({ operation:'solve', equation:'1/v = 1/0.1 - 1/0.3' })
  assert('透镜 1/v=1/0.1-1/0.3 含 v=0.15', /0\.15/.test(s), s)

  // ---- Python 内核 ----
  s = await run(K('integrate', { expr:'x^2', var:'x', from:0, to:1 }))
  assert('内核 integrate x^2[0,1] → 1/3(0.3333)', /0\.3333|1\/3/.test(s), s)
  s = await run(K('combinatorics', { op:'nCr', n:10, k:3 }))
  assert('内核 C(10,3) → 120', /120/.test(s), s)
  s = await run(K('number_theory', { op:'factor', n:360 }))
  assert('内核 factor(360) → 2^3×3^2×5', /2\^3/.test(s) && /3\^2/.test(s), s)
  s = await run(K('finance', { op:'black_scholes', spot:100, strike:100, time:1, rate:0.05, volatility:0.2, optionType:'call' }))
  assert('内核 BS call → 10.4506', /10\.4506/.test(s), s)
  s = await run(K('finance', { op:'npv', rate:0.1, cashflows:[-1000,500,500,500] }))
  assert('内核 NPV 10% → 243.42', /243\.42/.test(s), s)

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  FAIL ' + f); process.exit(1) }
} catch (e) {
  console.error('r168 崩溃：', e && e.stack ? e.stack : e)
  process.exit(1)
}
process.exit(fails.length ? 1 : 0)
