/** 压力测试第五批：help 承诺了、实现却没做的两处（2026-12-01）。
 *
 * ## 缺陷 1：dependency 的编制简写只有 help 有
 *
 * help 教的是 {dependency:{levels:['师','团','营','连','班'], tree:[3,3,3,3]}}，
 * 实现只认 nodes+edges —— 照 help 写直接报「需要 nodes 与 edges」。
 * 编制树是作者最常问的东西（一个师展开多少人、几层传导），
 * 让调用方自己拼 121 个节点和 120 条边不现实。
 * 修法：analyzeDependency 入口归一时按 levels+tree 展开，命名带全局序号。
 *
 * ## 缺陷 2：feasibility 的 help 说「键名可自取」
 *
 * 示例里写着 soldierCount，正文写「键名可自取（英文/拼音都行）」，
 * 而实现只认 11 个固定约束 id，自造的键一律 unknown_symbol。
 * 按 help 写必然失败 —— 改 help，让它如实说「键名必须是约束 id」并列出清单。
 *
 * 锚点：一个师按 [3,3,3,3] 展开 = 1+3+9+27+81 = 121 节点、120 边、5 代；
 * 9.2e10 人对照前工业上限 986030 人 = 93303.70 倍。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r155-'))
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

console.log('\n编制简写（levels + tree）')
{
  const r = await run({ operation: 'dependency', dependency: { levels: ['师', '团', '营', '连', '班'], tree: [3, 3, 3, 3] } })
  const body = text(r)
  assert('五个层级的编制能展开', r.ok === true, errMsg(r))
  assert('节点 121 个、边 120 条', /节点 121 个/.test(body) && /边 120 条/.test(body), body.slice(0, 120))
  assert('层深 5 代', /层深 5 代/.test(body), body.slice(0, 120))
  assert('顶级是师1', /L0：师1/.test(body), body.slice(0, 220))
  assert('师下三个团', /L1：团1, 团2, 团3/.test(body), body.slice(0, 260))
  assert('末级是班（81 个）', /班81/.test(body), body.slice(-120))
}
{
  const r = await run({ operation: 'dependency', dependency: { levels: ['师', '团', '营'], tree: [3, 3] } })
  assert('三级编制 13 节点', r.ok === true && /节点 13 个/.test(text(r)), text(r).slice(0, 100))
}
console.log('\n编制简写的错法要成对拒绝')
{
  const a = await run({ operation: 'dependency', dependency: { levels: ['师', '团', '营'], tree: [3] } })
  assert('tree 短一位要报错', a.ok === false && errType(a) === 'invalid_argument' && /levels 减一/.test(errMsg(a)), errType(a) + ' ' + errMsg(a))
  const b = await run({ operation: 'dependency', dependency: { levels: ['师', '团'], tree: [0] } })
  assert('tree 含 0 要报错', b.ok === false && errType(b) === 'invalid_argument', errType(b) + ' ' + errMsg(b))
  const c = await run({ operation: 'dependency', dependency: { levels: ['师', '团'], tree: [2.5] } })
  assert('tree 含小数要报错', c.ok === false && errType(c) === 'invalid_argument', errType(c) + ' ' + errMsg(c))
  const d = await run({ operation: 'dependency', dependency: { levels: ['师'] } })
  assert('只给 levels 不给 tree 要报 missing_params', d.ok === false && errType(d) === 'missing_params', errType(d) + ' ' + errMsg(d))
  const e = await run({ operation: 'dependency', dependency: { levels: ['a', 'b', 'c', 'd', 'e'], tree: [10, 10, 10, 10] } })
  assert('末端上万要拒绝（不静默展开）', e.ok === false && /5000/.test(errMsg(e)), errMsg(e))
}
console.log('\nnodes + edges 老写法回归')
{
  const r = await run({ operation: 'dependency', dependency: { nodes: ['G', 'g', 'vesc'], edges: [{ from: 'G', to: 'g' }, { from: 'g', to: 'vesc' }], node: 'g' } })
  assert('三节点链仍能查传导', r.ok === true && /节点 3 个/.test(text(r)), text(r).slice(0, 100))
  const chain = { nodes: ['G', 'g', 'vesc'], edges: [{ from: 'G', to: 'g' }, { from: 'g', to: 'vesc' }] }
  const s = await run({ operation: 'dependency', dependency: chain, traceTarget: 'g' })
  assert('顶层 traceTarget 能给上下游', s.ok === true && /上游|下游/.test(text(s)), text(s).slice(0, 200))
  const up = await run({ operation: 'dependency', dependency: chain, traceTarget: 'g', direction: 'upstream' })
  assert('direction:upstream 能只查上游', up.ok === true && /上游/.test(text(up)), text(up).slice(0, 200))
  // start 是「区间起点」的数字参数，dispatch 里曾有一条 typeof start === 'string' 的死分支
  const dead = await run({ operation: 'dependency', dependency: chain, start: 'g' })
  assert('起点别用 start（它是数字参数，会被类型拦下）', dead.ok === false, errType(dead))
}

console.log('\nfeasibility 的约束 id')
{
  const ok = await run({ operation: 'feasibility', claims: { cityPopulation: 9.2e10, buildingHeight: 3000 } })
  assert('用真实 id 能判（并给出超限）', ok.ok === true && /超限/.test(text(ok)), text(ok).slice(0, 200))
  assert('9.2e10 人对照前工业上限九万多倍', ok.ok === true && /93303/.test(text(ok)), text(ok).slice(0, 400))
  const bad = await run({ operation: 'feasibility', claims: { soldierCount: 2e6 } })
  assert('自造 id 报 unknown_symbol', bad.ok === false && errType(bad) === 'unknown_symbol', errType(bad))
  assert('报错里点名了那个 id', /soldierCount/.test(errMsg(bad)), errMsg(bad))
  assert('报错里列出可用 id', /creatureHeight/.test(String((bad.error && bad.error.hint) || '')), String((bad.error && bad.error.hint) || '').slice(0, 120))
  const list = await run({ operation: 'feasibility' })
  assert('不带 claims 列出全部 11 项', list.ok === true && /物理上限/.test(text(list)) && /dayLength/.test(text(list)), text(list).slice(0, 160))
}
console.log('\nhelp 文案与实现一致（这一批的根因就是它俩不一致）')
{
  const h = await run({ operation: 'help', helpTopic: 'feasibility' })
  const body = text(h)
  assert('help 不再说键名可自取', !/键名可自取/.test(body), body.slice(0, 200))
  assert('help 说明必须是约束 id', /约束 id/.test(body), body.slice(0, 400))
  assert('help 列出 creatureHeight 与 cityPopulation', /creatureHeight/.test(body) && /cityPopulation/.test(body), body.slice(0, 500))
  const d = await run({ operation: 'help', helpTopic: 'dependency' })
  const dbody = text(d)
  assert('help 里的编制简写能照抄（levels 与 tree 都在）', /levels/.test(dbody) && /tree/.test(dbody), dbody.slice(0, 200))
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
