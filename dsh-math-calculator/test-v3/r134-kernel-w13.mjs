/** 内核 W13：PDE 与积分方程数值（ode_num / fem / integral_eq 各加 op）。
 *
 * 覆盖 56 领域 #14（微分方程）刚性/事件/边值/Sturm-Liouville、#32（有限元）
 * 网格/变分形式/误差估计/自适应加密、#39（积分方程）Fredholm 第一类/Volterra/
 * Nystrom/退化核。
 *
 * 锚点全部可独立核算：
 * - y'=-5000y 是刚性方程，特征值 -5000；单状态判不出刚度比须明说「不适用」
 * - y'=-y, y(0)=1 的 y=0.5 时刻是 ln2 = 0.693147
 * - -u''=1, u(0)=u(1)=0 在 x=1/2 处 u=0.125；左 Neumann 时解析 u=(1-x^2)/2
 * - -u''=λu 的 λ1 -> π² = 9.8696
 * - 等比网格相邻单元比为 grading
 * - sin(πx) 的 FEM 误差 L2 收敛阶应为 2
 * - Volterra 核全 1、f=[1,2,3] 的解是 [1.5, 3.75, 7.125]
 * - 退化核 K=1*0.5 的 k=1 系统解为 [2,2,2]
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w13-'))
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
const ode = (args) => run({ operation: 'kernel', capability: 'ode_num', ...args })
const fem = (args) => run({ operation: 'kernel', capability: 'fem', ...args })
const ieq = (args) => run({ operation: 'kernel', capability: 'integral_eq', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const arr = (x) => (Array.isArray(x) ? x : [])
const has = (a, b) => typeof a === 'string' && a.includes(b)

try {
  console.log('-- 1. 刚性方程 --')
  {
    const r = await ode({ op: 'stiff', system: { y: '-5000*y' }, initial: { y: 1 }, t0: 0, t1: 0.01, samples: 11 })
    assert('Radau 求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const eigen = arr(val(r, 'eigenvalues'))
    assert('特征值约 -5000', eigen.length === 1 && near(Number(eigen[0]), -5000, 1), JSON.stringify(eigen))
    assert('单状态不硬判刚性（ratio/stiff 为 null）', val(r, 'stiff') === null && val(r, 'stiffnessRatio') === null,
      String(val(r, 'stiff')) + '/' + String(val(r, 'stiffnessRatio')))
    assert('文案说明不适用', has(String(val(r, 'value')), '不适用') || has(String(val(r, 'value')), '不足以'), String(val(r, 'value')))
  }

  console.log('-- 2. 事件检测 --')
  {
    const r = await ode({ op: 'events', system: { y: '-y' }, initial: { y: 1 }, event: 'y-0.5', t0: 0, t1: 2, samples: 41 })
    assert('事件求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('零点个数 1', val(r, 'eventCount') === 1, String(val(r, 'eventCount')))
    assert('零点 t = ln2 = 0.693147', near(val(r, 'numeric'), 0.693147, 1e-5), String(val(r, 'numeric')))
    const first = val(r, 'firstState') || {}
    assert('该时刻状态 y = 0.5', near(Number(first.y), 0.5, 1e-6), JSON.stringify(first))
  }

  console.log('-- 3. 边值问题 --')
  {
    const d = await ode({ op: 'bvp', bvp: { p: -1, q: 0, r: 0, f: 1, nodes: 101,
      left: { type: 'dirichlet', value: 0 }, right: { type: 'dirichlet', value: 0 } } })
    assert('Dirichlet 求解成功', d.ok === true, String(errType(d) || (d.error && d.error.message)))
    assert('中点 u = 1/8', near(val(d, 'numeric'), 0.125, 1e-6), String(val(d, 'numeric')))
    assert('残差近 0', near(val(d, 'residual'), 0, 1e-10), String(val(d, 'residual')))

    const n = await ode({ op: 'bvp', bvp: { p: -1, q: 0, r: 0, f: 1, nodes: 201,
      left: { type: 'neumann', value: 0 }, right: { type: 'dirichlet', value: 0 } } })
    assert('Neumann 左边界求解成功', n.ok === true, String(errType(n) || (n.error && n.error.message)))
    assert('u(0) = 1/2', near(Number(arr(val(n, 'solution'))[0]), 0.5, 1e-4), String(arr(val(n, 'solution'))[0]))
    assert('中点 u = 3/8（解析 (1-x^2)/2）', near(val(n, 'numeric'), 0.375, 1e-4), String(val(n, 'numeric')))
    const sol = arr(val(n, 'solution'))
    assert('右端点 = 0', near(Number(sol[sol.length - 1]), 0, 1e-12), String(sol[sol.length - 1]))
  }

  console.log('-- 4. Sturm-Liouville 特征值 --')
  {
    const r = await ode({ op: 'sl', sl: { nodes: 101, modes: 2 } })
    assert('特征值求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const ev = arr(val(r, 'eigenvalues'))
    assert('λ1 约 π² = 9.8696', ev.length === 2 && near(Number(ev[0]), 9.8696, 0.01), JSON.stringify(ev))
    assert('λ2 约 4π² = 39.478', ev.length === 2 && near(Number(ev[1]), 39.478, 0.1), JSON.stringify(ev))
    assert('返回 2 个模态向量', arr(val(r, 'eigenvectors')).length === 2, String(arr(val(r, 'eigenvectors')).length))
    assert('节点数 101', val(r, 'nodeCount') === 101, String(val(r, 'nodeCount')))
  }

  console.log('-- 5. FEM 网格生成 --')
  {
    const r = await fem({ op: 'mesh', mesh: { a: 0, b: 1, nodes: 6, grading: 1.2 } })
    assert('网格生成成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('6 节点 / 5 单元', arr(val(r, 'nodes')).length === 6 && val(r, 'elements') === 5,
      String(arr(val(r, 'nodes')).length) + '/' + String(val(r, 'elements')))
    const nodes = arr(val(r, 'nodes'))
    assert('覆盖 [0,1] 全长', near(Number(nodes[0]), 0, 1e-12) && near(Number(nodes[5]), 1, 1e-12),
      JSON.stringify([nodes[0], nodes[5]]))
    assert('等比网格 minH < maxH', Number(val(r, 'minH')) < Number(val(r, 'maxH')),
      String(val(r, 'minH')) + ' / ' + String(val(r, 'maxH')))
    assert('相邻单元比 ≈ 1.2', arr(val(r, 'ratios')).length === 4 && near(Number(arr(val(r, 'ratios'))[0]), 1.2, 1e-9),
      JSON.stringify(val(r, 'ratios')))
  }

  console.log('-- 6. FEM 变分形式 --')
  {
    const r = await fem({ op: 'variational', mesh: { nodes: 11 } })
    assert('装配成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('刚度矩阵 11x11', arr(val(r, 'stiffness')).length === 11 && arr(arr(val(r, 'stiffness'))[0]).length === 11,
      String(arr(val(r, 'stiffness')).length))
    assert('载荷向量长度 11', arr(val(r, 'load')).length === 11, String(arr(val(r, 'load')).length))
    assert('中点解 1/8', near(val(r, 'numeric'), 0.125, 1e-6), String(val(r, 'numeric')))
    assert('能量有限', typeof val(r, 'energy') === 'number' && Number.isFinite(val(r, 'energy')), String(val(r, 'energy')))
  }

  console.log('-- 7. FEM 误差估计与收敛阶 --')
  {
    const r = await fem({ op: 'error', source: 'sin(pi*x)', exact: 'sin(pi*x)/pi**2', levelCount: 4, baseNodes: 5 })
    assert('误差估计成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const levels = arr(val(r, 'levels'))
    assert('4 层网格逐层加密', levels.length === 4, String(levels.length))
    assert('L2 误差逐层下降', levels.length === 4 && Number(levels[3].l2) < Number(levels[0].l2),
      JSON.stringify(levels.map((x) => x.l2)))
    assert('L2 收敛阶 ≈ 2', near(val(r, 'l2Rate'), 2.0, 0.2), String(val(r, 'l2Rate')))
  }

  console.log('-- 8. FEM 自适应加密 --')
  {
    const r = await fem({ op: 'adaptive', mesh: { nodes: 11 }, rounds: 3 })
    assert('自适应成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('每轮只加密一个单元（11 -> 14）', val(r, 'nodeCount') === 14, String(val(r, 'nodeCount')))
    assert('历史记录 3 轮', arr(val(r, 'history')).length === 3, String(arr(val(r, 'history')).length))
  }

  console.log('-- 9. Fredholm 第一类（病态问题正则化） --')
  {
    const bad = [[1, 1, 1], [1, 1, 1], [1, 1, 1]]
    const r = await ieq({ op: 'fredholm_first', kernel: bad, rhs: [1, 1, 1], regLambda: 1e-9 })
    assert('Tikhonov 求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('正则化方法为 tikhonov', has(val(r, 'regularization'), 'tikhonov'), String(val(r, 'regularization')))
    assert('3 个奇异值', arr(val(r, 'singularValues')).length === 3, String(arr(val(r, 'singularValues')).length))
    assert('秩亏明说（条件数为 null）', val(r, 'conditionNumber') === null, String(val(r, 'conditionNumber')))
    assert('文案说明秩亏', has(String(val(r, 'value')), '秩亏'), String(val(r, 'value')))

    const t = await ieq({ op: 'fredholm_first', kernel: bad, rhs: [1, 1, 1], regTol: 1e-8 })
    assert('TSVD 分支可用', t.ok === true && has(val(t, 'regularization'), 'tsvd'),
      String(val(t, 'regularization') || errType(t)))
  }

  console.log('-- 10. Volterra 第二类 --')
  {
    const ones = [[1, 1, 1], [1, 1, 1], [1, 1, 1]]
    const r = await ieq({ op: 'volterra', kernel: ones, rhs: [1, 2, 3] })
    assert('Volterra 求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const sol = arr(val(r, 'solution')).map(Number)
    assert('解 = [1.5, 3.75, 7.125]', sol.length === 3 && near(sol[0], 1.5, 1e-12) && near(sol[1], 3.75, 1e-12) && near(sol[2], 7.125, 1e-12),
      JSON.stringify(sol))
    assert('残差近 0', near(val(r, 'residual'), 0, 1e-12), String(val(r, 'residual')))
  }

  console.log('-- 11. Nystrom 法（自定义求积） --')
  {
    const zero = [[0, 0], [0, 0]]
    const r = await ieq({ op: 'nystrom', kernel: zero, rhs: [2, 3], exact: [2, 3] })
    assert('Nystrom 求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const sol = arr(val(r, 'solution')).map(Number)
    assert('核为 0 时解等于 rhs', sol.length === 2 && near(sol[0], 2, 1e-12) && near(sol[1], 3, 1e-12), JSON.stringify(sol))
    assert('与精确解偏差 0', near(val(r, 'maxError'), 0, 1e-12), String(val(r, 'maxError')))

    const w = await ieq({ op: 'nystrom', kernel: zero, rhs: [2, 3], quadWeights: [0.5, 0.5] })
    assert('自定义权重可用', w.ok === true, String(errType(w) || (w.error && w.error.message)))

    const badW = await ieq({ op: 'nystrom', kernel: zero, rhs: [2, 3], quadWeights: [1] })
    assert('权重长度不符要报错', errType(badW) === 'missing_params' || errType(badW) === 'invalid_argument',
      String(errType(badW)))
  }

  console.log('-- 12. 退化核 --')
  {
    const r = await ieq({ op: 'degenerate', basisA: [[1], [1], [1]], basisB: [[0.5], [0.5], [0.5]], rhs: [1, 1, 1] })
    assert('退化核求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const coeff = arr(val(r, 'coefficients')).map(Number)
    assert('k = 1 系数为 1', coeff.length === 1 && near(coeff[0], 1, 1e-12), JSON.stringify(coeff))
    const sol = arr(val(r, 'solution')).map(Number)
    assert('解 = [2,2,2]（手算 x = f + Kx）', sol.length === 3 && sol.every((v) => near(v, 2, 1e-12)), JSON.stringify(sol))
    assert('秩 = 1', val(r, 'rank') === 1, String(val(r, 'rank')))
  }

  console.log('-- 13. 边界与回归 --')
  {
    const bad1 = await ode({ op: 'zzz' })
    assert('ode_num 未知 op 报 unknown_subcommand', errType(bad1) === 'unknown_subcommand', String(errType(bad1)))
    const bad2 = await fem({ op: 'zzz' })
    assert('fem 未知 op 报 unknown_subcommand', errType(bad2) === 'unknown_subcommand', String(errType(bad2)))
    const bad3 = await ieq({ op: 'zzz' })
    assert('integral_eq 未知 op 报 unknown_subcommand', errType(bad3) === 'unknown_subcommand', String(errType(bad3)))

    const plain = await ode({ system: { y: '-y' }, initial: { y: 1 }, t0: 0, t1: 1, samples: 11 })
    // 不带 op 的 RK45 用 solve_ivp 默认容差（rtol=1e-3），精度只到 1e-3 量级
    assert('不带 op 仍是 RK45 初值问题', plain.ok === true && near(val(plain, 'numeric'), Math.exp(-1), 1e-3),
      String(val(plain, 'numeric')))
  }
} finally {
  console.log('')
  if (fails.length === 0) {
    console.log('通过 ' + pass + '，失败 0')
  } else {
    console.log('通过 ' + pass + '，失败 ' + fails.length)
    for (const f of fails) console.log('  - ' + f)
  }
  process.exit(fails.length === 0 ? 0 : 1)
}
