/** units 批量序列化与 expression 换算守护（r189，批次 4 · P1+P5）。
 *
 * 背景：规划文档记录 P1「units 放 calls 批量必失败（unitValue 被序列化成字符串）」、
 *   P5「units 只认三参数、expression 不换算」。2026-12-06 实测当前已编译 lib：两缺陷均已不复现
 *   —— dispatch.ts 的 unitValue 字符串算式分支与 expression 换算兜底已修复。本守护把已修复行为锁死防回归。
 *
 * 判据：成对断言——单条/批量的字符串 unitValue、算式 unitValue、expression 换算都放行；
 *   求不出数的 unitValue、非换算 expression 明确拒绝/提示，不静默当结果。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r189-'))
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
  // ---- P5 单条 expression 换算：数值提取 ----
  const p5a = await call({ operation: 'units', expression: '5 km to m' })
  assert('P5-1 单条 expression "5 km to m" 提取数值=5000', p5a.ok === true && /5\s*km\s*=\s*5000\s*m/.test(p5a.text), 'ok=' + p5a.ok + ' text=' + p5a.text.slice(0, 80))

  // ---- P1 单条字符串 unitValue（序列化场景）----
  const p1a = await call({ operation: 'units', unitValue: '3', unitFrom: 'km', unitTo: 'm' })
  assert('P1-1 单条字符串 unitValue "3" 用3非默认1=3000', p1a.ok === true && /3\s*km\s*=\s*3000\s*m/.test(p1a.text), 'ok=' + p1a.ok + ' text=' + p1a.text.slice(0, 80))

  // ---- P1 单条算式 unitValue ----
  const p1b = await call({ operation: 'units', unitValue: '2+1', unitFrom: 'km', unitTo: 'm' })
  assert('P1-2 单条算式 unitValue "2+1"=3000', p1b.ok === true && /3\s*km\s*=\s*3000\s*m/.test(p1b.text), 'ok=' + p1b.ok + ' text=' + p1b.text.slice(0, 80))

  // ---- P1 calls 批量：数字 unitValue ----
  const b1 = await call({ calls: [{ operation: 'units', unitValue: 1, unitFrom: 'tce', unitTo: 'GJ' }] })
  assert('P1-3 calls批量数字 unitValue 成功', b1.ok === true && /成功 1，失败 0/.test(b1.text) && /1\s*tce\s*=\s*29\.3076\s*GJ/.test(b1.text), 'ok=' + b1.ok + ' text=' + b1.text.slice(0, 80))

  // ---- P1 calls 批量：字符串 unitValue（序列化场景，核心）----
  const b2 = await call({ calls: [{ operation: 'units', unitValue: '3', unitFrom: 'km', unitTo: 'm' }] })
  assert('P1-4 calls批量字符串 unitValue "3"=3000', b2.ok === true && /3\s*km\s*=\s*3000\s*m/.test(b2.text), 'ok=' + b2.ok + ' text=' + b2.text.slice(0, 80))

  // ---- P1 calls 批量：算式 unitValue ----
  const b3 = await call({ calls: [{ operation: 'units', unitValue: '2+1', unitFrom: 'km', unitTo: 'm' }] })
  assert('P1-5 calls批量算式 unitValue "2+1"=3000', b3.ok === true && /3\s*km\s*=\s*3000\s*m/.test(b3.text), 'ok=' + b3.ok + ' text=' + b3.text.slice(0, 80))

  // ---- P5 calls 批量：expression 换算 ----
  const b4 = await call({ calls: [{ operation: 'units', expression: '5 km to m' }] })
  assert('P5-2 calls批量 expression "5 km to m"=5000', b4.ok === true && /5\s*km\s*=\s*5000\s*m/.test(b4.text), 'ok=' + b4.ok + ' text=' + b4.text.slice(0, 80))

  // ---- calls 批量混合：数字 unitValue + expression 各一条，都成功 ----
  const b5 = await call({ calls: [{ operation: 'units', unitValue: 1, unitFrom: 'km', unitTo: 'm' }, { operation: 'units', expression: '5 km to m' }] })
  assert('P1+P5 calls批量混合两条都成功', b5.ok === true && /成功 2，失败 0/.test(b5.text) && /1\s*km\s*=\s*1000\s*m/.test(b5.text) && /5\s*km\s*=\s*5000\s*m/.test(b5.text), 'ok=' + b5.ok + ' text=' + b5.text.slice(0, 100))

  // ---- 拒绝侧：unitValue 算式求不出数 ----
  const r1 = await call({ operation: 'units', unitValue: 'abc', unitFrom: 'km', unitTo: 'm' })
  assert('拒绝 unitValue "abc" 求不出数', r1.ok === false && r1.error && r1.error.type === 'invalid_argument', 'ok=' + r1.ok + ' error=' + JSON.stringify(r1.error))

  // ---- 拒绝侧：unitValue 算式得非有限 ----
  const r2 = await call({ operation: 'units', unitValue: '1/0', unitFrom: 'km', unitTo: 'm' })
  assert('拒绝 unitValue "1/0" 非有限', r2.ok === false, 'ok=' + r2.ok + ' text=' + r2.text.slice(0, 80))

  // ---- 拒绝侧：expression 不匹配换算对，必须提示「不是结果」----
  const r3 = await call({ operation: 'units', expression: 'hello world' })
  assert('expression 非换算对时提示不是结果', r3.ok === true && /不是换算结果/.test(r3.text), 'ok=' + r3.ok + ' text=' + r3.text.slice(-80))

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length > 0) {
    console.log('失败清单：')
    fails.forEach(f => console.log('  - ' + f))
    process.exit(1)
  }
} catch (error) {
  console.log('守护脚本异常：' + (error instanceof Error ? error.stack : String(error)))
  process.exit(1)
}
