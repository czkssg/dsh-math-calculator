/** 领域覆盖守护 第二批（第十二批压测产物）。
 *
 * 这批能力全在内核 Python 里，且【不是顶层 operation】，
 * 必须写 { operation:"kernel", capability:"<名>", ... } 才会路由到内核。
 * 16 条各取一个可独立手算/解析的锚点，防止领域覆盖只是文档上的水分。
 *
 * 覆盖：克里金 / 敏感性 / 试验设计 / Sobol / 有限元 / 命题证明 / 归结证明 /
 *       信息论 / 图算法 / 代数数论 / 小波 / 最优控制 / 博弈论 / 同调
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
const hasPython = pythonProbe.status === 0
if (!hasPython) { console.log('未检测到 Python，跳过内核领域覆盖（内置计算不受影响）'); console.log('通过 0，失败 0'); process.exit(0) }

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-domain2-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
const assert = (name, cond, detail) => { if (cond) { pass += 1; console.log('  ok   ' + name) } else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) } }
const K = (capability, extra) => ({ operation: 'kernel', capability, ...extra })
const run = (args) => tool.execute(args, {})
const val = (r) => (r && r.value && typeof r.value === 'object') ? r.value : {}
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= (tol === undefined ? 1e-6 : tol) * Math.max(1, Math.abs(b))

const PLANE = [[0,0,0],[1,0,2],[0,1,3],[1,1,5]]

try {
  console.log('-- 克里金 --')
  {
    const o = val(await run(K('kriging', { op: 'ordinary', samplePoints: PLANE, queryPoint: [0.5, 0.5] })))
    assert('普通克里金 平面 z=2x+3y @(0.5,0.5) → 2.5', near(o.numeric, 2.5), JSON.stringify(o).slice(0, 160))
    assert('克里金 4 样本等权 0.25', Array.isArray(o.weights) && o.weights.length === 4 && o.weights.every(w => near(w, 0.25, 1e-9)))
    const v = val(await run(K('kriging', { op: 'variogram', samplePoints: PLANE })))
    assert('经验变异函数：h≈1.13807 → γ≈4.33333', near(v.lags && v.lags[0], 1.138071, 1e-4) && near(v.gammas && v.gammas[0], 4.333333, 1e-6), JSON.stringify(v).slice(0, 160))
  }

  console.log('-- 敏感性 / 试验设计 / Sobol --')
  {
    const s = val(await run(K('sensitivity', { expr: 'x**2*y', vars: ['x', 'y'], point: { x: 2, y: 3 } })))
    assert('敏感性 f=x²y @(2,3)：弹性 x=2、y=1', near(s.sensitivities && s.sensitivities.x, 2) && near(s.sensitivities && s.sensitivities.y, 1), JSON.stringify(s).slice(0, 160))
    const d = val(await run(K('doe', { factors: 2, levels: 2 })))
    assert('全因子 2×2 → 4 次', d.numeric === 4 && Array.isArray(d.design) && d.design.length === 4, JSON.stringify(d).slice(0, 160))
    const sb = val(await run(K('sobol', { dimension: 2, samples: 8 })))
    assert('Sobol 2 维 8 点：星差 0.125', sb.numeric === 0.125 && Array.isArray(sb.points) && sb.points.length === 8, JSON.stringify(sb).slice(0, 160))
  }

  console.log('-- 有限元 --')
  {
    const f = val(await run(K('fem', { left: 0, right: 0, source: 1, nodes: 11 })))
    assert('1D Poisson FEM -u\'\'=1 中点 u(0.5)=0.125', near(f.numeric, 0.125) && near(f.solution && f.solution[5], 0.125), JSON.stringify(f).slice(0, 200))
  }

  console.log('-- 命题证明 / 归结证明 --')
  {
    const pf = val(await run(K('proof', { clauses1: [[1, 2], [-1]], clauses2: [[-2]] })))
    assert('命题等价性判定：两侧不等价', pf.equivalent === false, JSON.stringify(pf).slice(0, 160))
    const pv = val(await run(K('prover', { op: 'resolve', premises: ['man(socrates)', 'forall x. man(x) -> mortal(x)'], conclusion: 'mortal(socrates)' })))
    assert('归结证明 三段论成立（valid=true, 3 步）', pv.valid === true && pv.stepCount === 3, JSON.stringify(pv).slice(0, 160))
  }

  console.log('-- 信息论 --')
  {
    const e = val(await run(K('info', { op: 'entropy', probabilities: [0.5, 0.5] })))
    assert('二元等概熵 = 1 bit', e.numeric === 1, JSON.stringify(e).slice(0, 160))
    const h = val(await run(K('info', { op: 'hamming', bits: [1, 0, 1, 1] })))
    assert('Hamming(7,4) 1011 → 码字 0110011', Array.isArray(h.code) && h.code.join(',') === '0,1,1,0,0,1,1', JSON.stringify(h).slice(0, 160))
  }

  console.log('-- 图算法 / 代数数论 --')
  {
    const g = val(await run(K('graph_alg', { op: 'flow', matrix: [[0,3,2,0],[0,0,0,2],[0,0,0,3],[0,0,0,0]], sourceNode: 0, sinkNode: 3 })))
    assert('最大流 0→3 = 4', g.numeric === 4, JSON.stringify(g).slice(0, 160))
    const nf = val(await run(K('numberfield', { op: 'pell', poly: 'x^2-2' })))
    assert('Pell x²-2y²=1 最小解 (3,2)', nf.x === 3 && nf.y === 2 && nf.residual === 0, JSON.stringify(nf).slice(0, 160))
  }

  console.log('-- 小波 / 最优控制 --')
  {
    const w = val(await run(K('wavelet', { signal: [1, 2, 3, 4] })))
    assert('Haar 一层重构误差 ≈ 0（<1e-12）', typeof w.reconstructionError === 'number' && w.reconstructionError < 1e-12, String(w.reconstructionError))
    const oc = val(await run(K('optimal_control', { op: 'hjb', stateGain: -1, inputGain: 1, q: 1, r: 1 })))
    assert('HJB LQ：Riccati P=√2−1≈0.414214', near(oc.riccatiP, Math.SQRT2 - 1, 1e-9), JSON.stringify(oc).slice(0, 160))
  }

  console.log('-- 博弈论 / 同调 --')
  {
    const gm = val(await run(K('game', { op: 'nash', payoff: [[3, 0], [5, 1]], payoff2: [[3, 5], [0, 1]] })))
    assert('囚徒困境 纯纳什 = (行2, 列2)', JSON.stringify(gm.equilibria) === '[[1,1]]', JSON.stringify(gm).slice(0, 160))
    const hm = val(await run(K('homology', { op: 'simplicial', facets: [[0, 1, 2]] })))
    assert('实心三角形 Betti=[1,0,0]、χ=1', JSON.stringify(hm.betti) === '[1,0,0]' && hm.euler === 1, JSON.stringify(hm).slice(0, 160))
  }
} catch (e) {
  fails.push('THROW ' + String(e && e.message))
  console.log('  FAIL throw :: ' + String(e && e.stack).slice(0, 300))
}

console.log('---')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { console.log(fails.join('\n')); process.exit(1) }
process.exit(0)
