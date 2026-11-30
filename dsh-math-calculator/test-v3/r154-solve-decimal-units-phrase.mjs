/** 压力测试暴露的求解与单位换算缺陷（2026-12-01 真实语料模拟）。
 *
 * ## 缺陷 1：小数系数报 no_solution
 *
 * 真实需求「每公里 0.3 元，20 万够跑多少公里」→ solve '200000 = 0.3*x'
 * 旧实现报 no_solution。根因两层：
 *   1. algebrite 的 roots 是精确引擎，遇到浮点系数直接抛
 *      'Stop: floating point numbers in polynomial'；
 *   2. 退到 nroots 后输出 '666666.666667...'（尾部省略号），
 *      parseRootList 用 Number() 得 NaN，整条解被丢掉。
 * 修法：交给 roots 前把小数常量转成分数表达式（0.3 → (3/10)），
 * 并在 parseRootList 里剥掉尾部省略号兜底。
 *
 * ## 缺陷 2：科学计数法的 e8 被当成未知数
 *
 * solve '50000*p = 0.5*1.2e8' 报「2 个未知数」。根因：变量扫描
 * 标识符正则把 1.2e8 里的 e8 匹配成变量，跳过列表只有 e。
 * 修法：扫符号前先抹掉指数部分。
 *
 * ## 缺陷 3：units 收到「1 tce to GJ」静默回单位族目录
 *
 * 旧实现只看 unitFrom/unitTo，两者皆空就回 469 条概览——看着像结果，
 * 实际什么都没算；而 evaluate 同样写法能算对。修法：units 也解析
 * '<数值> <源单位> to <目标单位>'，解析不出且 expression 非空时给 notice。
 *
 * 锚点均为独立可手算值：200000/0.3 = 666666.666…；1.2e8*0.5/50000 = 1200；
 * 1 tce = 29.3076 GJ；1 bbl = 158.98729493 L；2 km = 2000 m。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r154-'))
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
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const nums = (r) => (Array.isArray(r.value) ? r.value.filter((v) => typeof v === 'number') : [])
const text = (r) => String(r && r.result !== undefined ? r.result : '')

console.log('\n小数系数求解')
{
  const r = await run({ operation: 'solve', expression: '200000 = 0.3*x' })
  assert('200000 = 0.3x 解得 666666.67', r.ok === true && near(nums(r)[0], 200000 / 0.3, 1e-4), JSON.stringify(nums(r)))
  const r2 = await run({ operation: 'solve', expression: '0.3*x = 200000' })
  assert('反向写法 0.3x = 200000 同解', r2.ok === true && near(nums(r2)[0], 200000 / 0.3, 1e-4), JSON.stringify(nums(r2)))
  const r3 = await run({ operation: 'solve', expression: '200000 - 0.3*x = 0' })
  assert('移项成 200000-0.3x=0 仍可解', r3.ok === true && near(nums(r3)[0], 200000 / 0.3, 1e-4), JSON.stringify(nums(r3)))
  const r4 = await run({ operation: 'solve', expression: '0.5*x - 6 = 0' })
  assert('0.5x-6=0 解得 12', r4.ok === true && near(nums(r4)[0], 12, 1e-9), JSON.stringify(nums(r4)))
  const r5 = await run({ operation: 'solve', expression: '-0.25*x + 10 = 0' })
  assert('负系数 -0.25x+10=0 解得 40', r5.ok === true && near(nums(r5)[0], 40, 1e-9), JSON.stringify(nums(r5)))
}

console.log('\n科学计数法不再当未知数')
{
  const r = await run({ operation: 'solve', expression: '50000*p = 0.5*1.2e8' })
  assert('50000p = 0.5*1.2e8 解得 1200', r.ok === true && near(nums(r)[0], 1200, 1e-9), JSON.stringify(nums(r)) + ' / ' + text(r).slice(0, 80))
  const r2 = await run({ operation: 'solve', expression: '2.5e3*x = 10000' })
  assert('2.5e3x = 10000 解得 4', r2.ok === true && near(nums(r2)[0], 4, 1e-9), JSON.stringify(nums(r2)))
}

console.log('\n回归：原有精确解不被破坏')
{
  const r = await run({ operation: 'solve', expression: '2*x+4=10' })
  assert('整数系数仍解 3', r.ok === true && near(nums(r)[0], 3, 1e-9), JSON.stringify(nums(r)))
  const r2 = await run({ operation: 'solve', expression: 'x^2-5*x+6=0' })
  const got = nums(r2).slice().sort((a, b) => a - b)
  assert('二次方程仍解 2 与 3', r2.ok === true && got.length === 2 && near(got[0], 2, 1e-9) && near(got[1], 3, 1e-9), JSON.stringify(got))
  const r3 = await run({ operation: 'solve', expression: '2000000 = 3*x' })
  assert('整数系数反推仍得 666666.67', r3.ok === true && near(nums(r3)[0], 2000000 / 3, 1e-4), JSON.stringify(nums(r3)))
}

console.log('\nunits 认自然换算写法')
{
  const r = await run({ operation: 'units', expression: '1 tce to GJ' })
  assert('1 tce to GJ 折 29.3076 GJ', r.ok === true && /29\.3076\s*GJ/.test(text(r)), text(r).slice(0, 90))
  const r2 = await run({ operation: 'units', expression: '1 bbl to L' })
  assert('1 bbl to L 折 158.987 L', r2.ok === true && /158\.987/.test(text(r2)), text(r2).slice(0, 90))
  const r3 = await run({ operation: 'units', expression: '1 in to cm' })
  assert('1 in 解析成英寸折 2.54 cm', r3.ok === true && /2\.54\s*cm/.test(text(r3)), text(r3).slice(0, 90))
  const r4 = await run({ operation: 'units', expression: '2 km -> m' })
  assert('箭头写法 2 km -> m 折 2000 m', r4.ok === true && /2000\s*m/.test(text(r4)), text(r4).slice(0, 90))
  const r5 = await run({ operation: 'units', expression: '1 美制加仑 to L' })
  assert('中文单位也能解析（3.785 L）', r5.ok === true && /3\.785/.test(text(r5)), text(r5).slice(0, 90))
}

console.log('\nunits 解析不出时不许静默给目录')
{
  const r = await run({ operation: 'units', expression: '这段不是换算' })
  assert('给了 expression 却解析不出 → 必须带 notice', typeof r.notice === 'string' && r.notice.includes('没有识别到换算对'), String(r.notice).slice(0, 80))
  const r2 = await run({ operation: 'units' })
  assert('不给 expression 的纯概览不带该 notice', r2.notice === undefined || !String(r2.notice).includes('没有识别到换算对'), String(r2.notice))
  const r3 = await run({ operation: 'units', unitFrom: '里' })
  assert('只给 unitFrom 仍走单位说明', r3.ok === true, text(r3).slice(0, 60))
  const r4 = await run({ operation: 'units', unitFrom: 'tce', unitTo: 'GJ', unitValue: 5 })
  assert('显式 unitFrom/unitTo 回归 146.538 GJ', r4.ok === true && /146\.538\s*GJ/.test(text(r4)), text(r4).slice(0, 90))
  const r5 = await run({ operation: 'units', expression: '1 tce to GJ', unitValue: 2 })
  assert('expression 与 unitValue 并存时以 unitValue 为准', r5.ok === true && /58\.6152\s*GJ/.test(text(r5)), text(r5).slice(0, 90))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)
