/** 纯三次方程解不出来（2026-12-01）。
 *
 * 来源：压力测试第九批（蒸汽列车朋克 / 末日最小移动居所）。
 * 用户问「一万吨庇护所按 4:1:1 长宽高，尺寸多大」，写成 4*x*x*x = 10000，
 * 工具报「这个方程没有找到实数解」—— 可 x = 13.572088 明摆着是解。
 *
 * 根因两层：
 *   ① algebrite 的 roots 对纯三次式（x^3-8、x^3-2500）给的是 -2*(-1)^(1/3) 这类符号式，
 *      parseRootList 一个都认不出；旧逻辑只在 text 为空时才退 nroots，于是 values 为空 →
 *      误报「没有实数解」。
 *   ② nroots 的复数根带尾部省略号（1.732051...*i），parseComplex 的正则认不出，复根被丢。
 * 另外顺手修了提示文案：含复根不等于实数域无解（x^3=8 有实根 2）。
 *
 * 锚点：x^3 = 8 → 2、-1±1.732051i；4x^3 = 10000 → 13.572088；x^2+1 = 0 无实根。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r158-'))
process.env.DSH_MATH_CALC_LOG = 'off'

await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const run = (args) => tool.execute(args, {})
const text = (r) => String(r && r.result !== undefined ? r.result : '')
const notice = (r) => String(r && r.notice !== undefined ? r.notice : '')
const solve = (equation) => run({ operation: 'solve', equation, variable: 'x' })

console.log('\n纯三次方程能解（第九批的真缺陷）')
{
  const a = await solve('x^3 = 8')
  assert('x^3 = 8 不再报 no_solution', a.ok !== false, text(a).slice(0, 160))
  assert('x^3 = 8 给出实根 2', /x = 2([，,]|$)/.test(text(a)), text(a).slice(0, 160))
  assert('x^3 = 8 共 3 个根', /共 3 个/.test(text(a)), text(a).slice(0, 160))
  const b = await solve('4*x*x*x = 10000')
  assert('4x^3 = 10000 能解', b.ok !== false, text(b).slice(0, 160))
  assert('4x^3 = 10000 实根 = 13.572088', /13\.572088/.test(text(b)), text(b).slice(0, 160))
  const c = await solve('x^3 - 2500 = 0')
  assert('x^3 - 2500 = 0 与 4x^3 同解', /13\.572088/.test(text(c)), text(c).slice(0, 160))
  const d = await solve('x*x*x = 8')
  assert('x*x*x = 8 与 x^3 同解', /x = 2([，,]|$)/.test(text(d)), text(d).slice(0, 160))
}
console.log('\n复根的语义（含复根不等于实数域无解）')
{
  const a = await solve('x^3 = 8')
  assert('有实根时说明另有几个复根', /另有 2 个复数根/.test(notice(a)), notice(a))
  assert('有实根时不说「实数域内无解」', !/实数域内该方程无解/.test(notice(a)), notice(a))
  const b = await solve('x^2 + 1 = 0')
  assert('纯复根方程说明实数域无解', /实数域内该方程无解/.test(notice(b)), notice(b))
  assert('纯复根方程不给实根（结果里只有 i 项）', !/x = -?\d+(\.\d+)?([，,]|$)/.test(text(b)), text(b).slice(0, 160))
  const c = await solve('x^3 + x = 10')
  assert('含实根与复根的既有用例仍 3 个根', /共 3 个/.test(text(c)), text(c).slice(0, 160))
  assert('x^3 + x = 10 的实根 2 仍在', /x = 2([，,]|$)/.test(text(c)), text(c).slice(0, 160))
}

console.log('\n回归：二次 / 一次 / 无解 / 恒等 / 多未知数')
{
  const a = await solve('x^2 = 4')
  assert('x^2 = 4 给 -2 与 2', /-2/.test(text(a)) && /2/.test(text(a)), text(a).slice(0, 120))
  assert('x^2 = 4 不带复根（成对）', !/i/.test(text(a)) && notice(a) === '', text(a).slice(0, 120))
  const b = await solve('2x + 3 = 7')
  assert('2x+3=7 得 2', /x = 2/.test(text(b)), text(b).slice(0, 120))
  const c = await solve('x = x + 1')
  assert('x=x+1 报 no_solution（成对：不是恒等）', c.ok === false && String(c.error && c.error.type) === 'no_solution', text(c).slice(0, 120))
  const d = await solve('x = x')
  assert('x=x 报 singular（恒等式有无穷多解）', d.ok === false && String(d.error && d.error.type) === 'singular', text(d).slice(0, 120))
  const e = await solve('x + y = 3')
  assert('x+y=3 报 singular（一个方程两个未知数）', e.ok === false && String(e.error && e.error.type) === 'singular', text(e).slice(0, 120))
}

console.log('\n精度：解回代')
{
  const a = await solve('x^3 = 2500')
  const m = /x = (13\.\d+)/.exec(text(a))
  const x = m === null ? NaN : Number(m[1])
  assert('回代 x^3 与 2500 相差小于 0.01', Math.abs(x * x * x - 2500) < 0.01, 'x=' + x + ' x^3=' + x * x * x)
}

console.log('')
const total = pass + fails.length
if (fails.length > 0) {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
console.log('通过 ' + pass + '，失败 0（共 ' + total + ' 项）')
process.exit(0)