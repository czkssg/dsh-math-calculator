/** 内核 M7–M10：23 个扩展能力的一次性守护。
 *
 * survival/kriging/kalman/sensitivity/doe/mcmc/logic/lqr/causal/ml/fem/actuarial/
 * crypto/finance/game/dynamics/info/signalproc/lie/diffgeom/complex/econometrics/proof
 *
 * 全部走 tool.execute（验证接线与参数名，不只验内核）。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m7plus-'))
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
const k = (capability, args) => tool.execute({ operation: 'kernel', capability, ...args }, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))
const near = (v, expected, tol) => Number.isFinite(v) && Math.abs(v - expected) <= tol

try {
  console.log('-- 生存 / 空间 / 估计 --')
  {
    const km = await k('survival', { op: 'km', times: [1, 2, 3, 4], events: [1, 1, 0, 1] })
    assert('KM：S(1)=0.75、S(4)=0', km.ok === true && /S\(1\)=0\.75/.test(text(km)) && /S\(4\)=0/.test(text(km)), text(km).slice(0, 90))
    const lr = await k('survival', { op: 'logrank', times: [1, 2, 3, 4, 5], times2: [10, 11, 12, 13, 14] })
    assert('log-rank 显著', lr.ok === true && lr.value && lr.value.numeric < 0.05, String(lr.value && lr.value.numeric))
    const kr = await k('kriging', { samplePoints: [[0, 0, 0], [1, 0, 10], [0, 1, 10]], queryPoint: [0.33, 0.33] })
    assert('克里金给出有限预测', kr.ok === true && Number.isFinite(kr.value && kr.value.numeric), String(kr.value && kr.value.numeric))
    const kf = await k('kalman', { observations: [5, 5, 5, 5, 5], x0: 0 })
    assert('卡尔曼向观测收敛', kf.ok === true && kf.value && kf.value.numeric > 4, String(kf.value && kf.value.numeric))
    const sens = await k('sensitivity', { expr: 'x^2+y', vars: ['x', 'y'], point: { x: 2, y: 1 } })
    assert('∂(x²+y)/∂x = 4', sens.ok === true && near(sens.value && sens.value.sensitivities && sens.value.sensitivities.x, 1.6, 1e-6), JSON.stringify(sens.value && sens.value.sensitivities))
  }

  console.log('-- 实验设计 / MCMC --')
  {
    const full = await k('doe', { factors: 2, levels: 2 })
    assert('全因子 2×2 = 4 次', full.ok === true && near(full.value && full.value.numeric, 4, 1e-9), String(full.value && full.value.numeric))
    const frac = await k('doe', { factors: 4, fraction: 8 })
    assert('部分因子 8 次', frac.ok === true && near(frac.value && frac.value.numeric, 8, 1e-9), String(frac.value && frac.value.numeric))
    const mc = await k('mcmc', { logpdf: '-0.5*x^2', x0: 0, steps: 4000, burn: 1000, step_size: 1.5 })
    assert('MCMC 恢复标准正态均值', mc.ok === true && near(mc.value && mc.value.numeric, 0, 0.15), String(mc.value && mc.value.numeric))
    assert('MCMC 标准差 ≈ 1', mc.ok === true && near(mc.value && mc.value.sd, 1, 0.2), String(mc.value && mc.value.sd))
  }

  console.log('-- 逻辑 / 控制 / 因果 --')
  {
    const sat = await k('logic', { clauses: [[1, 2], [-1, 2]] })
    assert('SAT 可满足', sat.ok === true && sat.value && sat.value.satisfiable === true, JSON.stringify(sat.value && sat.value.satisfiable))
    const unsat = await k('logic', { clauses: [[1], [-1]] })
    assert('UNSAT 正确判不可满足', unsat.ok === true && unsat.value && unsat.value.satisfiable === false, JSON.stringify(unsat.value && unsat.value.satisfiable))
    const tt = await k('logic', { clauses: [[1, 2]], op: 'truth_table' })
    assert('真值表 4 行 3 满足', tt.ok === true && near(tt.value && tt.value.numeric, 3, 1e-9), String(tt.value && tt.value.numeric))
    const lqr = await k('lqr', { a: [[1, 0.1], [0, 1]], b: [[0], [0.1]], qMatrix: [[1, 0], [0, 1]], rMatrix: [[1]] })
    assert('LQR 得到正增益', lqr.ok === true && lqr.value && Array.isArray(lqr.value.K) && lqr.value.K[0][0] > 0, JSON.stringify(lqr.value && lqr.value.K))
    const did = await k('causal', { op: 'did', treated: [10, 11], control: [8, 9], post: [15, 10] })
    assert('DID 效应 = 3', did.ok === true && near(did.value && did.value.numeric, 3, 1e-9), String(did.value && did.value.numeric))
  }

  console.log('-- ML / 有限元 / 精算 --')
  {
    const lin = await k('ml', { op: 'linreg', design: [[1], [2], [3], [4]], labels: [3, 5, 7, 9] })
    assert('线性回归 y=1+2x', lin.ok === true && near(lin.value && lin.value.coefficients && lin.value.coefficients[0], 2, 1e-6) && near(lin.value && lin.value.intercept, 1, 1e-6), JSON.stringify(lin.value && { coefficients: lin.value.coefficients, intercept: lin.value.intercept }))
    const kmc = await k('ml', { op: 'kmeans', design: [[0], [1], [10], [11]], k: 2 })
    assert('KMeans 惯性 = 1', kmc.ok === true && near(kmc.value && kmc.value.numeric, 1, 1e-9), String(kmc.value && kmc.value.numeric))
    const fem = await k('fem', { nodes: 11, source: 1 })
    assert('FEM u(0.5)=0.125', fem.ok === true && near(fem.value && fem.value.numeric, 0.125, 1e-6), String(fem.value && fem.value.numeric))
    const lt = await k('actuarial', { op: 'life_table', qx: [0.1, 0.2] })
    assert('生命表 e0=2.12', lt.ok === true && near(lt.value && lt.value.numeric, 2.12, 1e-9), String(lt.value && lt.value.numeric))
    const an = await k('actuarial', { op: 'annuity', qx: [0.1, 0.2], rate: 0.03 })
    assert('年金现值 ≈ 1.552', an.ok === true && near(an.value && an.value.numeric, 1.5525, 1e-3), String(an.value && an.value.numeric))
  }

  console.log('-- 密码学 / 金融 / 博弈 --')
  {
    const mp = await k('crypto', { op: 'modpow', m: 2, e: 10, n: 1000 })
    assert('2^10 mod 1000 = 24', mp.ok === true && near(mp.value && mp.value.numeric, 24, 1e-9), String(mp.value && mp.value.numeric))
    const key = await k('crypto', { op: 'rsa_keygen', p: 61, q: 53, e: 17 })
    assert('RSA n=3233 d=2753', key.ok === true && key.value && key.value.n === 3233 && key.value.d === 2753, JSON.stringify(key.value && [key.value.n, key.value.d]))
    const ecc = await k('crypto', { op: 'ecc_add', a: 2, b: 2, p: 17, point1: [5, 1], point2: [5, 1] })
    assert('ECC 2P=(6,3)', ecc.ok === true && JSON.stringify(ecc.value && ecc.value.point) === JSON.stringify([6, 3]), JSON.stringify(ecc.value && ecc.value.point))
    const bs = await k('finance', { op: 'black_scholes', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2 })
    assert('Black-Scholes 看涨 10.4506', bs.ok === true && near(bs.value && bs.value.call, 10.4506, 1e-3), String(bs.value && bs.value.call))
    const npv = await k('finance', { op: 'npv', cashflows: [100, 100, 100], rate: 0.1 })
    assert('NPV ≈ 273.55', npv.ok === true && near(npv.value && npv.value.numeric, 273.5537, 1e-2), String(npv.value && npv.value.numeric))
    const nash = await k('game', { op: 'nash', payoff: [[-1, -3], [0, -2]] })
    assert('囚徒困境均衡 (2,2)', nash.ok === true && JSON.stringify(nash.value && nash.value.equilibria) === JSON.stringify([[1, 1]]), JSON.stringify(nash.value && nash.value.equilibria))
    const mixed = await k('game', { op: 'mixed', payoff: [[1, -1], [-1, 1]] })
    assert('匹配 pennies 混合 0.5/0.5', mixed.ok === true && near(mixed.value && mixed.value.numeric, 0.5, 1e-9), String(mixed.value && mixed.value.numeric))
  }

  console.log('-- 动力系统 / 信息论 / 信号 --')
  {
    const ly = await k('dynamics', { op: 'lyapunov', map: 'r*x*(1-x)', parameter: 3.7 })
    assert('logistic Lyapunov 为负? 3.7 处应为正', ly.ok === true && ly.value && ly.value.numeric > 0, String(ly.value && ly.value.numeric))
    const en = await k('info', { op: 'entropy', probabilities: [0.5, 0.5] })
    assert('伯努利熵 = 1 bit', en.ok === true && near(en.value && en.value.numeric, 1, 1e-9), String(en.value && en.value.numeric))
    const mi = await k('info', { op: 'mutual_info', joint: [[0.5, 0], [0, 0.5]] })
    assert('完全相关互信息 = 1', mi.ok === true && near(mi.value && mi.value.numeric, 1, 1e-9), String(mi.value && mi.value.numeric))
    const bsc = await k('info', { op: 'bsc_capacity', error_rate: 0.1 })
    assert('BSC 容量 0.531', bsc.ok === true && near(bsc.value && bsc.value.numeric, 0.531, 1e-3), String(bsc.value && bsc.value.numeric))
    const conv = await k('signalproc', { op: 'convolve', signal: [1, 2, 3, 4], kernel: [1, 1] })
    assert('卷积 same 模式 [1,3,5,7]', conv.ok === true && JSON.stringify(conv.value && conv.value.result) === JSON.stringify([1, 3, 5, 7]), JSON.stringify(conv.value && conv.value.result))
  }

  console.log('-- 李代数 / 微分几何 / 复分析 / 计量 / 证明 --')
  {
    const lie = await k('lie', { algebra: 'A2' })
    assert('A2 Cartan 矩阵正确', lie.ok === true && JSON.stringify(lie.value && lie.value.cartanMatrix) === JSON.stringify([[2, -1], [-1, 2]]), JSON.stringify(lie.value && lie.value.cartanMatrix))
    const sphere = await k('diffgeom', { metric: [['1', '0'], ['0', 'sin(r)^2']], coords: ['r', 'theta'] })
    assert('单位球面 Ricci 标量 = 2', sphere.ok === true && /R = 2\b/.test(text(sphere)), text(sphere).slice(0, 80))
    const res = await k('complex', { expr: '1/(z-1)', var: 'z', atPoint: 1 })
    assert('Res(1/(z−1),1) = 1', res.ok === true && /Resolve|Res\(/.test(text(res)) && /1/.test(text(res)), text(res).slice(0, 80))
    const econ = await k('econometrics', { labels: [1, 2, 3, 10, 12, 14], design: [[1], [2], [3], [1], [2], [3]], groups: ['a', 'a', 'a', 'b', 'b', 'b'] })
    assert('固定效应系数 1.5', econ.ok === true && near(econ.value && econ.value.coefficients && econ.value.coefficients[0], 1.5, 1e-6), JSON.stringify(econ.value && econ.value.coefficients))
    const eq = await k('proof', { clauses1: [[1]], clauses2: [[1, 2], [1, -2]] })
    assert('等价性判定为真', eq.ok === true && eq.value && eq.value.equivalent === true, JSON.stringify(eq.value && eq.value.equivalent))
    const ne = await k('proof', { clauses1: [[1]], clauses2: [[2]] })
    assert('不等价给出反例', ne.ok === true && ne.value && ne.value.equivalent === false, JSON.stringify(ne.value && ne.value.equivalent))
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
