/** 内核 W11：排队论（新能力 queue）、卡尔曼扩 op、MCMC 扩 op、系统辨识扩 op。
 *
 * 覆盖 56 领域 #25（排队论 7 项）、#50（状态空间 4 项）、#51（MCMC 5 项）、#53（系统辨识 3 项）。
 * 锚点全部可独立核对：
 * - M/M/1 λ=2 μ=4：ρ=0.5、L=1、Lq=0.5、W=0.5、Wq=0.25、P0=0.5，π₃=(1−ρ)ρ³=0.0625；
 * - M/M/c λ=4 μ=3 c=2：P0=0.2（用 a=λ/μ 求和，不是 cρ）、Lq=1.06667；
 * - M/G/1 在 Cs=1 时退化为 M/M/1；
 * - Jackson 网络：解 (I−Pᵀ)λ=γ 得 λ=[2,1]，总 L=1+1/3；
 * - 生灭过程 π 归一且均值 0.733333；Little 定律 L=λW；非抢占优先级 Wq 逐类递增；
 * - EKF 与 UKF 在**线性**系统上必须逐位一致（UT 与线性 KF 等价，这是最强锚点）；
 * - RTS 平滑末状态等于滤波末状态（平滑只改过去）；
 * - Gibbs / HMC / 重要性采样 / R-hat 的统计量有解析真值或结构约束；
 * - ARMAX 用正弦输入才能辨识 b（恒定输入下 u 与常数共线）；N4SID 应精确恢复极点 0.8/0.5。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w11-'))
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
const q = (args) => run({ operation: 'kernel', capability: 'queue', ...args })
const kf = (args) => run({ operation: 'kernel', capability: 'kalman', ...args })
const mc = (args) => run({ operation: 'kernel', capability: 'mcmc', ...args })
const sy = (args) => run({ operation: 'kernel', capability: 'sysid', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const isNum = (a) => typeof a === 'number' && Number.isFinite(a)

// ── 排队论 ────────────────────────────────────────────────
const mm1 = await q({ op: 'mm1', arrivalRate: 2, serviceRate: 4, stateLevel: 3 })
assert('M/M/1 ρ=λ/μ=0.5', near(val(mm1, 'rho'), 0.5, 1e-12))
assert('M/M/1 平均队长 L=ρ/(1−ρ)=1', near(val(mm1, 'length'), 1, 1e-12))
assert('M/M/1 平均等待队长 Lq=ρ²/(1−ρ)=0.5', near(val(mm1, 'queueLength'), 0.5, 1e-12))
assert('M/M/1 平均逗留 W=1/(μ−λ)=0.5', near(val(mm1, 'wait'), 0.5, 1e-12))
assert('M/M/1 平均等待 Wq=0.25', near(val(mm1, 'queueWait'), 0.25, 1e-12))
assert('M/M/1 空闲概率 P0=1−ρ=0.5', near(val(mm1, 'idleProbability'), 0.5, 1e-12))
assert('M/M/1 π₃=(1−ρ)ρ³=0.0625', near((val(mm1, 'stateProbability') || {})['3'], 0.0625, 1e-12))

const mmc = await q({ op: 'mmc', arrivalRate: 4, serviceRate: 3, servers: 2 })
assert('M/M/c P0 用 a=λ/μ 求和得 0.2', near(val(mmc, 'idleProbability'), 0.2, 1e-9), String(val(mmc, 'idleProbability')))
assert('M/M/c Lq=1.06667', near(val(mmc, 'queueLength'), 1.0666666666666667, 1e-9))
assert('M/M/c L=2.4', near(val(mmc, 'length'), 2.4, 1e-9))

const mg1 = await q({ op: 'mg1', arrivalRate: 2, serviceRate: 4, serviceCv: 1 })
assert('M/G/1 在 Cs=1 时退化为 M/M/1（Wq=0.25）', near(val(mg1, 'queueWait'), 0.25, 1e-12))

const net = await q({ op: 'network', arrivalRates: [1, 0], serviceRates: [4, 4], routingMatrix: [[0.5, 0.5], [0, 0]] })
assert('Jackson 网络总吞吐=外部到达合计 1', near(val(net, 'throughput'), 1, 1e-12))
assert('Jackson 网络总 L=1+1/3', near(val(net, 'length'), 4 / 3, 1e-12))
assert('Jackson 网络节点 2 内部到达 λ₂=1，L₂=1/3', near((val(net, 'nodeLengths') || [])[1], 1 / 3, 1e-12))

const bd = await q({ op: 'birth_death', birthRates: [1, 1, 1], deathRates: [2, 2, 2] })
assert('生灭过程有 4 个状态', (val(bd, 'stationary') || []).length === 4)
assert('生灭过程稳态归一', near(val(bd, 'normalization'), 1, 1e-12))
assert('生灭过程均值 π₀·0+…=0.733333', near(val(bd, 'mean'), 0.7333333333333334, 1e-9))

const little = await q({ op: 'little', arrivalRate: 2, queueLength: 1 })
assert('Little 定律 L=λW → W=0.5', near(val(little, 'wait'), 0.5, 1e-12))
assert('Little 定律标注解出的是 responseTime', val(little, 'solved') === 'responseTime')

const prio = await q({ op: 'priority', priorityRates: [1, 1], priorityServices: [4, 4] })
assert('优先级队列总利用率 0.5', near(val(prio, 'totalUtilization'), 0.5, 1e-12))
assert('优先级第 1 类 Wq=0.08333', near(((val(prio, 'classes') || [])[0] || {}).queueWait, 1 / 12, 1e-12))
assert('优先级第 2 类 Wq 更大（0.33333）', near(((val(prio, 'classes') || [])[1] || {}).queueWait, 1 / 3, 1e-12))

assert('queue 缺 arrivalRate 必须报 missing_params', errType(await q({ op: 'mm1', serviceRate: 4 })) === 'missing_params')
assert('queue 未知 op 必须报 unknown_subcommand', errType(await q({ op: 'nope', arrivalRate: 2, serviceRate: 4 })) === 'unknown_subcommand')

// ── 卡尔曼扩 ──────────────────────────────────────────────
const kfArgs = { observations: [9, 8.1, 7.29, 6.561], transitionExpr: '0.9*x', q: 0.001, r: 0.01, p0: 0.1 }
const ekf = await kf({ op: 'ekf', ...kfArgs })
assert('EKF 终态 6.3642029371372235', near(val(ekf, 'numeric'), 6.3642029371372235, 1e-9), String(val(ekf, 'numeric')))
assert('EKF 每个观测一个估计', (val(ekf, 'estimates') || []).length === 4)
assert('EKF 协方差单调收缩', near((val(ekf, 'covariances') || [])[3], 0.0026322071180234848, 1e-12))
const ukf = await kf({ op: 'ukf', ...kfArgs })
assert('UKF 与 EKF 在线性系统上终态一致（容差 1e-9）', Math.abs(val(ukf, 'numeric') - val(ekf, 'numeric')) < 1e-9, String(val(ukf, 'numeric')))
assert('UKF σ 点个数=2n+1=3', val(ukf, 'sigmaPoints') === 3)
assert('UKF 末协方差与 EKF 一致（容差 1e-9）', Math.abs((val(ukf, 'covariances') || [])[3] - (val(ekf, 'covariances') || [])[3]) < 1e-9)

const rts = await kf({ op: 'rts', observations: [1, 2, 3], q: 0.01, r: 1, p0: 1 })
assert('RTS 平滑首状态 1.49017', near((val(rts, 'smoothed') || [])[0], 1.490172050389687, 1e-9))
assert('RTS 滤波首状态 0.50249', near((val(rts, 'filtered') || [])[0], 0.5024875621890548, 1e-9))
assert('RTS 平滑末状态等于滤波末状态（平滑不改现在）', Math.abs((val(rts, 'smoothed') || [])[2] - (val(rts, 'filtered') || [])[2]) < 1e-15)

const pf = await kf({ op: 'particle', observations: [0.1, 0.2, 0.3], transitionExpr: 'x', observationExpr: 'x', particles: 500, seed: 1, q: 0.01, r: 0.1 })
assert('粒子滤波终态 0.18966', near(val(pf, 'numeric'), 0.18966128580666664, 1e-9), String(val(pf, 'numeric')))
assert('粒子滤波末有效粒子数>0', ((val(pf, 'effectiveSampleSize') || [])[2] || 0) > 0)
assert('粒子滤波 resampled 是布尔值', typeof val(pf, 'resampled') === 'boolean')
const pfBad = await kf({ op: 'particle', observations: [9, 8.1, 7.29, 6.561], transitionExpr: 'x', observationExpr: 'x', particles: 800, seed: 1, q: 0.0001, r: 0.01 })
assert('粒子严重退化时必须给 notice（不静默给假精度）', typeof pfBad.notice === 'string' && pfBad.notice.length > 0, String(pfBad.notice))
assert('kalman 未知 op 必须报 unknown_subcommand', errType(await kf({ op: 'nope', ...kfArgs })) === 'unknown_subcommand')

// ── MCMC 扩 ──────────────────────────────────────────────
const gibbs = await mc({ op: 'gibbs', conditionals: ['-((x - 0.5*y)**2)/(2*0.75)', '-((y - 0.5*x)**2)/(2*0.75)'], startPoint: [0, 0], steps: 1500, burn: 300, seed: 3 })
assert('Gibbs 变量名 x,y', (val(gibbs, 'variables') || []).join(',') === 'x,y')
assert('Gibbs 保留样本数=steps-burn=1200', val(gibbs, 'samples') === 1200)
assert('Gibbs 边际均值接近 0（|·|<0.15）', (val(gibbs, 'means') || []).every((m) => Math.abs(m) < 0.15), String(val(gibbs, 'means')))
assert('Gibbs 边际标准差接近 1（0.8..1.3）', (val(gibbs, 'sd') || []).every((s) => s > 0.8 && s < 1.3), String(val(gibbs, 'sd')))

const hmc = await mc({ op: 'hmc', logpdf: '-(x**2)/2', x0: 0.5, steps: 2000, burn: 500, step_size: 0.1, leapfrog: 10, seed: 4 })
assert('HMC 后验标准差 0.9915（标准正态真值 1）', near(val(hmc, 'sd'), 0.9915255604335123, 1e-9), String(val(hmc, 'sd')))
assert('HMC 接受率 1（小步长下应全接受）', near(val(hmc, 'acceptanceRate'), 1, 1e-12))
assert('HMC 自动求梯度为 -x', val(hmc, 'gradient') === '-x', String(val(hmc, 'gradient')))

const imp = await mc({ op: 'importance', logpdf: '-(x**2)/2', proposalMean: 0, proposalSd: 1.5, samples: 5000, seed: 5 })
assert('重要性采样 ESS 比例 0.8285', near(val(imp, 'essRatio'), 0.8285249915161361, 1e-9), String(val(imp, 'essRatio')))
assert('重要性采样加权标准差 1.0033（真值 1）', near(val(imp, 'sd'), 1.0033251685936995, 1e-6))

const rhat = await mc({ op: 'rhat', chains: [[1.0, 1.1, 0.9, 1.05, 1.2, 0.95, 1.0, 1.1], [1.2, 1.0, 1.1, 0.95, 1.05, 1.15, 0.9, 1.0], [0.9, 1.0, 1.05, 1.15, 1.0, 1.1, 0.95, 1.2]] })
assert('R-hat 收敛判定为真', val(rhat, 'converged') === true)
assert('R-hat 结论含「收敛」', typeof val(rhat, 'verdict') === 'string' && val(rhat, 'verdict').indexOf('收敛') >= 0, String(val(rhat, 'verdict')))
assert('R-hat 值 < 1.1', isNum(val(rhat, 'rhat')) && val(rhat, 'rhat') < 1.1)
assert('mcmc 未知 op 必须报 unknown_subcommand', errType(await mc({ op: 'nope', logpdf: '-(x**2)/2' })) === 'unknown_subcommand')

// ── 系统辨识扩 ────────────────────────────────────────────
const N = 200
const us = [], ys = []
let yv = 0
for (let t = 0; t < N; t += 1) {
  const u = Math.sin(0.3 * (t + 1))
  yv = 0.7 * yv + 0.5 * u
  us.push(u)
  ys.push(yv)
}
const armax = await sy({ op: 'armax', output: ys, input: us, na: 1, nc: 1 })
assert('ARMAX a≈0.7', near((val(armax, 'coefficients') || {}).a?.[0], 0.7, 1e-6), String(JSON.stringify(val(armax, 'coefficients'))))
assert('ARMAX b≈0.5（正弦输入可辨识）', near((val(armax, 'coefficients') || {}).b?.[0], 0.5, 1e-6))
assert('ARMAX R²=1', near(val(armax, 'r2'), 1, 1e-9))

const yss = [], us2 = []
let a1 = 0, a2 = 0
for (let t = 0; t < 400; t += 1) {
  const u = Math.sin(0.3 * (t + 1))
  a1 = 0.8 * a1 + 0.5 * u
  a2 = 0.5 * a2 + 0.5 * u
  us2.push(u)
  yss.push(a1 + a2)
}
const ss = await sy({ op: 'statespace', output: yss, input: us2, order: 2, blockRows: 4 })
const poles = val(ss, 'poles') || []
const pm = poles.map((p) => Math.hypot(p[0], p[1])).sort((x, y) => y - x)
assert('状态空间辨识恢复极点 0.8', near(pm[0], 0.8, 1e-6), String(pm))
assert('状态空间辨识恢复极点 0.5', near(pm[1], 0.5, 1e-6), String(pm))
assert('辨识出的系统稳定', val(ss, 'stable') === true)
assert('subspace 估计阶数=2', val(await sy({ op: 'subspace', output: yss, input: us2, order: 2, blockRows: 4 }), 'estimatedOrder') === 2)
assert('sysid 未知 op 必须报 unknown_subcommand', errType(await sy({ op: 'nope', output: ys, input: us })) === 'unknown_subcommand')

console.log('')
console.log('  通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) {
  console.log('  失败项：')
  for (const f of fails) console.log('   - ' + f)
}
process.exit(fails.length > 0 ? 1 : 0)