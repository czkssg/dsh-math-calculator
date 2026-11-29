/** 内核 W3：数值分析基础（numethods）。
 *
 * 覆盖 56 领域 #6 线性代数（QR/LU/Cholesky/条件数/稀疏）与 #7 数值分析
 * （Lagrange/Newton 插值、三次样条/PCHIP、Romberg/Simpson/Gauss 积分、
 * 数值微分、收敛阶、Jacobi/GS/CG 迭代、Richardson 外推）。
 *
 * 断言用独立锚点：手算的 QR 正交性、x^2 在 [0,1] 的积分 = 1/3、
 * sin 在 0 的导数 = 1、误差 ∝ h^2 → p = 2、三点抛物线插值 0.25。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w3-'))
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
const text = (r) => (r && r.value && typeof r.value.value === 'string' ? r.value.value : '')
const near = (r, expected, tol) => Number.isFinite(r) && Math.abs(r - expected) <= tol
const nm = (args) => run({ operation: 'kernel', capability: 'numethods', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')

try {
  console.log('-- 1. QR / LU / Cholesky --')
  {
    const qr = await nm({ op: 'qr', matA: [[1, 1], [1, 0], [0, 1]] })
    assert('QR 正交性 < 1e-12', qr.ok === true && qr.value.orthogonality < 1e-12, String(qr.value && qr.value.orthogonality))
    assert('QR 重构误差 < 1e-12', qr.ok === true && qr.value.reconstruction < 1e-12, String(qr.value && qr.value.reconstruction))
    assert('Q 为 3×2、R 为 2×2', qr.ok === true && qr.value.q.length === 3 && qr.value.q[0].length === 2 && qr.value.r.length === 2, String(qr.value && qr.value.q))

    const lu = await nm({ op: 'lu', matA: [[4, 3], [6, 3]] })
    assert('LU 重构误差 < 1e-12', lu.ok === true && lu.value.reconstruction < 1e-12, String(lu.value && lu.value.reconstruction))

    const ch = await nm({ op: 'cholesky', matA: [[4, 2], [2, 3]] })
    assert('Cholesky L11 = 2', ch.ok === true && near(ch.value.l[0][0], 2, 1e-12), String(ch.value && JSON.stringify(ch.value.l)))
    assert('Cholesky L22 = sqrt(2)', ch.ok === true && near(ch.value.l[1][1], Math.SQRT2, 1e-12), String(ch.value && JSON.stringify(ch.value.l)))

    const asym = await nm({ op: 'cholesky', matA: [[1, 2], [3, 1]] })
    assert('不对称 → no_solution', asym.ok === false && errType(asym) === 'no_solution', JSON.stringify(asym.error || '').slice(0, 90))
    const notPd = await nm({ op: 'cholesky', matA: [[1, 2], [2, 1]] })
    assert('非正定 → no_solution（不给假 L）', notPd.ok === false && errType(notPd) === 'no_solution', JSON.stringify(notPd.error || '').slice(0, 90))
  }

  console.log('-- 2. 条件数与稀疏 --')
  {
    const c = await nm({ op: 'cond', matA: [[1, 0], [0, 1e-10]] })
    assert('κ₂(diag(1,1e-10)) = 1e10', c.ok === true && near(c.value.numeric, 1e10, 1), String(c.value && c.value.numeric))
    const sp = await nm({ op: 'sparse', matA: [[1, 0, 0], [0, 2, 0], [0, 0, 3]], vecB: [1, 2, 3] })
    assert('稀疏非零 3、密度 1/3', sp.ok === true && sp.value.nnz === 3 && near(sp.value.density, 1 / 3, 1e-12), String(sp.value && sp.value.nnz))
    assert('稀疏求解 = [1,1,1]', sp.ok === true && near(sp.value.solution[0], 1, 1e-9) && near(sp.value.solution[2], 1, 1e-9), String(sp.value && JSON.stringify(sp.value.solution)))
  }

  console.log('-- 3. 插值与样条 --')
  {
    const lg = await nm({ op: 'interp', nodesX: [-1, 0, 1], nodesY: [1, 0, 1], evalAt: 0.5, method: 'lagrange' })
    assert('Lagrange 三点 x^2 在 0.5 → 0.25', lg.ok === true && near(lg.value.numeric, 0.25, 1e-12), String(lg.value && lg.value.numeric))
    const nw = await nm({ op: 'interp', nodesX: [-1, 0, 1], nodesY: [1, 0, 1], evalAt: 0.5, method: 'newton' })
    assert('Newton 差商与 Lagrange 同值', nw.ok === true && near(nw.value.numeric, 0.25, 1e-12), String(nw.value && nw.value.numeric))
    assert('插值节点残差 ≈ 0', lg.ok === true && lg.value.nodeResidual < 1e-12, String(lg.value && lg.value.nodeResidual))
    const spl = await nm({ op: 'spline', nodesX: [0, 1, 2], nodesY: [0, 1, 4], evalAt: 0.5 })
    assert('自然三次样条 x=0.5 → 0.3125', spl.ok === true && near(spl.value.numeric, 0.3125, 1e-12), String(spl.value && spl.value.numeric))
    const pch = await nm({ op: 'spline', nodesX: [0, 1, 2], nodesY: [0, 1, 4], evalAt: 1.5, method: 'pchip' })
    assert('PCHIP 穿过节点（残差 ≈ 0）', pch.ok === true && pch.value.nodeResidual < 1e-12, String(pch.value && pch.value.nodeResidual))
    const bad = await nm({ op: 'interp', nodesX: [0, 1], nodesY: [0, 1], evalAt: 0.5, method: 'cubic' })
    assert('未知插值方法 → unknown_subcommand', bad.ok === false && errType(bad) === 'unknown_subcommand', JSON.stringify(bad.error || '').slice(0, 90))
  }

  console.log('-- 4. 数值积分 --')
  {
    const rb = await nm({ op: 'integrate', expr: 'x^2', from: 0, to: 1, method: 'romberg' })
    assert('Romberg ∫₀¹x² = 1/3', rb.ok === true && near(rb.value.numeric, 1 / 3, 1e-12), String(rb.value && rb.value.numeric))
    const sp2 = await nm({ op: 'integrate', expr: 'x^2', from: 0, to: 1, method: 'simpson', nIter: 100 })
    assert('Simpson ∫₀¹x² = 1/3', sp2.ok === true && near(sp2.value.numeric, 1 / 3, 1e-12), String(sp2.value && sp2.value.numeric))
    const gs = await nm({ op: 'integrate', expr: 'x^2', from: 0, to: 1, method: 'gauss' })
    assert('Gauss-Legendre ∫₀¹x² = 1/3', gs.ok === true && near(gs.value.numeric, 1 / 3, 1e-12), String(gs.value && gs.value.numeric))
    const badI = await nm({ op: 'integrate', expr: 'x^2', from: 0, to: 1, method: 'trapezoid' })
    assert('未知积分方法 → unknown_subcommand', badI.ok === false && errType(badI) === 'unknown_subcommand', JSON.stringify(badI.error || '').slice(0, 90))
  }

  console.log('-- 5. 数值微分与收敛阶 --')
  {
    const d = await nm({ op: 'diff', expr: 'sin(x)', evalAt: 0, method: 'central' })
    assert('中心差 sin\'(0) 误差 < 1e-9', d.ok === true && d.value.error < 1e-9, String(d.value && d.value.error))
    const dc = await nm({ op: 'diff', expr: 'sin(x)', evalAt: 0, method: 'complex' })
    assert('复步法 sin\'(0) 误差 < 1e-12', dc.ok === true && dc.value.error < 1e-12, String(dc.value && dc.value.error))
    const p = await nm({ op: 'convorder', hSeq: [0.1, 0.05, 0.025], errSeq: [0.01, 0.0025, 0.000625] })
    assert('误差 ∝ h^2 → p = 2', p.ok === true && near(p.value.numeric, 2, 1e-9), String(p.value && p.value.numeric))
  }

  console.log('-- 6. 迭代法与 Richardson --')
  {
    const jb = await nm({ op: 'iterative', matA: [[4, 1], [1, 3]], vecB: [1, 2], method: 'jacobi', tol: 1e-12 })
    assert('Jacobi 收敛到真解（残差 < 1e-9）', jb.ok === true && jb.value.residual < 1e-9, String(jb.value && jb.value.residual))
    assert('Jacobi 解 = [1/11, 7/11]', jb.ok === true && near(jb.value.solution[0], 1 / 11, 1e-9) && near(jb.value.solution[1], 7 / 11, 1e-9), String(jb.value && JSON.stringify(jb.value.solution)))
    const cg = await nm({ op: 'iterative', matA: [[4, 1], [1, 3]], vecB: [1, 2], method: 'cg' })
    assert('共轭梯度与直接解一致', cg.ok === true && cg.value.residual < 1e-9, String(cg.value && cg.value.residual))
    const noIter = await nm({ op: 'iterative', matA: [[0, 1], [1, 0]], vecB: [1, 1], method: 'jacobi' })
    assert('对角含 0 → no_solution', noIter.ok === false && errType(noIter) === 'no_solution', JSON.stringify(noIter.error || '').slice(0, 90))
    const rich = await nm({ op: 'richardson', hSeq: [0.1, 0.05], valSeq: [1.01, 1.0025], orderP: 2 })
    assert('Richardson 消去 O(h²) → 1', rich.ok === true && near(rich.value.numeric, 1, 1e-12), String(rich.value && rich.value.numeric))
  }

  console.log('-- 7. 拒绝路径 --')
  {
    const badOp = await nm({ op: 'nope' })
    assert('未知 op → unknown_subcommand', badOp.ok === false && errType(badOp) === 'unknown_subcommand', JSON.stringify(badOp.error || '').slice(0, 90))
    const noOp = await nm({ matA: [[1]] })
    assert('缺 op → missing_params', noOp.ok === false && errType(noOp) === 'missing_params', JSON.stringify(noOp.error || '').slice(0, 90))
    const noMat = await nm({ op: 'qr' })
    assert('缺 matA → missing_params', noMat.ok === false && errType(noMat) === 'missing_params', JSON.stringify(noMat.error || '').slice(0, 90))
    const noBound = await nm({ op: 'integrate', expr: 'x^2' })
    assert('积分缺 from/to → missing_params', noBound.ok === false && errType(noBound) === 'missing_params', JSON.stringify(noBound.error || '').slice(0, 90))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
  process.exit(0)
}
