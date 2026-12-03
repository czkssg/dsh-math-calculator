/**
 * 公式标度契约：unit 说「%」的公式，expr 就必须乘过 100；两套口径必须互相点名。
 *
 * ## 为什么需要这一套
 *
 * 2026-12-03 实测：inflation_from_money_growth 的 expr 是 (money-output)*100、
 * unit 写「%」，而下游 purchasing_power 的参数 inflation 描述是「年通胀率（小数）」。
 * 把上游的 12 直接接给下游，100 元十年购买力算成 7.25e-9 元（真值 321.97），
 * ok=true、无任何告警——静默差 100 倍。
 *
 * 同族还有一对双口径：dependency_ratio（无量纲 0.5）与 old_age_dependency_ratio（% 50）。
 * 两条都在库里、名字相近，调用方凭名字选必错一半。
 *
 * 这一套把「口径写清楚」变成硬断言：unit 文本必须自带示例（12 表示 12%），
 * desc 必须前置口径声明，同族双口径必须在各自 desc 里点名对方。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r171-'))
const formulas = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
const byId = new Map(formulas.map((item) => [item.id, item]))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (args) => tool.execute(args, {})

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

/** 输出百分数的 6 条：expr 已乘 100。 */
const PERCENT_OUTPUT = ['mass_percent', 'inflation_from_money_growth', 'old_age_dependency_ratio', 'urbanization_rate', 'daylight_factor', 'water_recovery_closure']
/** 输出小数的 4 条：expr 未乘 100，却容易被人当百分数读。 */
const DECIMAL_OUTPUT = ['effective_annual_rate', 'markup_margin', 'drying_shrinkage', 'overshoot_from_damping']

console.log('-- 1. 百分数口径：unit 自带示例，desc 前置声明 --')
for (const id of PERCENT_OUTPUT) {
  const entry = byId.get(id)
  assert(id + ' 存在', entry !== undefined)
  if (entry === undefined) continue
  assert(id + ' unit 示例「12 表示 12%」', String(entry.unit ?? '').includes('12 表示 12%'), String(entry.unit))
  assert(id + ' desc 前置口径声明', String(entry.desc ?? '').startsWith('口径：输出为百分数'), String(entry.desc).slice(0, 40))
}

console.log('-- 2. 小数口径：desc 前置声明 --')
for (const id of DECIMAL_OUTPUT) {
  const entry = byId.get(id)
  assert(id + ' 存在', entry !== undefined)
  if (entry === undefined) continue
  assert(id + ' desc 前置口径声明', String(entry.desc ?? '').startsWith('口径：输出为小数'), String(entry.desc).slice(0, 40))
}

console.log('-- 3. 同族双口径互点名 --')
{
  const oadr = String(byId.get('old_age_dependency_ratio')?.desc ?? '')
  const dr = String(byId.get('dependency_ratio')?.desc ?? '')
  assert('OADR 的 desc 点名 dependency_ratio', oadr.includes('dependency_ratio'))
  assert('OADR 的 desc 说明差 100 倍', oadr.includes('100 倍'))
  assert('DR 的 desc 点名 old_age_dependency_ratio', dr.includes('old_age_dependency_ratio'))
  assert('DR 的 desc 说明差 100 倍', dr.includes('100 倍'))
}

console.log('-- 4. 真算一遍：okun_law 的点数口径 --')
{
  /** (0.05 - 0.03) * 0.5 * 100 = 1.0 个百分点：失业率下降 1 个百分点。 */
  const hit = await run({ operation: 'formula', formula: 'okun_law', params: { gdp_growth: 0.05, potential_growth: 0.03, k: 0.5 } })
  const value = Number(hit.value?.result)
  assert('okun_law ok', hit.ok === true, hit.error?.message)
  assert('okun_law 输出百分点（-1）', Math.abs(value - -1) < 1e-12, String(hit.value?.result))
  assert('okun_law unit 是百分点', String(hit.value?.unit ?? '').includes('百分点'), String(hit.value?.unit))
  /** 默认 k=0.5、gdp=0.03、pot=0.02 → (0.01)*0.5*100 = 0.5。 */
  const dflt = await run({ operation: 'formula', formula: 'okun_law' })
  assert('okun_law 默认值输出 -0.5', Math.abs(Number(dflt.value?.result) - -0.5) < 1e-12, String(dflt.value?.result))
}

console.log('-- 5. 默认值不冒充「本次覆盖」--')
{
  const once = await run({ operation: 'formula', formula: 'fiscal_revenue', params: { population: 2000000 } })
  const applied = once.value?.appliedOverrides
  assert('只传 population 时 appliedOverrides 只有它', Array.isArray(applied) && applied.length === 1 && applied[0] === 'population', String(JSON.stringify(applied ?? null)))
  assert('结果按默认 output_per_capita=3000、tax_rate=0.1 算', Math.abs(Number(once.value?.result) - 600000000) < 1e-6, String(once.value?.result))
  const all = await run({ operation: 'formula', formula: 'fiscal_revenue', params: { population: 2000000, output_per_capita: 3000, tax_rate: 0.2 } })
  const appliedAll = all.value?.appliedOverrides
  assert('三个都显式传时 appliedOverrides 有三个', Array.isArray(appliedAll) && appliedAll.length === 3, String(JSON.stringify(appliedAll ?? null)))
}

console.log('')
if (fails.length === 0) {
  console.log('通过 ' + pass + '，失败 0')
  process.exit(0)
}
console.log('通过 ' + pass + '，失败 ' + fails.length)
for (const item of fails) console.log('  - ' + item)
process.exit(1)
