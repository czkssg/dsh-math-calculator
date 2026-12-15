#!/usr/bin/env node
/**
 * r208 —— 工作计划 §7.4 / §7.6 守护（2026-12-15）。
 *
 * §7.4 formula-web 量名噪音：默认上下游不再原样输出几百条粗组边；
 *     强边（上游输出量名 ↔ 下游参数量名匹配）优先排序，弱相关标【粗组】，
 *     但 value.web 全量边不剪断（r65 等要求下游非空），focus/canonical/output/chains 不变。
 * §7.6 两条半修：integrate(...) 给与 integral 一致的入口提示；
 *     erf 在 BigNumber 引擎下可算（不再报 syntax/签名错）；
 *     derivation 的未知参数提示前置到 result 正文首行（其它 operation 不动）。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

const ROOT = process.env.DSH_MATH_CALC_ROOT || join(import.meta.dirname, '..')
const HOME = join(process.env.DSH_MATH_CALC_TMP || process.cwd(), 'r208-home-' + process.pid)
mkdirSync(HOME, { recursive: true })
process.env.DSH_MATH_CALC_LOG = 'off'
process.env.DSH_MATH_CALC_HOME = HOME

await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)
const { mathExecuteTool } = await import(pathToFileURL(join(ROOT, 'lib/tool.js')).href)
const { webContextOf, webContextSummary } = await import(pathToFileURL(join(ROOT, 'lib/features/formulas/web-context.js')).href)

let pass = 0
let fail = 0
/** 记录一条断言。 @param {string} name @param {boolean} cond @param {string} [detail] */
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name + (detail ? ' :: ' + detail : '')) }
  else { fail += 1; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const run = (args) => mathExecuteTool.execute(args, {})

// ========== §7.4 全量边不剪断 + 强边优先 + 标注 ==========
{
  const r = await run({ operation: 'formula', formula: 'kinetic_energy', params: { m: 2, v: 3 } })
  const web = r.value?.web
  check('kinetic_energy value.web 仍存在', web !== undefined && web !== null, String(web))
  check('kinetic_energy 下游非空（弱边未被剪断）', Array.isArray(web?.downstream) && web.downstream.length > 0, String(web?.downstream?.length))
  check('kinetic_energy 上游非空（弱边未被剪断）', Array.isArray(web?.upstream) && web.upstream.length > 0, String(web?.upstream?.length))
  check('kinetic_energy web.focus/output/chains 字段保持', web?.focus === 'kinetic_energy' && typeof web?.output === 'string' && Array.isArray(web?.chains), String(web?.focus))
  check('notice 仍含「网：」「输出「」「→ .」', /网：/.test(String(r.notice ?? '')) && /输出「/.test(String(r.notice ?? '')) && /→ \./.test(String(r.notice ?? '')), String(r.notice).slice(0, 120))
  // 强边优先：上游前 3 条应全为强边（kinetic_energy 作为下游 strongDown=25，作为上游 strongUp=0）
  const first3 = (web?.upstream ?? []).slice(0, 3)
  check('kinetic_energy 上游强边排序在前（前 3 条公式边 strong 全为 true）', first3.length > 0 && first3.every(x => x.kind === 'formula' && x.strong === true), JSON.stringify(first3.map(x => x.id + ':' + x.strong)))
  // 全量边数保留：kinetic_energy 下游应为 54（弱边未删）
  check('kinetic_energy 下游全量边数仍为 54', web?.downstream.length === 54, String(web?.downstream.length))
}
{
  const r = await run({ operation: 'formula', formula: 'fiscal_revenue', params: { population: 1000, output_per_capita: 3000, tax_rate: 0.1 } })
  const web = r.value?.web
  check('fiscal_revenue value.web 全量边保留（上 398 / 下 329）', web?.upstream.length === 398 && web?.downstream.length === 329, web?.upstream.length + '/' + web?.downstream.length)
  const notice = String(r.notice ?? '')
  // 摘要只列前 3 条，并保留总数；不再把 398 条逐一列出
  const arrows = (notice.match(/→ /g) ?? []).length
  check('fiscal_revenue 摘要只列前 3 条（箭头 ≤ 6，不逐条展开 398/329）', arrows <= 6 && /上游 398：/.test(notice) && /下游 329：/.test(notice), 'arrows=' + arrows + ' :: ' + notice.slice(0, 160))
  const up = (web?.upstream ?? []).filter(x => x.kind === 'formula')
  check('fiscal_revenue 上游公式边有强边标记字段（boolean）', up.length > 0 && up.every(x => typeof x.strong === 'boolean'), String(up.length))
}
{
  // webContext:false 不附带 web（原契约不变）
  const r = await run({ operation: 'formula', formula: 'kinetic_energy', params: { m: 2, v: 3 }, webContext: false })
  check('webContext:false 时 value.web 不存在', r.value?.web === undefined, String(r.value?.web))
}
{
  // 单元级：构造合成网验证强边/弱边标注逻辑（不依赖真实库数据）
  const formulas = [
    { id: 'up_strong', name: '上游强', output: '速度' },
    { id: 'up_weak', name: '上游弱', output: '动能' },
    { id: 'me', name: '本公式', output: '加速度', params: { v: { quantity: '速度' }, a: { quantity: '加速度' } } },
    { id: 'down_strong', name: '下游强', params: { a: { quantity: '加速度' } } },
    { id: 'down_weak', name: '下游弱', params: { x: { quantity: '长度' } } },
  ]
  const web = {
    constants: [],
    constantEdges: [],
    formulaEdges: [
      ['up_strong', 'me', 'v', '速度'],
      ['up_weak', 'me', 'v', '速度'],
      ['me', 'down_strong', 'a', '加速度'],
      ['me', 'down_weak', 'x', '长度'],
    ],
    aliases: {},
    chainIndex: {},
    chainNames: {},
  }
  const ctx = webContextOf(web, formulas, 'me')
  check('合成网：上游公式边按强边在前', ctx.upstream.map(x => x.id).join(',') === 'up_strong,up_weak', ctx.upstream.map(x => x.id).join(','))
  check('合成网：上游强边 strong=true，弱边 strong=false', ctx.upstream[0].strong === true && ctx.upstream[1].strong === false, JSON.stringify(ctx.upstream.map(x => x.strong)))
  check('合成网：下游公式边按强边在前', ctx.downstream.map(x => x.id).join(',') === 'down_strong,down_weak', ctx.downstream.map(x => x.id).join(','))
  const summary = webContextSummary(ctx)
  check('合成网：弱边在摘要中标【粗组】', /【粗组】/.test(summary), summary)
  check('合成网：强边摘要不标【粗组】（down_strong 所在下游段无标注）', /输出「加速度」 → down_strong\.a(?!【粗组】)/.test(summary) && !/down_strong\.a【粗组】/.test(summary), summary)
}

// ========== §7.6 integrate 提示与 integral 一致 ==========
{
  const r = await run({ operation: 'evaluate', expression: 'integrate(x^2, x, 0, 3)' })
  check('integrate(...) 仍 ok=false（不是内置函数）', r.ok === false, String(r.ok))
  check('integrate(...) 提示与 integral 一致（含 operation:"integral"）', /operation:"integral"/.test(String(r.error?.hint ?? '')) || /operation:"integral"/.test(String(r.result ?? '')), String(r.error?.hint ?? r.result).slice(0, 160))
  check('integrate(...) 提示点名「积分」', /积分/.test(String(r.error?.hint ?? '')) || /积分/.test(String(r.result ?? '')), '')
  const r2 = await run({ operation: 'evaluate', expression: 'integral(x^2, x, 0, 3)' })
  check('integral(...) 提示同口径（对照组）', /operation:"integral"/.test(String(r2.error?.hint ?? '')) || /operation:"integral"/.test(String(r2.result ?? '')), String(r2.error?.hint ?? r2.result).slice(0, 160))
}

// ========== §7.6 erf 在 BigNumber 引擎下可算 ==========
{
  const r = await run({ operation: 'evaluate', expression: '1/2*pi^(1/2)*erf(1)' })
  check('erf 表达式 ok=true（不再报 syntax）', r.ok === true, String(r.error?.type) + ' :: ' + String(r.error?.message))
  const v = Number(r.value)
  check('1/2*pi^(1/2)*erf(1) ≈ 0.7468241328（|v-0.7468241328|<1e-6）', Math.abs(v - 0.7468241328) < 1e-6, String(v))
  const r2 = await run({ operation: 'evaluate', expression: 'erf(0.5)' })
  check('erf(0.5) ≈ 0.5204998778', r2.ok === true && Math.abs(Number(r2.value) - 0.5204998778) < 1e-6, String(r2.value))
}

// ========== §7.6 derivation 未知参数提示前置到 result ==========
{
  const r = await run({ operation: 'derivation', derivation: 'civilization', mapWidht: 100, worldMap: 200 })
  check('derivation 未知参数仍 ok=true（不报错）', r.ok === true, String(r.error?.type))
  check('derivation result 正文首行含「认不出来」提示', String(r.result ?? '').startsWith('这些参数名认不出来'), String(r.result ?? '').slice(0, 60))
  check('derivation notice 仍含同一提示', /这些参数名认不出来/.test(String(r.notice ?? '')), String(r.notice).slice(0, 60))
  const r2 = await run({ operation: 'derivation', derivation: 'stack' })
  check('derivation 合法参数（无未知键）result 不出现提示', r2.ok === true && !/这些参数名认不出来/.test(String(r2.result ?? '')), String(r2.result ?? '').slice(0, 60))
  const r3 = await run({ operation: 'evaluate', expression: '1+1', starTemp: 5000 })
  check('非 derivation 的 result 不含「认不出来」（r75 契约不破坏）', !/这些参数名认不出来/.test(String(r3.result ?? '')), String(r3.result ?? '').slice(0, 60))
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)