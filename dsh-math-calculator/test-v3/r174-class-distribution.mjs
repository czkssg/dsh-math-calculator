/**
 * 阶级分配配方：份额 → 帕尔马 → 提取压力，整条链必须能跑通且数与手算一致。
 *
 * ## 为什么需要这一套
 *
 * 2026-12-03 盘点发现三处真断链：
 *   1. palma_ratio 要 top10_share / bottom40_share，而库里没有任何公式能算这两个份额；
 *   2. 没有「阶级之间怎么分」的公式（分成租佃、劳动份额、剩余提取）；
 *   3. 没有一条模型链把「阶级结构 → 收入分布 → 基尼/帕尔马 → 社会压力」串起来。
 *
 * 这一套是把补上的 6 条公式与 1 条链条钉住：公式存在、手算锚点对、
 * pipeline 端到端能跑、模型链不悬空、配方文档在位。
 *
 * ## 关键口径（不是随手取数）
 *
 * P1 里最低 40% 人口 = 底农 140 万 + 平民中最穷的 100 万，所以 n3 传 class_count=1000000
 * 而不是平民总数 4000000 —— 帕尔马按**人口分位**切，不按阶级切。
 * 顶层 10% 人口（贵族 10 万 + 官僚 50 万）刚好对齐，才能直接代入。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r174-'))
const formulas = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
const chains = JSON.parse(readFileSync(join(root, 'src/data/model-chains.json'), 'utf8')).chains
const help = JSON.parse(readFileSync(join(root, 'src/data/help.json'), 'utf8'))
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
const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= (tol === undefined ? 1e-9 : tol)

/** 本轮补的 6 条。 */
const NEW_IDS = ['class_income_share', 'class_income_gap', 'sharecropping_tenant', 'labor_share', 'agrarian_surplus_rate', 'elite_consumption_share']

console.log('-- 1. 六条新公式在库且在 lib 里可执行 --')
for (const id of NEW_IDS) {
  assert(id + ' 在 formulas.json', byId.has(id))
  const entry = byId.get(id)
  if (entry === undefined) continue
  assert(id + ' 有中文名与说明', String(entry.name ?? '').length > 0 && String(entry.desc ?? '').length > 20)
  assert(id + ' 有 unit 声明', String(entry.unit ?? '').length > 0, String(entry.unit))
}

console.log('-- 2. 份额公式：三参数同口径，算出来就是份额 --')
{
  const hit = await run({ operation: 'formula', formula: 'class_income_share', params: { class_count: 100, income_per_capita: 50000, total_income: 10000000 } })
  assert('class_income_share ok', hit.ok === true, hit.error && hit.error.message)
  assert('5,000,000 / 10,000,000 = 0.5', near(Number(hit.value && hit.value.result), 0.5), String(hit.value && hit.value.result))
  const noCount = await run({ operation: 'formula', formula: 'class_income_share', params: { income_per_capita: 50000, total_income: 10000000 } })
  assert('缺 class_count 时拒绝（不猜人口）', noCount.ok === false, String(noCount.ok))
}

console.log('-- 3. 阶级收入差距与前工业区间 --')
{
  const hit = await run({ operation: 'formula', formula: 'class_income_gap', params: { elite_income_per_capita: 50000, peasant_income_per_capita: 500 } })
  assert('class_income_gap ok', hit.ok === true, hit.error && hit.error.message)
  assert('50000 / 500 = 100 倍', near(Number(hit.value && hit.value.result), 100), String(hit.value && hit.value.result))
  assert('单位是倍', String(hit.value && hit.value.unit).includes('倍'), String(hit.value && hit.value.unit))
}

console.log('-- 4. 分成租佃：佃农净得 = 收成 x 分成 - 成本 --')
{
  const hit = await run({ operation: 'formula', formula: 'sharecropping_tenant', params: { harvest: 1000, tenant_share: 0.5, tenant_cost: 100 } })
  assert('sharecropping_tenant ok', hit.ok === true, hit.error && hit.error.message)
  assert('1000 x 0.5 - 100 = 400', near(Number(hit.value && hit.value.result), 400), String(hit.value && hit.value.result))
  const dflt = await run({ operation: 'formula', formula: 'sharecropping_tenant', params: { harvest: 1000 } })
  assert('默认分成 0.5、成本 0 → 500', near(Number(dflt.value && dflt.value.result), 500), String(dflt.value && dflt.value.result))
}

