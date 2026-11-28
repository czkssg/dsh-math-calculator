/** 本地内核（双体架构）：kernel operation 走 Python 进程的 JSON-RPC。
 *
 * 探针实测（2026-11-29）：sympy 1.14 + scipy 1.17 可用；冷启动 ~2.4s，常驻后单次 4~7ms。
 * 这一套守护：协议握手、符号积分/求导/化简/解方程、安全闸、错误映射。
 *
 * ⚠ 内核是常驻子进程，套件末尾必须 process.exit，否则事件循环不退出。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 没有 Python 的环境直接跳过——内核是可选增强，不能让全量变红。 */
const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const kernelMod = await import(pathToFileURL(join(root, 'lib/features/kernel/client.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
async function run(args) { return tool.execute(args, {}) }
const near = (a, b, tol) => Number.isFinite(a) && Math.abs(a - b) <= tol

try {
  console.log('-- 1. 握手与能力表 --')
  {
    const h = await run({ operation: 'kernel', capability: 'health' })
    assert('kernel health 可用', h.ok === true, h.error && h.error.message)
    // 契约版本会随能力扩展升版（1.0 → 1.1），断言只验「是 1.x」，不写死次版本。
    assert('返回 Python 版本与契约版本', /3\.\d+/.test(String(h.result)) && /1\.\d/.test(String(h.result)), String(h.result).slice(0, 80))
    const c = await run({ operation: 'kernel', capability: 'capabilities' })
    assert('capabilities 列出能力', c.ok === true && /integrate/.test(String(c.result)), String(c.result).slice(0, 80))
  }

  console.log('-- 2. 符号计算（TS 侧做不到的部分）--')
  {
    const integ = await run({ operation: 'kernel', capability: 'integrate', expression: 'sin(x)', variable: 'x', from: 0, to: 1 })
    assert('∫₀¹ sin x dx = 1-cos(1)', integ.ok === true && /1 - cos\(1\)/.test(String(integ.result)), String(integ.result).slice(0, 90))
    assert('数值 ≈ 0.4596976941', integ.ok === true && near(integ.value && integ.value.numeric, 0.4596976941318603, 1e-9), String(integ.ok && integ.value && integ.value.numeric))
    const diff = await run({ operation: 'kernel', capability: 'differentiate', expression: 'x^3', variable: 'x' })
    assert('d(x³)/dx = 3x²', diff.ok === true && /3\*x\*\*2|3\*x\^2/.test(String(diff.result)), String(diff.result).slice(0, 80))
    const simp = await run({ operation: 'kernel', capability: 'simplify', expression: 'sin(x)^2+cos(x)^2' })
    assert('sin²+cos² 化简为 1', simp.ok === true && /：1（/.test(String(simp.result)), String(simp.result).slice(0, 80))
    const sol = await run({ operation: 'kernel', capability: 'solve', expression: 'x^2-4', equation: 'x^2-4=0' })
    assert('x²-4=0 解出 ±2', sol.ok === true && /-2/.test(String(sol.result)) && /2/.test(String(sol.result)), String(sol.result).slice(0, 80))
  }

  console.log('-- 3. 安全闸（表达式不是代码）--')
  {
    const unsafe = await run({ operation: 'kernel', capability: 'integrate', expression: "__import__('os').system('ls')" })
    assert('__import__ 被拒（invalid_argument）', unsafe.ok === false && unsafe.error && unsafe.error.type === 'invalid_argument', JSON.stringify(unsafe.error).slice(0, 100))
    const attr = await run({ operation: 'kernel', capability: 'integrate', expression: 'os.system("ls")' })
    assert('属性访问被拒', attr.ok === false, JSON.stringify(attr.error).slice(0, 80))
  }

  console.log('-- 4. 错误映射 --')
  {
    const noCap = await run({ operation: 'kernel', capability: 'no_such' })
    assert('未知能力 → unknown_subcommand', noCap.ok === false && noCap.error && noCap.error.type === 'unknown_subcommand', JSON.stringify(noCap.error).slice(0, 100))
    const noCapability = await run({ operation: 'kernel' })
    assert('缺 capability → missing_params', noCapability.ok === false && noCapability.error && noCapability.error.type === 'missing_params', JSON.stringify(noCapability.error).slice(0, 100))
    const badExpr = await run({ operation: 'kernel', capability: 'integrate', expression: 'sin(' })
    assert('语法错 → syntax', badExpr.ok === false && badExpr.error && badExpr.error.type === 'syntax', JSON.stringify(badExpr.error).slice(0, 100))
  }
} catch (e) {
  fails.push('套件异常: ' + e.message)
  console.log('  FAIL 套件异常 :: ' + e.message)
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
try {
  await kernelMod.shutdownKernel()
} catch {
  /* 关不掉也要退出 */
}
process.exit(fails.length > 0 ? 1 : 0)
