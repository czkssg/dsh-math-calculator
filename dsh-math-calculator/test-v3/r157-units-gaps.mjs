/** 采集报告暴露的 units 缺口（2026-12-01）。
 *
 * 来源：D:/0cengxu/5-数学工具测试/使用频率采集结果/04_报告/终极反馈报告.md
 * 17 会话 495 次 math_execute，失败 84 条；其中 units 10 条失败的真实原因：
 *   ① 无量纲比率（ppm / percent / 百分比）互相换不了 —— mathjs 的 to 不认无基准单位的量
 *   ② unitValue 只认 number，调用方把 πr³/3 的算式填进去 → 静默退回 1，差三个数量级
 *   ③ 缺中文/符号别名：日、yr、㎡、㎢
 *   ④ 中文量级前缀：亿吨、万平方公里
 *   ⑤ 批量条目写 op 而不是 operation → 被当 auto 执行，报错与真实原因无关
 *
 * 锚点：1200 ppm = 0.12 percent；0.5% = 5000 ppm；1 亿吨 = 100000000 吨；
 * πr³/3（r=1000 m）= 1.04719755 km³；30 yr = 30 年；5 ㎡ = 5 m²。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r157-'))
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
const errType = (r) => String((r && r.error && r.error.type) || '')
const errMsg = (r) => String((r && r.error && r.error.message) || '')
const num = (r) => Number(r && r.value && r.value.numeric)

console.log('\n无量纲比率（ppm / percent）')
{
  const a = await run({ operation: 'units', unitValue: 1200, unitFrom: 'ppm', unitTo: 'percent' })
  assert('1200 ppm = 0.12 percent', a.ok === true && num(a) === 0.12 && /0\.12 percent/.test(text(a)), text(a).slice(0, 200))
  const b = await run({ operation: 'units', unitValue: 0.5, unitFrom: '%', unitTo: 'ppm' })
  assert('0.5% = 5000 ppm', b.ok === true && num(b) === 5000, text(b).slice(0, 200))
  const c = await run({ operation: 'units', unitValue: 1, unitFrom: '百分比', unitTo: '千分比' })
  assert('中文说法也认（百分比→千分比 = 10）', c.ok === true && num(c) === 10, text(c).slice(0, 200))
  const d = await run({ operation: 'units', unitValue: 1, unitFrom: 'ppm', unitTo: '吨' })
  assert('ppm 换成吨报 unit_mismatch', d.ok === false && errType(d) === 'unit_mismatch', errType(d) + ' ' + errMsg(d))
  assert('错误里点明它是无量纲比率', /无量纲比率/.test(errMsg(d)), errMsg(d).slice(0, 200))
  const e = await run({ operation: 'evaluate', expression: '1200 ppm * 5' })
  assert('evaluate 里 ppm 是 1e-6（1200 ppm × 5 = 0.006）', e.ok === true && /0\.006/.test(text(e)), text(e).slice(0, 160))
}

console.log('\nunitValue 允许写算式')
{
  const a = await run({ operation: 'units', unitValue: '3.141592653589793*1000^3/3', unitFrom: 'm³', unitTo: 'km³' })
  assert('πr³/3（r=1000 m）= 1.04719755 km³', a.ok === true && /1\.04719755/.test(text(a)), text(a).slice(0, 200))
  const b = await run({ operation: 'units', unitValue: '1000/3', unitFrom: 'm', unitTo: 'km' })
  assert('纯数值算式 1000/3 m = 0.33333333 km', b.ok === true && /0\.33333333/.test(text(b)), text(b).slice(0, 200))
  const c = await run({ operation: 'units', unitValue: 'abc+1', unitFrom: 'm', unitTo: 'km' })
  assert('算式求不出数时报 invalid_argument（不静默退回 1）', c.ok === false && errType(c) === 'invalid_argument', errType(c) + ' ' + errMsg(c))
  assert('错误里点名 unitValue 的算式', /unitValue 的算式/.test(errMsg(c)), errMsg(c).slice(0, 200))
  const d = await run({ operation: 'units', unitValue: 1, unitFrom: 'm', unitTo: 'km' })
  assert('数字写法仍照旧（成对放行）', d.ok === true && /0\.001/.test(text(d)), text(d).slice(0, 160))
}

console.log('\n中文与符号别名')
{
  const a = await run({ operation: 'units', unitValue: 1, unitFrom: '日', unitTo: 'h' })
  assert('1 日 = 24 h', a.ok === true && /24 h/.test(text(a)), text(a).slice(0, 200))
  const b = await run({ operation: 'units', unitValue: 30, unitFrom: 'yr', unitTo: '年' })
  assert('30 yr = 30 年（英文短缩写）', b.ok === true && /30 year/.test(text(b)), text(b).slice(0, 200))
  const c = await run({ operation: 'units', unitValue: 5, unitFrom: '㎡', unitTo: 'm²' })
  assert('5 ㎡ = 5 m²（兼容符号）', c.ok === true && /5 m2/.test(text(c)), text(c).slice(0, 200))
  const d = await run({ operation: 'units', unitValue: 1, unitFrom: '㎢', unitTo: 'km²' })
  assert('1 ㎢ = 1 km²', d.ok === true && /1 km2/.test(text(d)), text(d).slice(0, 200))
  const e = await run({ operation: 'units', unitValue: 1, unitFrom: '天', unitTo: 'h' })
  assert('「天」没被「日」挤掉（成对）', e.ok === true && /24 h/.test(text(e)), text(e).slice(0, 160))
}

console.log('\n中文量级前缀')
{
  const a = await run({ operation: 'units', unitValue: 1, unitFrom: '亿吨', unitTo: '吨' })
  assert('1 亿吨 = 100000000 吨', a.ok === true && /100000000 tonne/.test(text(a)), text(a).slice(0, 220))
  assert('notice 说明按 1e8 展开', /1e8 展开/.test(String(a.notice || '')), String(a.notice || '').slice(0, 200))
  const b = await run({ operation: 'units', unitValue: 3, unitFrom: '万平方公里', unitTo: 'km²' })
  assert('3 万平方公里 = 30000 km²', b.ok === true && /30000 km2/.test(text(b)), text(b).slice(0, 220))
  const c = await run({ operation: 'units', unitValue: 247.5, unitFrom: '亿平方公里', unitTo: 'km²' })
  assert('247.5 亿平方公里 = 24750000000 km²', c.ok === true && /24750000000 km2/.test(text(c)), text(c).slice(0, 220))
  const d = await run({ operation: 'units', unitValue: 1, unitFrom: '吨', unitTo: '亿吨' })
  assert('目标单位带量级时明确报错（不猜）', d.ok === false && errType(d) === 'invalid_argument', errType(d) + ' ' + errMsg(d))
  assert('错误里给出改法', /亿吨/.test(errMsg(d)), errMsg(d).slice(0, 220))
  const e = await run({ operation: 'units', unitValue: 1, unitFrom: '吨', unitTo: '吨' })
  assert('不带前缀仍正常（成对）', e.ok === true, text(e).slice(0, 160))
}

console.log('\n批量条目必须写 operation')
{
  const a = await run({ operation: 'evaluate', calls: [{ op: 'units', unitValue: 1, unitFrom: 'km', unitTo: 'm' }] })
  const bodyA = text(a)
  assert('写 op 时报 missing_params 而不是装成 auto', /missing_params/.test(bodyA), bodyA.slice(0, 240))
  assert('错误点名第 1 条没写 operation', /第 1 条没写 operation/.test(bodyA), bodyA.slice(0, 300))
  const b = await run({ operation: 'evaluate', calls: [{ operation: 'units', unitValue: 1, unitFrom: 'km', unitTo: 'm' }] })
  const bodyB = text(b)
  assert('写 operation 就能跑（成对）', /1000/.test(bodyB) && !/missing_params/.test(bodyB), bodyB.slice(0, 240))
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
