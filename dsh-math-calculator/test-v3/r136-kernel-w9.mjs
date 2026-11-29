/** 内核 W9：最优化与最优控制（optimize 七个 op + optimal_control 新能力）。
 *
 * 覆盖 56 领域 #40（最优化）与 #38（变分法/最优控制）的关键项。
 * 锚点全部可独立手算或对抗验证：
 * - local：(x-1)^2+(y-2)^2 的极小点在 (1,2)；
 * - integer：max 3x+2y s.t. x+y<=4, x+3y<=6, 0<=x,y<=10 的整数最优是 (4,0) 得 12（(3,1) 只有 11）；
 * - global：Rastrigin 在 [-5,5]^2 的全局最小 0；
 * - pareto：x^2+y^2 与 (x-1)^2+(y-1)^2 在单位方上的前沿互不支配；
 * - scheduling：[3,2,5,4] 单机 SPT 平均完成时间 7.5、交期 [6,4,10,8] 的 EDD 总延迟 5；
 * - duality：min 2x+3y s.t. x+y>=4 的原问题与对偶都是 8，影子价格 -2；
 * - csp：x,y,z 两两不等且取自 1..3 只有 6 个解（== / != 若被当成 Python 结构比较会全放行）；
 * - convex：x^2+2y^2 的 Hessian 特征值 2 与 4；
 * - 变分：L = yp^2 - y^2 的 E-L 方程 y'' + y = 0，通解 C1*sin(x)+C2*cos(x)；
 * - HJB 一维 LQ（a=0,b=1,q=r=1,rho=0）的 Riccati 正根 P=1、u*=-x；
 * - MDP 折扣 0.9、每步奖 1 的自循环值 = 10；
 * - MPC（A=B=Q=R=1、3 步、x0=1）首步控制 -0.6153846（= -1.6/2.6，有限时域 Riccati）。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w9-'))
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
const opt = (args) => run({ operation: 'kernel', capability: 'optimize', ...args })
const oc = (args) => run({ operation: 'kernel', capability: 'optimal_control', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const flat = (a) => (Array.isArray(a) ? a.map((v) => (Array.isArray(v) ? v.join(',') : String(v))).join('|') : String(a))

try {
  console.log('-- 1. optimize local（默认，非线性有界）--')
  {
    const r = await opt({ expr: '(x-1)**2 + (y-2)**2', vars: ['x', 'y'], initial: [0, 0] })
    assert('local 成功', r.ok === true, errType(r))
    assert('local 极小点 x=1', near(val(r, 'solution')?.[0], 1, 1e-6), flat(val(r, 'solution')))
    assert('local 极小点 y=2', near(val(r, 'solution')?.[1], 2, 1e-6), flat(val(r, 'solution')))
  }

  console.log('-- 2. optimize integer（MILP）--')
  {
    const r = await opt({ op: 'integer', cost: [3, 2], maximize: true, ineqMatrix: [[1, 1], [1, 3]], ineqVector: [4, 6], bounds: [[0, 10], [0, 10]] })
    assert('integer 成功', r.ok === true, errType(r))
    assert('整数解为 (4,0)', flat(val(r, 'solution')) === '4|0', flat(val(r, 'solution')))
    assert('整数最优值 12', near(val(r, 'numeric'), 12, 1e-9), String(val(r, 'numeric')))
  }

  console.log('-- 3. optimize global（差分进化）--')
  {
    const r = await opt({ op: 'global', expr: '20 + x**2 + y**2 - 10*cos(2*pi*x) - 10*cos(2*pi*y)', vars: ['x', 'y'], bounds: [[-5, 5], [-5, 5]], seed: 7 })
    assert('global 成功', r.ok === true, errType(r))
    assert('Rastrigin 全局最小 0', near(val(r, 'numeric'), 0, 1e-4), String(val(r, 'numeric')))
    assert('区间在 [-5,5] 内', (val(r, 'solution') ?? []).every((v) => v >= -5.001 && v <= 5.001), flat(val(r, 'solution')))
  }

  console.log('-- 4. optimize pareto（多目标前沿）--')
  {
    const r = await opt({ op: 'pareto', objectives: ['x**2 + y**2', '(x-1)**2 + (y-1)**2'], vars: ['x', 'y'], bounds: [[0, 1], [0, 1]], paretoSamples: 21 })
    assert('pareto 成功', r.ok === true, errType(r))
    assert('前沿互不支配', val(r, 'mutuallyNonDominated') === true, String(val(r, 'mutuallyNonDominated')))
    const frontier = val(r, 'frontier')
    assert('前沿点数 > 1', Array.isArray(frontier) && frontier.length > 1, String(frontier ? frontier.length : frontier))
    assert('前沿点含目标向量', Array.isArray(frontier) && Array.isArray(frontier[0]?.objectives) && frontier[0].objectives.length === 2, JSON.stringify(frontier && frontier[0]))
  }

  console.log('-- 5. optimize scheduling（单机 SPT/EDD）--')
  {
    const r1 = await opt({ op: 'scheduling', jobDurations: [3, 2, 5, 4], machines: 1 })
    assert('SPT 成功', r1.ok === true, errType(r1))
    assert('SPT 平均完成时间 7.5', near(val(r1, 'meanCompletion'), 7.5, 1e-9), String(val(r1, 'meanCompletion')))
    assert('makespan = 总工时 14', near(val(r1, 'makespan'), 14, 1e-9), String(val(r1, 'makespan')))
    const r2 = await opt({ op: 'scheduling', jobDurations: [3, 2, 5, 4], machines: 1, dueDates: [6, 4, 10, 8] })
    assert('EDD 总延迟 5', near(val(r2, 'edd')?.totalTardiness, 5, 1e-9), JSON.stringify(val(r2, 'edd')))
    const r3 = await opt({ op: 'scheduling', jobDurations: [3, 2, 5, 4], machines: 3 })
    assert('机台数 3 被拒绝', errType(r3) === 'missing_params' || errType(r3) === 'invalid_argument', errType(r3))
  }

  console.log('-- 6. optimize duality（LP 影子价格）--')
  {
    const r = await opt({ op: 'duality', cost: [2, 3], ineqMatrix: [[-1, -1]], ineqVector: [-4], bounds: [[0, null], [0, null]] })
    assert('duality 成功', r.ok === true, errType(r))
    assert('原问题最优 8', near(val(r, 'numeric'), 8, 1e-6), String(val(r, 'numeric')))
    assert('对偶目标 8', near(val(r, 'dualObjective'), 8, 1e-6), String(val(r, 'dualObjective')))
    assert('对偶间隙 0', near(val(r, 'dualityGap'), 0, 1e-6), String(val(r, 'dualityGap')))
    assert('影子价格 -2', near(val(r, 'shadowPrices')?.[0], -2, 1e-6), flat(val(r, 'shadowPrices')))
  }

  console.log('-- 7. optimize csp（有限域回溯）--')
  {
    const r = await opt({ op: 'csp', domains: { x: [1, 2, 3], y: [1, 2, 3], z: [1, 2, 3] }, cspConstraints: ['x != y', 'y != z', 'x != z'], limit: 20 })
    assert('csp 成功', r.ok === true, errType(r))
    const sols = val(r, 'solutions')
    assert('两两不等只有 6 个解', Array.isArray(sols) && sols.length === 6, String(sols ? sols.length : sols))
    const allDistinct = Array.isArray(sols) && sols.every((s) => new Set(Object.values(s)).size === 3)
    assert('每个解三值互异', allDistinct, JSON.stringify(sols && sols[0]))
    const r2 = await opt({ op: 'csp', domains: { a: [0, 1, 2, 3], b: [0, 1, 2, 3] }, cspConstraints: ['a + b == 3', 'a <= b'], limit: 10 })
    const sols2 = val(r2, 'solutions')
    assert('等式+不等式约束给 2 个解', Array.isArray(sols2) && sols2.length === 2, String(sols2 ? sols2.length : sols2))
  }

  console.log('-- 8. optimize convex（凸性判定）--')
  {
    const r = await opt({ op: 'convex', expr: 'x**2 + 2*y**2', vars: ['x', 'y'], bounds: [[-3, 3], [-3, 3]], seed: 5 })
    assert('convex 成功', r.ok === true, errType(r))
    assert('判为凸函数', val(r, 'isConvex') === true, String(val(r, 'isConvex')))
    const eig = (val(r, 'hessianEigenvalues') ?? []).map((v) => Math.round(v * 1e6) / 1e6).sort((a, b) => a - b)
    assert('Hessian 特征值 2 与 4', eig.length === 2 && near(eig[0], 2, 1e-6) && near(eig[1], 4, 1e-6), JSON.stringify(eig))
  }

  console.log('-- 9. optimize 未知 op 必须报错 --')
  {
    const r = await opt({ op: 'no_such_op', expr: 'x**2', vars: ['x'] })
    assert('未知 op 报 unknown_subcommand', errType(r) === 'unknown_subcommand', errType(r))
  }

  console.log('-- 10. optimal_control euler_lagrange --')
  {
    const r = await oc({ op: 'euler_lagrange', expr: 'yp**2 - y**2' })
    assert('E-L 成功', r.ok === true, errType(r))
    assert('E-L 方程含二阶导', String(val(r, 'equation') ?? '').includes('Derivative'), String(val(r, 'equation')))
    const sol = String(val(r, 'solution') ?? '')
    assert('通解含 sin(x)', sol.includes('sin(x)'), sol)
    assert('通解含 cos(x)', sol.includes('cos(x)'), sol)
  }

  console.log('-- 11. optimal_control hamilton --')
  {
    const r = await oc({ op: 'hamilton', expr: 'yp**2 - y**2' })
    assert('hamilton 成功', r.ok === true, errType(r))
    assert('动量 p = 2y-p', String(val(r, 'momentumExpr') ?? '').includes('2*'), String(val(r, 'momentumExpr')))
    assert('H(y,p) 用 p 表示且含 p**2/4', String(val(r, 'hamiltonianInMomentum') ?? '').includes('p**2/4'), String(val(r, 'hamiltonianInMomentum')))
  }

  console.log('-- 12. optimal_control hjb --')
  {
    const r = await oc({ op: 'hjb', stateGain: 0, inputGain: 1, q: 1, r: 1, rho: 0 })
    assert('hjb 成功', r.ok === true, errType(r))
    assert('Riccati 正根 P=1', near(val(r, 'riccatiP'), 1, 1e-9), String(val(r, 'riccatiP')))
    assert('最优增益 1（u*=-x）', near(val(r, 'optimalGain'), 1, 1e-9), String(val(r, 'optimalGain')))
    assert('HJB 残差 0', near(val(r, 'hjbResidual'), 0, 1e-9), String(val(r, 'hjbResidual')))
  }

  console.log('-- 13. optimal_control dynamic_programming --')
  {
    const r = await oc({ op: 'dynamic_programming', transitions: [[[0.9, 0.1], [0.2, 0.8]], [[0.1, 0.9], [0.8, 0.2]]], rewards: [[1, 0], [0, 1]], discount: 0.9 })
    assert('dp 成功', r.ok === true, errType(r))
    const values = val(r, 'values') ?? []
    assert('两状态值都是 10', values.length === 2 && near(values[0], 10, 1e-6) && near(values[1], 10, 1e-6), flat(values))
    assert('策略给出每状态动作', Array.isArray(val(r, 'policy')) && val(r, 'policy').length === 2, flat(val(r, 'policy')))
  }

  console.log('-- 14. optimal_control mpc --')
  {
    const r = await oc({ op: 'mpc', a: [[1]], b: [[1]], qMatrix: [[1]], rMatrix: [[1]], horizon: 3, initial: [1] })
    assert('mpc 成功', r.ok === true, errType(r))
    const controls = val(r, 'controls') ?? []
    assert('首步控制 -0.6153846', near(controls[0]?.[0], -0.6153846153846154, 1e-9), flat(controls))
    const traj = val(r, 'trajectory') ?? []
    assert('末端状态 0.0769231', near(traj[traj.length - 1]?.[0], 0.0769230769230769, 1e-9), flat(traj))
    assert('未触发截断', val(r, 'clipped') === false, String(val(r, 'clipped')))
    const r2 = await oc({ op: 'mpc', a: [[1]], b: [[1]], qMatrix: [[1]], rMatrix: [[1]], horizon: 3, initial: [1], uMax: 0.1 })
    assert('uMax 截断并标记 clipped', val(r2, 'clipped') === true, String(val(r2, 'clipped')))
    assert('截断时给出提示', typeof r2.notice === 'string' && r2.notice.includes('uMax'), String(r2.notice))
  }

  console.log('-- 15. optimal_control pontryagin --')
  {
    const r = await oc({ op: 'pontryagin', expr: 'yp**2 - y**2', momentum: 'p' })
    assert('pontryagin 成功', r.ok === true, errType(r))
    assert('协态方程 p-dot = -2y', String(val(r, 'costateEquation') ?? '').includes('-2*y'), String(val(r, 'costateEquation')))
  }

  console.log('-- 16. optimal_control 未知 op 必须报错 --')
  {
    const r = await oc({ op: 'no_such_op' })
    assert('未知 op 报 unknown_subcommand', errType(r) === 'unknown_subcommand', errType(r))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length > 0) { for (const f of fails) console.log('  FAILED: ' + f); process.exitCode = 1 }
  process.exit(process.exitCode ?? 0)
}
