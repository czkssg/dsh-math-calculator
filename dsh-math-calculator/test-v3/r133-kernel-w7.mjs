/** 内核 W7：计算几何与地统计补全（geometry 新能力 + kriging 四个 op）。
 *
 * 覆盖 56 领域 #15（计算几何）六项与 #48（空间统计）四项：凸包、Delaunay、Voronoi、
 * 多边形相交、点定位、线段求交、经验变异函数、泛克里金、Moran 空间自相关、协方差模型。
 *
 * 锚点全部独立可手算：正方形 5 点（含中心）凸包 4 顶点、面积 4、周长 8；
 * 单位直角三角形面积 1/2；正方形 Delaunay 得 2 个三角形、面积 1；
 * 4 角 + 中心点的 Voronoi 只有中心单元有界，面积 1/2（菱形，对角线各 1）；
 * 两个 2x2 正方形错开 1 格的交集是 1x1、面积 1；
 * 对角线 [(0,0),(2,2)] 与 [(0,2),(2,0)] 交于 (1,1)；
 * 三点 (0,0,1)(1,0,2)(0,1,3) 的变异函数：距离 1 两对 γ=0.5、距离 √2 一对 γ=2；
 * 平面 z=x+2y 上泛克里金在 (0.5,0.5) 必得 1.5；
 * 共线三点 (0,0,1)(1,0,2)(2,0,3) 反距离权重 S0=5，Moran I = (3/5)(-1)/2 = -0.3；
 * 球状模型 sill=2 range=1 nugget=0 在 h=0.5 处 γ=1.375，协方差 C=0.625。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w7-'))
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
const geo = (args) => run({ operation: 'kernel', capability: 'geometry', ...args })
const kr = (args) => run({ operation: 'kernel', capability: 'kriging', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const has = (a, b) => typeof a === 'string' && a.includes(b)

try {
  console.log('-- 1. 凸包 --')
  {
    const r = await geo({ op: 'hull', points: [[0, 0], [2, 0], [2, 2], [0, 2], [1, 1]] })
    assert('正方形 5 点（含中心）凸包 4 顶点', r.ok === true && Array.isArray(val(r, 'vertices')) && val(r, 'vertices').length === 4, String(val(r, 'vertices') ? val(r, 'vertices').length : r.error))
    assert('凸包面积 4', near(val(r, 'area'), 4, 1e-9), String(val(r, 'area')))
    assert('凸包周长 8', near(val(r, 'perimeter'), 8, 1e-9), String(val(r, 'perimeter')))
    const t = await geo({ op: 'hull', points: [[0, 0], [1, 0], [0, 1]] })
    assert('单位直角三角形面积 1/2', t.ok === true && near(val(t, 'area'), 0.5, 1e-12), String(val(t, 'area')))
    assert('三点全是凸包顶点', Array.isArray(val(t, 'indices')) && val(t, 'indices').length === 3, String(val(t, 'indices')))
  }

  console.log('-- 2. Delaunay 三角剖分 --')
  {
    const r = await geo({ op: 'delaunay', points: [[0, 0], [1, 0], [1, 1], [0, 1]] })
    assert('正方形剖成 2 个三角形', r.ok === true && val(r, 'triangleCount') === 2, String(val(r, 'triangleCount')))
    assert('三角形面积和 = 正方形面积 1', near(val(r, 'area'), 1, 1e-12), String(val(r, 'area')))
    assert('simplices 每项 3 个顶点', Array.isArray(val(r, 'simplices')) && val(r, 'simplices').every((s) => Array.isArray(s) && s.length === 3), String(val(r, 'simplices')))
  }

  console.log('-- 3. Voronoi 图 --')
  {
    const r = await geo({ op: 'voronoi', points: [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]] })
    assert('四角单元无界、只有中心单元有界', r.ok === true && val(r, 'finiteCount') === 1 && val(r, 'unboundedCount') === 4, String(val(r, 'finiteCount')) + '/' + String(val(r, 'unboundedCount')))
    assert('中心单元面积 1/2（菱形）', near(val(r, 'finiteArea'), 0.5, 1e-9), String(val(r, 'finiteArea')))
    assert('凸包面积 1 作为参照一并返回', near(val(r, 'hullArea'), 1, 1e-12), String(val(r, 'hullArea')))
  }

  console.log('-- 4. 多边形求交 --')
  {
    const r = await geo({ op: 'intersect', polygonA: [[0, 0], [2, 0], [2, 2], [0, 2]], polygonB: [[1, 1], [3, 1], [3, 3], [1, 3]] })
    assert('两个 2x2 正方形错一格，交集面积 1', r.ok === true && near(val(r, 'area'), 1, 1e-9), String(val(r, 'area')))
    assert('交集是 4 个顶点的正方形', Array.isArray(val(r, 'vertices')) && val(r, 'vertices').length === 4, String(val(r, 'vertices') ? val(r, 'vertices').length : 'null'))
    const far = await geo({ op: 'intersect', polygonA: [[0, 0], [1, 0], [1, 1], [0, 1]], polygonB: [[5, 5], [6, 5], [6, 6], [5, 6]] })
    assert('不相交的两个多边形面积为 0', far.ok === true && near(val(far, 'area'), 0, 1e-12), String(val(far, 'area')))
  }

  console.log('-- 5. 点定位 --')
  {
    const r = await geo({ op: 'locate', polygonSet: [[[0, 0], [1, 0], [1, 1], [0, 1]], [[2, 2], [3, 2], [3, 3], [2, 3]]], queryPoint: [0.5, 0.5] })
    assert('(0.5,0.5) 落在第一个多边形内', r.ok === true && val(r, 'inside') === true, String(val(r, 'inside')))
    assert('命中编号 [0]', Array.isArray(val(r, 'indices')) && val(r, 'indices').length === 1 && val(r, 'indices')[0] === 0, String(val(r, 'indices')))
    const out = await geo({ op: 'locate', polygonSet: [[[0, 0], [1, 0], [1, 1], [0, 1]]], queryPoint: [9, 9] })
    assert('(9,9) 不在任何多边形内', out.ok === true && val(out, 'inside') === false, String(val(out, 'inside')))
    const edge = await geo({ op: 'locate', polygonSet: [[[0, 0], [1, 0], [1, 1], [0, 1]]], queryPoint: [1, 0.5] })
    assert('边界点算在内', edge.ok === true && val(edge, 'inside') === true, String(val(edge, 'inside')))
  }

  console.log('-- 6. 线段求交 --')
  {
    const r = await geo({ op: 'segments', segmentA: [[0, 0], [2, 2]], segmentB: [[0, 2], [2, 0]] })
    assert('对角线交于 (1,1)', r.ok === true && val(r, 'intersect') === true && Array.isArray(val(r, 'point')) && near(val(r, 'point')[0], 1, 1e-12) && near(val(r, 'point')[1], 1, 1e-12), String(val(r, 'point')))
    assert('交点参数各 1/2', Array.isArray(val(r, 'parameters')) && near(val(r, 'parameters')[0], 0.5, 1e-12), String(val(r, 'parameters')))
    const p = await geo({ op: 'segments', segmentA: [[0, 0], [2, 0]], segmentB: [[0, 1], [2, 1]] })
    assert('平行线段不报相交', p.ok === true && p.value.parallel === true && p.value.intersect === false, String(p.value && p.value.parallel))
  }

  console.log('-- 7. 未知 op 不再静默 --')
  {
    const bad = await geo({ op: 'zzz', points: [[0, 0], [1, 0], [0, 1]] })
    assert('geometry 未知 op 报错（不是静默回退 hull）', bad.ok === false && errType(bad) === 'unknown_subcommand', errType(bad))
    const badK = await kr({ op: 'zzz', samplePoints: [[0, 0, 1], [1, 0, 2], [0, 1, 3]] })
    assert('kriging 未知 op 报错（不是静默回退 predict）', badK.ok === false && errType(badK) === 'unknown_subcommand', errType(badK))
  }

  console.log('-- 8. 经验变异函数 --')
  {
    const r = await kr({ op: 'variogram', samplePoints: [[0, 0, 1], [1, 0, 2], [0, 1, 3]], binCount: 4 })
    assert('变异函数分 2 个非空滞后箱', r.ok === true && Array.isArray(val(r, 'lags')) && val(r, 'lags').length === 2, String(val(r, 'lags')))
    assert('h=1 箱 γ 均值 1.25（两对 0.5 与 2）', near(val(r, 'gammas')[0], 1.25, 1e-12), String(val(r, 'gammas')))
    assert('h=√2 箱 γ=0.5（一对）', near(val(r, 'gammas')[1], 0.5, 1e-12), String(val(r, 'gammas')))
    assert('箱内对数 [2,1]', Array.isArray(val(r, 'counts')) && val(r, 'counts')[0] === 2 && val(r, 'counts')[1] === 1, String(val(r, 'counts')))
    assert('箱数不足 3 时明确说未拟合（不编参数）', r.value && typeof r.value.fitted === 'object' && Object.keys(r.value.fitted).length === 0, String(JSON.stringify(r.value && r.value.fitted)))
  }

  console.log('-- 9. 泛克里金 --')
  {
    const r = await kr({ op: 'universal', samplePoints: [[0, 0, 0], [1, 0, 1], [0, 1, 2], [1, 1, 3]], queryPoint: [0.5, 0.5] })
    assert('平面 z=x+2y 上预测 1.5', r.ok === true && near(val(r, 'numeric'), 1.5, 1e-9), String(val(r, 'numeric')))
    assert('趋势项声明为 1+x+y、对偶乘子三项', val(r, 'trendTerm') === '1 + x + y' && Array.isArray(val(r, 'trendMultipliers')) && val(r, 'trendMultipliers').length === 3, String(val(r, 'trendTerm')) + ' / ' + String(val(r, 'trendMultipliers')))
    assert('返回方差且非负', typeof val(r, 'variance') === 'number' && val(r, 'variance') >= 0, String(val(r, 'variance')))
  }

  console.log('-- 10. Moran 空间自相关 --')
  {
    const r = await kr({ op: 'moran', samplePoints: [[0, 0, 1], [1, 0, 2], [2, 0, 3]] })
    assert('共线三点反距离权重 I = -0.3', r.ok === true && near(val(r, 'numeric'), -0.3, 1e-12), String(val(r, 'numeric')))
    assert('期望 E[I] = -1/(n-1) = -0.5', near(val(r, 'expected'), -0.5, 1e-12), String(val(r, 'expected')))
    assert('z 与 p 一并给出', typeof val(r, 'z') === 'number' && typeof val(r, 'pValue') === 'number', String(val(r, 'z')) + '/' + String(val(r, 'pValue')))
    const flat = await kr({ op: 'moran', samplePoints: [[0, 0, 5], [1, 0, 5], [2, 0, 5]] })
    assert('样本值全同则明确报错（不返回 I=0 冒充）', flat.ok === false, errType(flat))
  }

  console.log('-- 11. 协方差模型 --')
  {
    const r = await kr({ op: 'covariance', model: 'spherical', sill: 2, range: 1, nugget: 0, lags: [0, 0.5, 1] })
    assert('球状模型 γ = [0,1.375,2]', r.ok === true && JSON.stringify(val(r, 'gammas')) === JSON.stringify([0, 1.375, 2]), String(val(r, 'gammas')))
    assert('协方差 C = [2,0.625,0]', JSON.stringify(val(r, 'covariances')) === JSON.stringify([2, 0.625, 0]), String(val(r, 'covariances')))
    const dflt = await kr({ op: 'covariance', model: 'spherical', sill: 2, range: 1, nugget: 0.5 })
    assert('缺省滞后取 [0, range/2, range]', JSON.stringify(val(dflt, 'lags')) === JSON.stringify([0, 0.5, 1]), String(val(dflt, 'lags')))
  }

  console.log('-- 12. 原有克里金预测回归 --')
  {
    const r = await kr({ op: 'predict', samplePoints: [[0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]], queryPoint: [0.5, 0.5] })
    assert('四点全为 1 时预测 1', r.ok === true && near(val(r, 'numeric'), 1, 1e-6), String(val(r, 'numeric')))
    const plain = await kr({ samplePoints: [[0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]], queryPoint: [0.5, 0.5] })
    assert('不传 op 仍按 predict 走（向后兼容）', plain.ok === true && near(val(plain, 'numeric'), 1, 1e-6), String(val(plain, 'numeric')))
  }
} catch (err) {
  fails.push('异常：' + (err && err.message ? err.message : String(err)))
  console.log('  FAIL 异常：' + (err && err.stack ? err.stack : String(err)))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)