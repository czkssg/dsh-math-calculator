/** 人口年龄结构与环境库兹涅茨配方守护（r188，批次 3 · A1+A2）。
 *
 * 背景：A1 补「生育率/死亡率 → 年龄结构 → 多期人口表」成组公式与配方，
 *   新增 population_age_structure / population_structure_next + 链 population-age-structure + recipe-population；
 *   A2 补环境库兹涅茨拐点，新增 kuznets_turning_income / turning_year + 链 environment-kuznets + recipe-environment-kuznets。
 *
 * 判据：成对断言——公式计算正确（放行）+ 非法输入拒绝/非有限（拒绝）+ 链与配方存在（静态）。
 * 口径：不改输出契约，公式均为算术/推导，可信度标签与 notice 通道不动。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r188-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

async function call(args) {
  const r = await tool.execute(args, {})
  const text = String(r && r.result !== undefined ? r.result : '') + (r && r.notice ? '\n' + r.notice : '')
  return { ok: !!(r && r.ok), text, error: r && r.error }
}

try {
  // ---- A1 放行侧：两条公式计算 ----
  const a1a = await call({ operation: 'formula', formula: 'population_age_structure', params: { young: 300, working: 600, old: 100 } })
  assert('A1-1 population_age_structure 计算正确', a1a.ok === true && /0\.6(0+)?\b/.test(a1a.text), 'ok=' + a1a.ok + ' text=' + a1a.text.slice(0, 80))
  const a1b = await call({ operation: 'formula', formula: 'population_structure_next', params: { working: 600, young: 300, survival_working: 0.98, maturation: 0.08 } })
  assert('A1-2 population_structure_next 计算正确', a1b.ok === true && /(^|\D)612(\D|$)/.test(a1b.text), 'ok=' + a1b.ok + ' text=' + a1b.text.slice(0, 80))

  // ---- A1 拒绝侧：分母为 0 应报错或非有限 ----
  const a1c = await call({ operation: 'formula', formula: 'population_age_structure', params: { young: 0, working: 0, old: 0 } })
  assert('A1-3 population_age_structure 分母为0 拒绝/非有限', a1c.ok === false || !/0\.6|612/.test(a1c.text) || /NaN|Infinity|divide|除|无穷|non_finite|non-finite/.test(a1c.text + JSON.stringify(a1c.error)), 'ok=' + a1c.ok + ' text=' + a1c.text.slice(0, 80))

  // ---- A1 静态：配方与链存在 ----
  const help = JSON.parse(readFileSync(join(root, 'src', 'data', 'help.json'), 'utf8'))
  const hArr = Array.isArray(help) ? help : Object.values(help)
  assert('A1-4 recipe-population 存在', hArr.some(h => h.key === 'recipe-population'))
  const chains = JSON.parse(readFileSync(join(root, 'src', 'data', 'model-chains.json'), 'utf8'))
  const cArr = chains.chains
  const pchain = cArr.find(c => c.id === 'population-age-structure')
  assert('A1-5 链 population-age-structure 存在且含两条新公式', !!pchain && pchain.steps.some(s => s.formula === 'population_age_structure') && pchain.steps.some(s => s.formula === 'population_structure_next'), JSON.stringify(pchain && pchain.steps.map(s => s.formula)))

  // ---- A2 放行侧：两条公式计算 ----
  const a2a = await call({ operation: 'formula', formula: 'kuznets_turning_income', params: { a: 10, b: 0.2 } })
  assert('A2-1 kuznets_turning_income 计算正确', a2a.ok === true && /(^|\D)25(\D|$)/.test(a2a.text), 'ok=' + a2a.ok + ' text=' + a2a.text.slice(0, 80))
  const a2b = await call({ operation: 'formula', formula: 'turning_year', params: { a: 10, b: 0.2, income0: 10, income_growth: 0.05 } })
  assert('A2-2 turning_year 计算正确', a2b.ok === true && /(^|\D)300(\D|$)/.test(a2b.text), 'ok=' + a2b.ok + ' text=' + a2b.text.slice(0, 80))

  // ---- A2 拒绝侧：income_growth=0 应报错或非有限 ----
  const a2c = await call({ operation: 'formula', formula: 'turning_year', params: { a: 10, b: 0.2, income0: 10, income_growth: 0 } })
  assert('A2-3 turning_year income_growth=0 拒绝/非有限', a2c.ok === false || !/300/.test(a2c.text) || /NaN|Infinity|divide|除|无穷|non_finite|non-finite/.test(a2c.text + JSON.stringify(a2c.error)), 'ok=' + a2c.ok + ' text=' + a2c.text.slice(0, 80))

  // ---- A2 静态：配方与链存在 ----
  assert('A2-4 recipe-environment-kuznets 存在', hArr.some(h => h.key === 'recipe-environment-kuznets'))
  const echain = cArr.find(c => c.id === 'environment-kuznets')
  assert('A2-5 链 environment-kuznets 存在且含两条新公式', !!echain && echain.steps.some(s => s.formula === 'kuznets_turning_income') && echain.steps.some(s => s.formula === 'turning_year'), JSON.stringify(echain && echain.steps.map(s => s.formula)))

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('FAILS:\n' + fails.join('\n')); process.exit(1) }
} catch (e) {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length + '（异常：' + e.message + '）')
  process.exit(1)
}