console.log('-- 5. 劳动份额与剩余率 --')
{
  const labor = await run({ operation: 'formula', formula: 'labor_share' })
  assert('labor_share 默认 capital_elasticity=0.35 → 0.65', near(Number(labor.value && labor.value.result), 0.65), String(labor.value && labor.value.result))
  const surplus = await run({ operation: 'formula', formula: 'agrarian_surplus_rate', params: { total_output: 23840000000, subsistence_need: 4800000000 } })
  assert('剩余率 (23.84e9 - 4.8e9)/23.84e9', near(Number(surplus.value && surplus.value.result), 0.7986577181208053), String(surplus.value && surplus.value.result))
  const elite = await run({ operation: 'formula', formula: 'elite_consumption_share', params: { elite_count: 150000, elite_consumption_per_capita: 50000, total_output: 23840000000 } })
  assert('精英消费占比 = 7.5e9/23.84e9', near(Number(elite.value && elite.value.result), 0.3145973154362416), String(elite.value && elite.value.result))
}

console.log('-- 6. P1 端到端：四阶级份额 → 顶层/底层 → 帕尔马 --')
const TOTAL = 23840000000
const p1 = await run({
  operation: 'pipeline',
  workflow: [
    { as: 'n1', op: 'formula', args: { formula: 'class_income_share', params: { class_count: 100000, income_per_capita: 50000, total_income: TOTAL } } },
    { as: 'n2', op: 'formula', args: { formula: 'class_income_share', params: { class_count: 500000, income_per_capita: 12000, total_income: TOTAL } } },
    { as: 'top', op: 'evaluate', args: { expression: '{{n1.value.result}} + {{n2.value.result}}' } },
    { as: 'n3', op: 'formula', args: { formula: 'class_income_share', params: { class_count: 1000000, income_per_capita: 3000, total_income: TOTAL } } },
    { as: 'n4', op: 'formula', args: { formula: 'class_income_share', params: { class_count: 1400000, income_per_capita: 600, total_income: TOTAL } } },
    { as: 'bottom', op: 'evaluate', args: { expression: '{{n3.value.result}} + {{n4.value.result}}' } },
    { as: 'palma', op: 'formula', args: { formula: 'palma_ratio', params: { top10_share: '{{top.value}}', bottom40_share: '{{bottom.value}}' } } }
  ]
})
{
  assert('P1 pipeline ok', p1.ok === true, p1.error && p1.error.message)
  const steps = (p1.value && p1.value.steps) || []
  const pick = (name) => steps.find((s) => s.step === name)
  const top = Number(pick('top') && pick('top').value)
  const bottom = Number(pick('bottom') && pick('bottom').value)
  const palma = Number(pick('palma') && pick('palma').value && pick('palma').value.result)
  assert('顶层 10% 份额 0.46141', near(top, 0.4614093959731544), String(top))
  assert('最低 40% 份额 0.16107', near(bottom, 0.16107382550335572), String(bottom))
  assert('帕尔马 = top/bottom = 2.8646', near(palma, 2.8645833333333335), String(palma))
  const warnings = (p1.value && p1.value.warnings) || []
  assert('口径一致时不报警（成对断言）', Array.isArray(warnings) && warnings.length === 0, String(warnings.length))
}

console.log('-- 7. 帕尔马不替调用方换口径：传百分数就按百分数算 --')
{
  const wrong = await run({ operation: 'formula', formula: 'palma_ratio', params: { top10_share: 46.14, bottom40_share: 16.107 } })
  assert('传 46.14/16.107 得 2.8646（比值不受标度影响）', near(Number(wrong.value && wrong.value.result), 2.8646, 1e-4), String(wrong.value && wrong.value.result))
  const mismatch = await run({ operation: 'formula', formula: 'palma_ratio', params: { top10_share: 46.14, bottom40_share: 0.16107 } })
  assert('一侧百分数一侧小数 → 286.46，不被悄悄修正', near(Number(mismatch.value && mismatch.value.result), 286.46, 0.01), String(mismatch.value && mismatch.value.result))
}

