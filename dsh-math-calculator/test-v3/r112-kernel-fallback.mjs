/** 内核 M4：不可用时的降级（回退内置）与「不硬猜」。
 *
 * 场景：用户机器没装 Python / 内核起不来。
 * 期望：
 *   - 有内置等价物的（integrate→integral、simplify、solve…）自动回退，并在 notice 说明；
 *   - 没有对应物的（dsolve/series/limit/linalg…）**报 unavailable，不硬给一个错结果**；
 *   - 内置能力本身不受影响（这是拆分的底线）。
 *
 * ⚠ 本套用不存在的可执行文件模拟「内核不可用」，所以必须在 import 前设环境变量。
 */
process.env.LOCALMATH_PYTHON = 'no-such-python-' + Date.now()
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m4-'))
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
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))

try {
  console.log('-- 1. 有等价内置能力的 → 自动回退 --')
  {
    const integ = await run({ operation: 'kernel', capability: 'integrate', expression: 'x^2', from: 0, to: 3 })
    assert('integrate 回退后仍成功', integ.ok === true, JSON.stringify(integ.error || '').slice(0, 100))
    assert('结果数值正确（∫₀³x²=9）', /9/.test(text(integ)), text(integ).slice(0, 80))
    assert('notice 说明已回退', /回退/.test(String(integ.notice || '')), String(integ.notice || '').slice(0, 80))
    const simp = await run({ operation: 'kernel', capability: 'simplify', expression: 'x+x' })
    assert('simplify 回退成功', simp.ok === true && /2\*x/.test(text(simp)), text(simp).slice(0, 60))
    const sol = await run({ operation: 'kernel', capability: 'solve', expression: 'x^2-4' })
    assert('solve 回退成功', sol.ok === true, JSON.stringify(sol.error || '').slice(0, 100))
  }

  console.log('-- 2. 没有等价物的 → 不硬猜，报 unavailable --')
  {
    const d = await run({ operation: 'kernel', capability: 'dsolve', equation: "y' + y = 0" })
    assert('dsolve 不回退（不猜）', d.ok === false && d.error && d.error.type === 'unavailable', JSON.stringify(d.error || '').slice(0, 120))
    assert('hint 指明装什么', /Python|sympy/.test(String((d.error && d.error.hint) || '')), String((d.error && d.error.hint) || '').slice(0, 90))
    const l = await run({ operation: 'kernel', capability: 'limit', expression: 'sin(x)/x', to: 0 })
    assert('limit 不回退（不猜）', l.ok === false && l.error && l.error.type === 'unavailable', JSON.stringify(l.error || '').slice(0, 100))
  }

  console.log('-- 3. 内置能力不受内核影响（拆分底线）--')
  {
    const builtin = await run({ operation: 'integral', expression: 'x^2', from: 0, to: 3 })
    assert('内置 integral 直接可用', builtin.ok === true && /9/.test(text(builtin)), text(builtin).slice(0, 70))
    const formula = await run({ operation: 'formula', formula: 'kinetic_energy', overrides: { m: '1000 kg', v: '20 m/s' } })
    assert('公式库仍可用', formula.ok === true, JSON.stringify(formula.error || '').slice(0, 90))
  }

  console.log('-- 4. 回退不丢错误类型 --')
  {
    const noCap = await run({ operation: 'kernel', capability: 'no_such_capability' })
    assert('未知能力仍是 unknown_subcommand', noCap.ok === false && noCap.error && noCap.error.type === 'unknown_subcommand', JSON.stringify(noCap.error || '').slice(0, 100))
  }
} catch (e) {
  fails.push('套件异常: ' + e.message)
  console.log('  FAIL 套件异常 :: ' + e.message)
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
process.exit(fails.length > 0 ? 1 : 0)
