/** 内核 M12：图算法/二次规划/Sobol/小波/Cox/FEM2D。
 *
 * 六个能力补的是 56 领域落账表第三节「缺失的经典算法」中的可落地条目。
 * 每条锚点都独立可验：匹配数、最大流值、QP 解析最优、Sobol 低差异点、
 * Haar 正交变换、Cox 手推方程 u^2-u-1=0、2D 泊松解析中心值。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m12-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const k = (capability, args) => tool.execute({ operation: 'kernel', capability, ...args }, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))
const near = (a, b, tol) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= tol

try {
  console.log('-- 图算法：二分图匹配 --')
  {
    const r = await k('graph_alg', { op: 'matching', matrix: [[1, 1, 0], [0, 1, 1], [0, 0, 1]] })
    assert('单位上三角匹配数 = 3', r.ok === true && r.value && r.value.matched === 3, JSON.stringify(r.value && r.value.matched))
    assert('返回 3 条配对', r.ok === true && Array.isArray(r.value && r.value.pairs) && r.value.pairs.length === 3, String(r.value && r.value.pairs && r.value.pairs.length))
    const smaller = await k('graph_alg', { op: 'matching', matrix: [[1, 0], [1, 0]] })
    assert('Hall 条件失败 → 匹配数 1', smaller.ok === true && smaller.value && smaller.value.matched === 1, JSON.stringify(smaller.value && smaller.value.matched))
  }

  console.log('-- 图算法：最大流 --')
  {
    const caps = [[0, 3, 2, 0], [0, 0, 5, 2], [0, 0, 0, 3], [0, 0, 0, 0]]
    const r = await k('graph_alg', { op: 'flow', matrix: caps, sourceNode: 0, sinkNode: 3 })
    assert('最大流 = 5', r.ok === true && near(r.value && r.value.numeric, 5, 1e-9), JSON.stringify(r.value && r.value.numeric))
    assert('流向给出 5 条边', r.ok === true && Array.isArray(r.value.flow) && r.value.flow.length === 5, String(r.value && r.value.flow && r.value.flow.length))
    const square = await k('graph_alg', { op: 'flow', matrix: [[0, 1], [0, 0], [0, 0]] })
    assert('非方阵 → 明确报错', square.ok === false, text(square).slice(0, 70))
  }

  console.log('-- 二次规划 --')
  {
    const free = await k('qp', { hessian: [[2, 0], [0, 2]], linear: [-2, -4] })
    assert('无约束最优 x = [1, 2]', free.ok === true && near(free.value.solution[0], 1, 1e-6) && near(free.value.solution[1], 2, 1e-6), JSON.stringify(free.value && free.value.solution))
    assert('无约束目标值 = -5', free.ok === true && near(free.value.numeric, -5, 1e-6), String(free.value && free.value.numeric))
    assert('梯度范数 ≈ 0', free.ok === true && near(free.value.gradientNorm, 0, 1e-6), String(free.value && free.value.gradientNorm))
    const bound = await k('qp', { hessian: [[2, 0], [0, 2]], linear: [-2, -4], ineq: [[1, 1]], ineqB: [1] })
    assert('约束 x1+x2<=1 生效 → x = [0, 1]', bound.ok === true && near(bound.value.solution[0], 0, 1e-6) && near(bound.value.solution[1], 1, 1e-6), JSON.stringify(bound.value && bound.value.solution))
    assert('约束下目标值 = -3', bound.ok === true && near(bound.value.numeric, -3, 1e-6), String(bound.value && bound.value.numeric))
    assert('约束解与无约束解不同', bound.ok === true && Math.abs(bound.value.solution[0] - 1) > 0.5, JSON.stringify(bound.value && bound.value.solution))
  }

  console.log('-- Sobol 低差异序列 --')
  {
    const r = await k('sobol', { dimension: 2, samples: 4, scramble: false })
    const pts = (r.value && r.value.points) || []
    assert('返回 4 个二维点', r.ok === true && pts.length === 4 && pts.every((p) => Array.isArray(p) && p.length === 2), JSON.stringify(pts))
    assert('首点为原点', r.ok === true && pts.length === 4 && near(pts[0][0], 0, 1e-12) && near(pts[0][1], 0, 1e-12), JSON.stringify(pts[0]))
    assert('次点为 (0.5, 0.5)', r.ok === true && pts.length === 4 && near(pts[1][0], 0.5, 1e-12) && near(pts[1][1], 0.5, 1e-12), JSON.stringify(pts[1]))
    assert('全部点落在单位区间内', r.ok === true && pts.every((p) => p.every((v) => v >= 0 && v < 1)), JSON.stringify(pts))
    const scrambled = await k('sobol', { dimension: 3, samples: 8, scramble: true })
    assert('三维打乱仍出 8 点', scrambled.ok === true && Array.isArray(scrambled.value.points) && scrambled.value.points.length === 8, String(scrambled.value && scrambled.value.points && scrambled.value.points.length))
  }

  console.log('-- 小波变换 --')
  {
    const r = await k('wavelet', { signal: [4, 6, 10, 12], level: 1 })
    const a = (r.value && r.value.approximation) || []
    const d = (r.value && r.value.details && r.value.details[0]) || []
    assert('一层近似 = [7.0711, 15.5563]', r.ok === true && near(a[0], 7.071067811865475, 1e-9) && near(a[1], 15.556349186104045, 1e-9), JSON.stringify(a))
    assert('一层细节 = [-1.4142, -1.4142]', r.ok === true && near(d[0], -1.414213562373095, 1e-9) && near(d[1], -1.414213562373095, 1e-9), JSON.stringify(d))
    assert('重构误差 < 1e-12', r.ok === true && near(r.value.reconstructionError, 0, 1e-12), String(r.value && r.value.reconstructionError))
    const odd = await k('wavelet', { signal: [1, 2, 3, 4, 5], level: 1 })
    assert('奇数长度补零后仍可分解', odd.ok === true && Array.isArray(odd.value.approximation), text(odd).slice(0, 70))
  }

  console.log('-- Cox 比例风险 --')
  {
    const r = await k('cox', { times: [1, 2, 3, 4], covariates: [[0], [1], [1], [0]] })
    assert('β = 0.481211825（手推 u^2-u-1=0）', r.ok === true && near(r.value.coefficients[0], 0.48121182505960347, 1e-8), JSON.stringify(r.value && r.value.coefficients))
    assert('风险比 = 黄金比 1.618034', r.ok === true && near(r.value.hazardRatios[0], 1.6180339887498949, 1e-6), JSON.stringify(r.value && r.value.hazardRatios))
    assert('score 收敛到 0', r.ok === true && near(r.value.scoreNorm, 0, 1e-8), String(r.value && r.value.scoreNorm))
    const flipped = await k('cox', { times: [1, 2, 3, 4], covariates: [[1], [0], [0], [1]] })
    assert('协变量翻转 → β 精确变号', flipped.ok === true && near(flipped.value.coefficients[0], -0.48121182505960347, 1e-8), JSON.stringify(flipped.value && flipped.value.coefficients))
  }

  console.log('-- 二维泊松有限元 --')
  {
    const exact = 0.07367135327213734
    const r16 = await k('fem2d', { gridN: 16 })
    const c16 = r16.ok === true ? r16.value.numeric : Number.NaN
    assert('gridN=16 中心值误差 < 1%', r16.ok === true && Math.abs(c16 - exact) / exact < 0.01, String(c16))
    const r32 = await k('fem2d', { gridN: 32 })
    const c32 = r32.ok === true ? r32.value.numeric : Number.NaN
    assert('gridN=32 比 gridN=16 更接近解析解', r32.ok === true && Math.abs(c32 - exact) < Math.abs(c16 - exact), String(c32) + ' vs ' + String(c16))
    assert('返回网格节点数', r16.ok === true && typeof r16.value.nodes === 'number' && r16.value.nodes > 0, String(r16.value && r16.value.nodes))
  }
} catch (err) {
  fails.push('抛出异常: ' + String(err && err.message ? err.message : err))
  console.log('  FAIL 抛出异常 :: ' + String(err && err.stack ? err.stack : err))
}

console.log('')
console.log((fails.length === 0 ? '通过 ' : '通过 ') + pass + '，失败 ' + fails.length)
if (fails.length > 0) {
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
process.exit(0)
