/**
 * r190 · 批次1 剩余 P3/P7 守护（公式候选名 + balance items 别名）
 *
 * 背景：反馈报告 P3「formula id 不存在时报错含混，无候选/检索指引」；
 *   P7「balance 失败率高（用户传 items/production/demand 被静默忽略）」。
 *   2026-12-06 实测：P3 报错 hint 确无候选名；P7 用户传 items 被忽略，报错只给
 *   「需要给一个对象」。P6（derivation 单条）实测不复现，不改实现，本守护不覆盖。
 *
 * 判据：成对断言——P3 错 id 报错含相近候选 + 正确 id 放行 + 无相近时给检索指引；
 *   P7 balance 正式参数放行 + items 别名等价放行 + 平铺数值明确报错。
 * 口径：不改输出契约，只增强报错指引与参数兼容，可信度标签与 notice 通道不动。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r190-'))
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
  // ---- P3 候选名：错 id 报错含相近候选 ----
  const p3a = await call({ operation: 'formula', formula: 'hookes_law' })
  const hint3a = p3a.error && p3a.error.hint ? p3a.error.hint : ''
  assert('P3-1 hookes_law 报错含候选 hooke_law', p3a.ok === false && hint3a.includes('hooke_law'), 'hint=' + hint3a.slice(0, 120))

  // ---- P3 成对：正确 id 放行 ----
  const p3b = await call({ operation: 'formula', formula: 'ideal_gas', params: { n: 1, T: 300 } })
  assert('P3-2 ideal_gas 正确 id 放行', p3b.ok === true, 'ok=' + p3b.ok + ' text=' + p3b.text.slice(0, 80))

  // ---- P3 无相近：报错给检索指引 ----
  const p3c = await call({ operation: 'formula', formula: 'zzz_no_such_xyz_12345' })
  const hint3c = p3c.error && p3c.error.hint ? p3c.error.hint : ''
  assert('P3-3 无相近时报错含 formulas query 指引', p3c.ok === false && hint3c.includes('formulas query'), 'hint=' + hint3c.slice(0, 120))

  // ---- P7 items 别名：与 balance 等价 ----
  const bArgs = { grain: { demand: 2.7e6, supply: 3.1e6, unit: 'kg/年' } }
  const p7a = await call({ operation: 'balance', balance: bArgs })
  const p7b = await call({ operation: 'balance', items: bArgs })
  assert('P7-1 balance 正式参数放行', p7a.ok === true, 'ok=' + p7a.ok + ' text=' + p7a.text.slice(0, 80))
  assert('P7-2 items 别名等价放行且结果一致', p7b.ok === true && p7b.text === p7a.text, 'ok=' + p7b.ok + ' text=' + p7b.text.slice(0, 80))

  // ---- P7 成对：平铺数值明确报错 ----
  const p7c = await call({ operation: 'balance', items: { a: 1, b: 2 } })
  assert('P7-3 items 平铺数值明确报错', p7c.ok === false && p7c.text.includes('demand') && p7c.text.includes('supply'), 'ok=' + p7c.ok + ' text=' + p7c.text.slice(0, 120))

  console.log('')
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
} catch (e) {
  console.log('守护脚本异常：' + (e && e.message ? e.message : String(e)))
  process.exit(1)
}
