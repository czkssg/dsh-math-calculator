/** FR-5 能力完整性反向验收守护（r209，FR-1 描述瘦身后兜底）。
 *
 * 背景：FR-1 对 math_execute 的参数 schema 做了描述瘦身（658 条 description 移出常驻，
 * 仅保留 32 个高价值键的短描述，长文案移入 help args 节按需取）。
 *
 * 本套件是「瘦身不减能」的反向验收：10 个能力逐条实调，断言 ok:true，
 * 防止描述瘦身把能力本身瘦掉。任何一条失败即说明能力回退，必须阻断。
 *
 * 能力清单（与 docs/剩余工作清单.md FR-5 行一致）：
 *  evaluate / units / formula / stats / world / derivation / world-map / astro / finance / kernel
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = 'D:/0cengxu/5/dsh-math-calculator'
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-fr5-guard-'))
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
  return { ok: !!(r && r.ok), error: r && r.error, result: r && r.result }
}

try {
  // 1. evaluate
  let r = await call({ operation: 'evaluate', expression: '1 + 1' })
  assert('evaluate 求值 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))
  assert('evaluate 结果正确', String(r.result).includes('2'), 'result=' + String(r.result).slice(0, 60))

  // 2. units
  r = await call({ operation: 'units', unitValue: 1, unitFrom: 'km', unitTo: 'm' })
  assert('units 换算 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))
  assert('units 结果正确', String(r.result).includes('1000 m'), 'result=' + String(r.result).slice(0, 60))

  // 3. formula
  r = await call({ operation: 'formula', formula: 'velocity_uniform', overrides: { s: '60 里', t: '2 时辰' } })
  assert('formula 公式 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 4. stats
  r = await call({ operation: 'stats', data: [1, 2, 3, 4, 5], distribution: 'normal' })
  assert('stats 统计 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 5. world
  r = await call({ operation: 'world', profile: 'full', planetMass: 1 })
  assert('world 世界编排 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 6. derivation
  r = await call({ operation: 'derivation', derivation: 'pipeline' })
  assert('derivation 推演 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 7. world-map
  r = await call({ operation: 'world-map', ascii: true })
  assert('world-map 地图 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 8. astro
  r = await call({ operation: 'astro', action: 'sun' })
  assert('astro 天文 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 9. finance（内核能力，走 kernel + capability 字段）
  r = await call({ operation: 'kernel', capability: 'finance', op: 'montecarlo', spot: 100, strike: 100, time: 1, volatility: 0.2, simulations: 1000 })
  assert('finance 金融 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  // 10. kernel
  r = await call({ operation: 'kernel', capability: 'integrate', expression: 'sin(x)', from: 0, to: 3.14159265358979, steps: 100 })
  assert('kernel 内核积分 ok:true', r.ok === true, 'error=' + JSON.stringify(r.error))

  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) {
    console.log('FAILURES:')
    for (const f of fails) console.log('  - ' + f)
    process.exit(1)
  }
  console.log('✓ FR-5 反向验收：10 能力全部 ok:true，瘦身未减能。')
  process.exit(0)
} catch (e) {
  console.log('THROW ' + String(e && e.stack ? e.stack : e))
  process.exit(1)
}