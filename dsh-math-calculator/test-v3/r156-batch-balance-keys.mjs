/** 压力测试第六批：批量求值的键名、balance 的三张事实源（2026-12-01）。
 *
 * ## 缺陷 1：批量 expressions 的条目键是 expr，不是 expression
 *
 * 单条调用的主参数叫 expression，批量条目叫 expr —— 调用方照单条习惯写
 * {label, expression} 时，evaluateBatch 拿到 undefined 传进求值器，
 * TypeError 被 catch 成「失败[error]：Cannot read properties of undefined」。
 * 四条一起废，报错还看不出该改什么。
 * 修法：兼容 expression 别名；都没有时报 missing_params 并点名第几条。
 *
 * ## 缺陷 2：balance 的键名三处各说一套
 *
 * BALANCE_ITEMS（真正盘点的项）是 grain water energy land fiscal army info，
 * ITEM_FAMILY（单位族校验）里军费却登记成 military，help 又写成 finance / military / information。
 * 后果：按 help 写 military 时单位被按货币校验（填「人」报族错），
 * 但即使单位填对也不参与盘点 —— checkBalance 只认 BALANCE_ITEMS 的键，
 * 未知键被静默跳过，结论少一项却看着正常。
 * 修法：族表键名改 army；未知键直接报错并列出七项；help 改成真键名，
 * 并写明 army 是军费（货币）不是人数。
 *
 * 锚点：团4营4连4排3 → 277 节点 / 276 边 / 5 代；
 * 尺寸 ×10 平方立方 → mass ×1000、area ×100；军费 3e7 对 3e8 = 1000%。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r156-'))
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
const errHint = (r) => String((r && r.error && r.error.hint) || '')

console.log('\n批量 expressions 的条目键')
{
  const a = await run({ operation: 'evaluate', expressions: [{ label: '士 2%', expr: '2090*0.02' }, { label: '农 85%', expr: '2090*0.85' }] })
  assert('expr 键能批量算', a.ok === true && /41\.8/.test(text(a)) && /1776\.5/.test(text(a)), text(a).slice(0, 200))
  const b = await run({ operation: 'evaluate', expressions: [{ label: '别名', expression: '2090*0.05' }] })
  assert('写成 expression 也认（照单条习惯）', b.ok === true && /104\.5/.test(text(b)), text(b).slice(0, 200))
  const c = await run({ operation: 'evaluate', expressions: [{ label: '空', note: 'x' }] })
  assert('两条键都没有时报 missing_params', c.ok === true && /missing_params/.test(text(c)), text(c).slice(0, 200))
  assert('报错点名是第几条并指出该写 expr', /第 1 条没给 expr/.test(text(c)), text(c).slice(0, 240))
  const d = await run({ operation: 'evaluate', expressions: [{ label: '好', expr: '1+1' }, { label: '坏', expr: '1+' }, { label: '也好', expr: '2*3' }] })
  assert('一条坏不影响其它条（逐条独立报错）', d.ok === true && /成功 2/.test(text(d)) && /失败 1/.test(text(d)), text(d).slice(0, 240))
  const e = await run({ operation: 'evaluate', expressions: ['1+1', '2+2'] })
  assert('纯字符串数组仍可用', e.ok === true && /成功 2/.test(text(e)), text(e).slice(0, 160))
}

console.log('\nscaling 的 from/to')
{
  const a = await run({ operation: 'scaling', scaling: { law: 'square-cube', from: { size: 1 }, to: { size: 10 } } })
  const body = text(a)
  assert('尺寸 ×10 给出平方立方倍数', a.ok === true && /mass ×1000/.test(body) && /area ×100/.test(body), body.slice(0, 200))
  assert('同时给出单位承载负载', a.ok === true && /单位承载负载/.test(body), body.slice(0, 240))
  const b = await run({ operation: 'scaling', scaling: { from: { size: 1 } } })
  assert('缺 to 报 missing_params', b.ok === false && errType(b) === 'missing_params', errType(b) + ' ' + errMsg(b))
  const c = await run({ operation: 'scaling', scaling: { from: { size: 0 }, to: { size: 10 } } })
  assert('非正数报 invalid_argument', c.ok === false && errType(c) === 'invalid_argument', errType(c) + ' ' + errMsg(c))
}

console.log('\nbalance 的七项固定键')
{
  const a = await run({ operation: 'balance', balance: { army: { demand: 3e7, supply: 3e8, unit: '元/年' } } })
  assert('army（军费）能被盘点', a.ok === true && /军费/.test(text(a)) && /1000%/.test(text(a)), text(a).slice(0, 220))
  const b = await run({ operation: 'balance', balance: { military: { demand: 3e7, supply: 3e8, unit: '元/年' } } })
  const bbody = text(b)
  assert('military 旧名 → 按 army（军费）盘点', b.ok === true && /军费/.test(bbody) && /1000%/.test(bbody), bbody.slice(0, 220))
  assert('旧名给一句提示、不静默跳过', /旧键名/.test(String(b.notice ?? '')) && /army/.test(String(b.notice ?? '')), String(b.notice ?? bbody.slice(-120)))
  const c = await run({ operation: 'balance', balance: { finance: { demand: 1, supply: 2, unit: '元/年' } } })
  assert('finance 旧名 → 按 fiscal（财政）盘点', c.ok === true && /财政/.test(text(c)), text(c).slice(0, 200))
  const custom = await run({ operation: 'balance', balance: { fodder: { demand: 1e6, supply: 1.2e6, unit: '吨' } } })
  assert('内置清单之外的键仍是自由命名（不被拒）', custom.ok === true && /fodder/.test(text(custom)), text(custom).slice(0, 200))
  const d = await run({ operation: 'balance', balance: { army: { demand: 1, supply: 2, unit: '光年' } } })
  assert('army 的单位必须是货币族', d.ok === false && /认不出量纲族/.test(errMsg(d)), errMsg(d))
  const e = await run({ operation: 'balance', balance: { grain: { demand: 2.7e6, supply: 3.1e6, unit: 'kg/年' }, water: { demand: 1.8e9, supply: 1.5e9, unit: 'm³/年' }, energy: { demand: 4.2e9, supply: 5.0e9, unit: 'kWh/年' } } })
  const ebody = text(e)
  assert('三项跨量纲仍能一起盘', e.ok === true && /粮食/.test(ebody) && /水/.test(ebody) && /能源/.test(ebody), ebody.slice(0, 200))
  assert('最短板判到水', e.ok === true && /最紧的是水/.test(ebody), ebody.slice(-260))
}

console.log('\nhelp 与实现一致（这两批的根因都是它）')
{
  const h = await run({ operation: 'help', helpTopic: 'balance' })
  const body = text(h)
  assert('help 不再写 military 作键名', !/military/.test(body), body.slice(0, 300))
  assert('help 不再写 finance / information 作键名', !/finance\(/.test(body) && !/information\(/.test(body), body.slice(0, 300))
  assert('help 写明 army 是军费、不是人数', /army/.test(body) && /不是兵员人数/.test(body), body.slice(0, 600))
  const d = await run({ operation: 'help', helpTopic: 'scaling' })
  assert('help 的 scaling 示例能照抄（from/to/law 都在）', /from:\{/.test(text(d)) && /law/.test(text(d)), text(d).slice(0, 300))
}

console.log('\n编制展开的第二种形态（团4营4连4排3）')
{
  const r = await run({ operation: 'dependency', dependency: { levels: ['团', '营', '连', '排', '班'], tree: [4, 4, 4, 3] } })
  const body = text(r)
  assert('277 节点 / 276 边', r.ok === true && /节点 277 个/.test(body) && /边 276 条/.test(body), body.slice(0, 140))
  assert('末级是班（192 个）', /班192/.test(body), body.slice(-140))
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
