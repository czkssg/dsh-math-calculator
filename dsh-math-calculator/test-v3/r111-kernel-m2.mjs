/** 本地内核 M2：14 个能力的守护测试。
 *
 * M1（r110）只验 4 个符号能力；这一套补齐 scipy/numpy 侧：
 * dsolve/series/limit/linalg/stats/optimize/root_find/number_theory/fft/ode_num，
 * 以及参数透传与错误映射（未知 op、同号区间、缺参数）。
 *
 * ⚠ 内核是常驻子进程，末尾必须 shutdown + process.exit。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m2-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const kernelMod = await import(pathToFileURL(join(root, 'lib/features/kernel/client.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const run = (args) => tool.execute(args, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))
const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= tol

try {
  console.log('-- 1. 能力表 --')
  {
    const caps = await run({ operation: 'kernel', capability: 'capabilities' })
    const body = caps.value && typeof caps.value === 'object' ? caps.value : {}
    const names = Object.keys(body.capabilities ?? {})
    // 只校验下限：加能力是常态，写死数字会让每次扩展都红一次（M5 就红过）。
    assert('能力数 ≥ 20', names.length >= 20, '实际 ' + names.length + '：' + names.join(','))
    for (const name of ['dsolve', 'series', 'limit', 'linalg', 'stats', 'optimize', 'root_find', 'number_theory', 'fft', 'ode_num']) {
      assert('能力表含 ' + name, names.includes(name))
    }
  }

  console.log('-- 2. 符号计算（sympy）--')
  {
    const d = await run({ operation: 'kernel', capability: 'dsolve', equation: "y' + y = 0" })
    assert('y\'+y=0 解出 exp(-x)', d.ok === true && /exp\(-x\)/.test(text(d)), text(d).slice(0, 80))
    const s = await run({ operation: 'kernel', capability: 'series', expression: 'sin(x)', degree: 6 })
    assert('sin(x) 展开到 6 阶', s.ok === true && /x\*\*3\/6/.test(text(s)), text(s).slice(0, 90))
    const l = await run({ operation: 'kernel', capability: 'limit', expression: 'sin(x)/x', to: 0 })
    assert('sin(x)/x → 1', l.ok === true && /：1（/.test(text(l)), text(l).slice(0, 80))
  }

  console.log('-- 3. 数值计算（numpy/scipy）--')
  {
    const det = await run({ operation: 'kernel', capability: 'linalg', op: 'det', matrix: [[1, 2], [3, 4]] })
    assert('det 2×2 = -2', det.ok === true && near(det.value && det.value.numeric, -2, 1e-9), JSON.stringify(det.error || (det.value && det.value.numeric)).slice(0, 90))
    const eig = await run({ operation: 'kernel', capability: 'linalg', op: 'eig', matrix: [[2, 0], [0, 3]] })
    assert('eig 对角阵给 2,3', eig.ok === true && /2/.test(text(eig)) && /3/.test(text(eig)), text(eig).slice(0, 80))
    const rank = await run({ operation: 'kernel', capability: 'linalg', op: 'rank', matrix: [[1, 2], [2, 4]] })
    assert('rank 退化矩阵 = 1', rank.ok === true && near(rank.value && rank.value.numeric, 1, 1e-9), String(rank.value && rank.value.numeric))
    const desc = await run({ operation: 'kernel', capability: 'stats', op: 'describe', data: [1, 2, 3, 4, 5] })
    assert('describe mean=3', desc.ok === true && near(desc.value && desc.value.numeric, 3, 1e-9), String(desc.value && desc.value.numeric))
    const cdf = await run({ operation: 'kernel', capability: 'stats', op: 'norm_cdf', x: 1.96 })
    assert('norm_cdf(1.96) ≈ 0.975', cdf.ok === true && near(cdf.value && cdf.value.numeric, 0.9750021, 1e-6), String(cdf.value && cdf.value.numeric))
    const opt = await run({ operation: 'kernel', capability: 'optimize', expression: 'x^2+y^2', vars: ['x', 'y'] })
    assert('min(x²+y²) ≈ 0', opt.ok === true && near(opt.value && opt.value.numeric, 0, 1e-6), String(opt.value && opt.value.numeric))
    const root = await run({ operation: 'kernel', capability: 'root_find', expression: 'x^2-2', bracket: [0, 2] })
    assert('x²-2 在 [0,2] 根 ≈ 1.4142', root.ok === true && near(root.value && root.value.numeric, Math.SQRT2, 1e-9), String(root.value && root.value.numeric))
    const fft = await run({ operation: 'kernel', capability: 'fft', data: [1, 2, 3, 4] })
    assert('fft([1,2,3,4]) 首项 = 10', fft.ok === true && /^内核（numpy）：10/.test(text(fft)), text(fft).slice(0, 60))
    const ode = await run({ operation: 'kernel', capability: 'ode_num', system: { y: '-y' }, initial: { y: 1 }, t1: 1, samples: 5 })
    assert('y\'=-y 数值解末端 ≈ 0.3679', ode.ok === true && near(ode.value && ode.value.numeric, Math.exp(-1), 1e-3), String(ode.value && ode.value.numeric))
  }

  console.log('-- 4. 数论 --')
  {
    const f = await run({ operation: 'kernel', capability: 'number_theory', op: 'factor', n: 360 })
    assert('360 = 2^3 × 3^2 × 5', f.ok === true && /2\^3/.test(text(f)) && /3\^2/.test(text(f)), text(f).slice(0, 60))
    const p = await run({ operation: 'kernel', capability: 'number_theory', op: 'isprime', n: 97 })
    assert('97 是素数', p.ok === true && /True/.test(text(p)), text(p).slice(0, 40))
    const t = await run({ operation: 'kernel', capability: 'number_theory', op: 'totient', n: 36 })
    assert('φ(36) = 12', t.ok === true && near(t.value && t.value.numeric, 12, 1e-9), String(t.value && t.value.numeric))
  }

  console.log('-- 5. 错误映射（该拒绝的拒绝）--')
  {
    const badOp = await run({ operation: 'kernel', capability: 'linalg', op: 'nope', matrix: [[1]] })
    assert('未知 linalg op → unknown_subcommand', badOp.ok === false && badOp.error && badOp.error.type === 'unknown_subcommand', JSON.stringify(badOp.error).slice(0, 90))
    const badBracket = await run({ operation: 'kernel', capability: 'root_find', expression: 'x^2+1', bracket: [0, 2] })
    assert('同号区间 → no_solution', badBracket.ok === false && badBracket.error && badBracket.error.type === 'no_solution', JSON.stringify(badBracket.error).slice(0, 90))
    const noSystem = await run({ operation: 'kernel', capability: 'ode_num', initial: { y: 1 } })
    assert('ode_num 缺 system → missing_params', noSystem.ok === false && noSystem.error && noSystem.error.type === 'missing_params', JSON.stringify(noSystem.error).slice(0, 90))
    const noData = await run({ operation: 'kernel', capability: 'stats', op: 'describe' })
    assert('stats 缺 data → missing_params', noData.ok === false && noData.error && noData.error.type === 'missing_params', JSON.stringify(noData.error).slice(0, 90))
    const unsafe = await run({ operation: 'kernel', capability: 'integrate', expression: "__import__('os')" })
    assert('__import__ 仍被拒', unsafe.ok === false && unsafe.error && unsafe.error.type === 'invalid_argument', JSON.stringify(unsafe.error).slice(0, 80))
  }
} catch (e) {
  fails.push('套件异常: ' + e.message)
  console.log('  FAIL 套件异常 :: ' + e.message)
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
try { await kernelMod.shutdownKernel() } catch { /* 关不掉也要退出 */ }
process.exit(fails.length > 0 ? 1 : 0)