console.log('-- 8. P2 提取链：剩余率与精英消费占比可串联 --')
const p2 = await run({
  operation: 'pipeline',
  workflow: [
    { as: 'surplus', op: 'formula', args: { formula: 'agrarian_surplus_rate', params: { total_output: TOTAL, subsistence_need: 4800000000 } } },
    { as: 'elite', op: 'formula', args: { formula: 'elite_consumption_share', params: { elite_count: 150000, elite_consumption_per_capita: 50000, total_output: TOTAL } } },
    { as: 'gap', op: 'formula', args: { formula: 'class_income_gap', params: { elite_income_per_capita: 50000, peasant_income_per_capita: 600 } } }
  ]
})
{
  assert('P2 pipeline ok', p2.ok === true, p2.error && p2.error.message)
  const steps = (p2.value && p2.value.steps) || []
  const surplus = steps.find((s) => s.step === 'surplus')
  const elite = steps.find((s) => s.step === 'elite')
  const gap = steps.find((s) => s.step === 'gap')
  assert('剩余率命中 0.79866', near(Number(surplus && surplus.value && surplus.value.result), 0.7986577181208053), String(surplus && surplus.value && surplus.value.result))
  assert('精英消费占比命中 0.31460', near(Number(elite && elite.value && elite.value.result), 0.3145973154362416), String(elite && elite.value && elite.value.result))
  assert('收入差距 50000/600 = 83.333', near(Number(gap && gap.value && gap.value.result), 83.33333333333333), String(gap && gap.value && gap.value.result))
}

console.log('-- 9. 模型链 class-distribution：存在且 0 悬空 --')
{
  const chain = chains.find((c) => c.id === 'class-distribution')
  assert('class-distribution 在 model-chains.json', chain !== undefined)
  if (chain !== undefined) {
    const steps = chain.steps || []
    assert('链条有 5 步', steps.length === 5, String(steps.length))
    const known = new Set(formulas.map((f) => f.id))
    const missing = steps.filter((s) => s.op === 'formula' && s.formula !== undefined && !known.has(s.formula)).map((s) => s.formula)
    assert('链条里没有悬空公式', missing.length === 0, missing.join(','))
    const ids = steps.filter((s) => s.op === 'formula').map((s) => s.formula)
    assert('链条覆盖份额与帕尔马', ids.includes('class_income_share') && ids.includes('palma_ratio'), ids.join(','))
  }
}

console.log('-- 10. 配方文档在位，且条数与库一致 --')
{
  const recipe = help.find((h) => h.key === 'recipe-class')
  assert('help 有 recipe-class 条目', recipe !== undefined)
  if (recipe !== undefined) {
    const body = String(recipe.body || '')
    assert('配方讲了帕尔马按人口分位切', body.includes('人口分位'), body.slice(0, 40))
    assert('配方给了 pipeline 模板', body.includes('pipeline') && body.includes('workflow'), body.slice(0, 40))
    assert('配方点名只认 value.result', body.includes('value.result'), body.slice(0, 40))
  }
  assert('formulas.json 至少 882 条（下限）', formulas.length >= 882, String(formulas.length))
  const libHelp = help.find((h) => h.key === 'formula')
  assert('help 里写死的条数与库一致', String((libHelp && libHelp.summary) || '').includes(String(formulas.length)), String(libHelp && libHelp.summary).slice(0, 60))
}

console.log('')
if (fails.length === 0) {
  console.log('通过 ' + pass + '，失败 0')
  process.exit(0)
}
console.log('通过 ' + pass + '，失败 ' + fails.length)
for (const item of fails) console.log('  - ' + item)
process.exit(1)
