/** 内核 M5：六个「零新依赖」扩展能力。
 *
 * special / combinatorics / markov / fractal / nonparam / sysid ——
 * 全部只用已装的 sympy/scipy/numpy，补的是 56 领域里的 2/9/25/52/53/56。
 *
 * 断言全部用**独立锚点**（解析值或手算），不拿另一个引擎的结果当标准答案。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m5-'))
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
const near = (r, expected, tol) => Number.isFinite(r) && Math.abs(r - expected) <= tol

try {
  console.log('-- 1. special（特殊函数）--')
  {
    const erf = await run({ operation: 'kernel', capability: 'special', op: 'erf', x: 1 })
    assert('erf(1) ≈ 0.842701', erf.ok === true && near(erf.value && erf.value.numeric, 0.8427007929497149, 1e-9), String(erf.value && erf.value.numeric))
    const beta = await run({ operation: 'kernel', capability: 'special', op: 'beta', x: 2, y: 3 })
    assert('B(2,3) = 1/12', beta.ok === true && near(beta.value && beta.value.numeric, 1 / 12, 1e-12), String(beta.value && beta.value.numeric))
    const bessel = await run({ operation: 'kernel', capability: 'special', op: 'besselj', n: 0, x: 2.5 })
    assert('J₀(2.5) ≈ -0.048384', bessel.ok === true && near(bessel.value && bessel.value.numeric, -0.048383776468198, 1e-9), String(bessel.value && bessel.value.numeric))
    const bad = await run({ operation: 'kernel', capability: 'special', op: 'nope', x: 1 })
    assert('未知 op → unknown_subcommand', bad.ok === false && bad.error && bad.error.type === 'unknown_subcommand', JSON.stringify(bad.error || '').slice(0, 80))
  }

  console.log('-- 2. combinatorics（组合数学）--')
  {
    const ncr = await run({ operation: 'kernel', capability: 'combinatorics', op: 'nCr', n: 10, k: 3 })
    assert('C(10,3) = 120', ncr.ok === true && near(ncr.value && ncr.value.numeric, 120, 1e-9), String(ncr.value && ncr.value.numeric))
    const npr = await run({ operation: 'kernel', capability: 'combinatorics', op: 'nPr', n: 5, k: 2 })
    assert('P(5,2) = 20', npr.ok === true && near(npr.value && npr.value.numeric, 20, 1e-9), String(npr.value && npr.value.numeric))
    const cat = await run({ operation: 'kernel', capability: 'combinatorics', op: 'catalan', n: 5 })
    assert('Catalan(5) = 42', cat.ok === true && near(cat.value && cat.value.numeric, 42, 1e-9), String(cat.value && cat.value.numeric))
    const part = await run({ operation: 'kernel', capability: 'combinatorics', op: 'partitions', n: 10 })
    assert('p(10) = 42', part.ok === true && near(part.value && part.value.numeric, 42, 1e-9), String(part.value && part.value.numeric))
    const s2 = await run({ operation: 'kernel', capability: 'combinatorics', op: 'stirling2', n: 5, k: 2 })
    assert('S(5,2) = 15', s2.ok === true && near(s2.value && s2.value.numeric, 15, 1e-9), String(s2.value && s2.value.numeric))
  }

  console.log('-- 3. markov（马尔可夫稳态）--')
  {
    const m = await run({ operation: 'kernel', capability: 'markov', transition: [[0.9, 0.1], [0.5, 0.5]] })
    const dist = m.value && Array.isArray(m.value.distribution) ? m.value.distribution : []
    // 手算：π1 = 0.5/(0.1+0.5) = 5/6
    assert('两状态稳态 π = [5/6, 1/6]', m.ok === true && dist.length === 2 && near(dist[0], 5 / 6, 1e-9) && near(dist[1], 1 / 6, 1e-9), JSON.stringify(dist))
    const bad = await run({ operation: 'kernel', capability: 'markov', transition: [[0.9, 0.2], [0.5, 0.5]] })
    assert('非行随机矩阵 → no_solution', bad.ok === false && bad.error && bad.error.type === 'no_solution', JSON.stringify(bad.error || '').slice(0, 90))
  }

  console.log('-- 4. fractal（盒计数维数）--')
  {
    const line = await run({ operation: 'kernel', capability: 'fractal', points: Array.from({ length: 100 }, (_, i) => [i / 100, 0]) })
    assert('直线维数 ≈ 1', line.ok === true && near(line.value && line.value.numeric, 1.0, 0.05), String(line.value && line.value.numeric))
    // 32×32 规整网格，坐标落在 [0, 31/32]：不含 1.0，避免 floor(x/step) 多算一列边界盒。
    const grid = Array.from({ length: 1024 }, (_, i) => [(i % 32) / 32, Math.floor(i / 32) / 32])
    const square = await run({ operation: 'kernel', capability: 'fractal', points: grid })
    assert('平面填充维数 ≈ 2', square.ok === true && near(square.value && square.value.numeric, 2.0, 0.15), String(square.value && square.value.numeric))
  }

  console.log('-- 5. nonparam（非参数统计）--')
  {
    const kde = await run({ operation: 'kernel', capability: 'nonparam', op: 'kde', data: [1, 2, 3, 4, 5], x: 3 })
    assert('KDE 在均值处为正', kde.ok === true && Number.isFinite(kde.value && kde.value.numeric) && kde.value.numeric > 0, String(kde.value && kde.value.numeric))
    const mw = await run({ operation: 'kernel', capability: 'nonparam', op: 'mannwhitney', data: [1, 2, 3, 4, 5], dataY: [10, 11, 12, 13, 14] })
    assert('Mann-Whitney 显著（p<0.05）', mw.ok === true && mw.value && mw.value.numeric < 0.05, String(mw.value && mw.value.numeric))
    const w = await run({ operation: 'kernel', capability: 'nonparam', op: 'wilcoxon', data: [1, 2, 3, 4, 5, 6, 7] })
    assert('Wilcoxon 返回 p 值', w.ok === true && Number.isFinite(w.value && w.value.numeric), String(w.value && w.value.numeric))
  }

  console.log('-- 6. sysid（系统辨识）--')
  {
    const ar1 = await run({ operation: 'kernel', capability: 'sysid', output: Array.from({ length: 30 }, (_, i) => Math.pow(0.8, i)), order: 1 })
    const coef = ar1.value && ar1.value.coefficients ? ar1.value.coefficients.a : []
    assert('AR(1) 还原 a ≈ 0.8', ar1.ok === true && coef.length === 1 && near(coef[0], 0.8, 1e-6), JSON.stringify(coef))
    assert('R² = 1（无噪声）', ar1.ok === true && near(ar1.value && ar1.value.numeric, 1, 1e-9), String(ar1.value && ar1.value.numeric))
    const bad = await run({ operation: 'kernel', capability: 'sysid', output: [1, 2], order: 3 })
    assert('样本太少 → missing_params', bad.ok === false && bad.error && bad.error.type === 'missing_params', JSON.stringify(bad.error || '').slice(0, 90))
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
