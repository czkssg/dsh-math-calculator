/**
 * 跨步标度：pipeline 把「百分数输出的公式」接到「要小数的参数」上时必须报警。
 *
 * ## 为什么需要这一套
 *
 * 2026-12-03 实测：s1 = inflation_from_money_growth（输出 12，单位是 %），
 * s2 = purchasing_power 的 inflation 参数（要 0.12）。用 {{s1.value.result}} 接线，
 * pipeline 一路 ok=true，1000 元十年购买力算出 7.2538e-9（真值 321.97）——
 * 每一步都「成功」，错的是口径，而口径没人检查。
 *
 * 修法不是自动除 100（那是替调用方猜口径），而是**显性报警**：
 * 让调用方自己决定乘除，或者改选另一套口径的公式。
 *
 * ## 顺带守住 backtrace 的悬空检查
 *
 * model-chains.json 是手写 id 清单。库改 id 或漏加，链就会指向不存在的公式。
 * 以前命中链直接返回 calls，调用方要到执行那一步才发现查不到。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r172-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const { backtrace } = await import(pathToFileURL(join(root, 'lib/features/formulas/backtrace.js')).href)
const run = (args) => tool.execute(args, {})

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const near = (a, b, rel = 1e-9) => Number.isFinite(a) && Math.abs(a - b) <= Math.abs(b) * rel

console.log('-- 1. 接错口径：必须报警（成对的一半）--')
{
  const hit = await run({
    operation: 'pipeline',
    workflow: [
      { as: 's1', op: 'formula', args: { formula: 'inflation_from_money_growth', params: { money_growth: 0.15, output_growth: 0.03 } } },
      { as: 's2', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{s1.value.result}}', years: 10 } } },
    ],
  })
  assert('接错口径时 pipeline 仍 ok（数值通道能算）', hit.ok === true, hit.error?.message)
  const warnings = hit.value?.warnings
  assert('warnings 是一条', Array.isArray(warnings) && warnings.length === 1, String(JSON.stringify(warnings ?? null)))
  const line = Array.isArray(warnings) ? String(warnings[0] ?? '') : ''
  assert('警告说是口径不一致', line.includes('口径不一致'), line.slice(0, 60))
  assert('警告点名下游参数 inflation', line.includes('inflation'), line.slice(0, 120))
  assert('警告点名上游公式 id', line.includes('inflation_from_money_growth'), line.slice(0, 120))
  assert('警告说明差 100 倍', line.includes('100 倍'), line.slice(0, 160))
  /** 错误值 1000/(1+12)^10 = 7.253815028640572e-9：这正是没人检查口径时会发生的事。 */
  assert('算出的错误值可复现（7.25e-9）', near(Number(hit.value?.last?.result), 7.253815028640572e-9, 1e-6), String(hit.value?.last?.result))
  assert('警告也写进 result 文本', String(hit.result ?? '').includes('口径不一致'))
}

console.log('-- 2. 口径对：不许报警（成对的另一半）--')
{
  const hit = await run({
    operation: 'pipeline',
    workflow: [
      { as: 's1', op: 'evaluate', args: { expression: '0.12' } },
      { as: 's2', op: 'formula', args: { formula: 'purchasing_power', params: { P: 1000, inflation: '{{s1.value}}', years: 10 } } },
    ],
  })
  assert('小数口径 pipeline ok', hit.ok === true, hit.error?.message)
  assert('无警告', Array.isArray(hit.value?.warnings) && hit.value.warnings.length === 0, String(JSON.stringify(hit.value?.warnings ?? null)))
  assert('正确值 321.97', near(Number(hit.value?.last?.result), 321.9732365906962), String(hit.value?.last?.result))
}

console.log('-- 3. backtrace：悬空公式必须点名 --')
{
  /** 临时造一条链：一步指向库里没有的 id。 */
  const badChain = { id: 'test-dangling', label: '测试链', keywords: ['测试目标口径'], steps: [{ op: 'formula', label: '悬空步', formula: 'no_such_formula_xyz', provides: ['out'], needs: ['in'] }] }
  const bad = backtrace([{ id: 'real_one' }], '测试目标口径', { modelChains: [badChain] })
  const missing = bad.modelChain?.missingFormulas
  assert('缺的公式被列出来', Array.isArray(missing) && missing.length === 1 && missing[0] === 'no_such_formula_xyz', String(JSON.stringify(missing ?? null)))
  assert('notes 里有 ⚠ 提示', bad.notes.some((note) => String(note).includes('⚠') && String(note).includes('no_such_formula_xyz')))
  /** 反向对照：公式存在时不许误报。 */
  const goodChain = { id: 'test-ok', label: '测试链', keywords: ['另一个测试目标'], steps: [{ op: 'formula', label: '正常步', formula: 'real_one', provides: ['out'], needs: ['in'] }] }
  const good = backtrace([{ id: 'real_one' }], '另一个测试目标', { modelChains: [goodChain] })
  assert('公式存在时不误报', Array.isArray(good.modelChain?.missingFormulas) && good.modelChain.missingFormulas.length === 0, String(JSON.stringify(good.modelChain?.missingFormulas ?? null)))
  assert('公式存在时 notes 无悬空警告', !good.notes.some((note) => String(note).includes('模型链引用了公式库里没有的公式')))
  /** 静态闸：真实数据里 0 悬空，这条防以后再手写错 id。 */
  const { readFileSync } = await import('node:fs')
  const chains = JSON.parse(readFileSync(join(root, 'src/data/model-chains.json'), 'utf8'))
  const formulas = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
  const ids = new Set(formulas.map((entry) => entry.id))
  const dangling = []
  for (const chain of chains.chains) {
    for (const step of chain.steps) {
      if (step.op === 'formula' && typeof step.formula === 'string' && !ids.has(step.formula)) dangling.push(chain.id + ':' + step.formula)
    }
  }
  assert('model-chains.json 里 0 处悬空', dangling.length === 0, dangling.join(', '))
}

console.log('')
if (fails.length === 0) {
  console.log('通过 ' + pass + '，失败 0')
  process.exit(0)
}
console.log('通过 ' + pass + '，失败 ' + fails.length)
for (const item of fails) console.log('  - ' + item)
process.exit(1)
