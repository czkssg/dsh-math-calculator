/**
 * r144 —— W18：博弈、金融与密码（Shapley/Nim/演化博弈/劣势消去，二叉树/MC/VaR/Greeks/SDE/利率，ECC/ECDSA/DH/SHA-256）。
 *
 * 全部走 tool.execute 端到端。锚点取独立口径：SHA-256 的 NIST 标准向量、ECDSA 的手算验签式
 * s*k ≡ m + r*d (mod n)、DH 的模幂、BS 的 put-call 平价、CRR 二叉树随步数增大收敛到 BS 价、
 * 正态 95% 分位的 VaR、Shapley 的对称性与效率性、Nim 的异或判据、logistic 映射 r=4 的 ln2、
 * r=2.8 的 ln0.8。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const py = process.env['LOCALMATH_PYTHON'] ?? 'python'
const probe = spawnSync(py, ['--version'], { encoding: 'utf8' })
if (probe.error || probe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  process.exit(0)
}

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w18-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

const passes = []
const fails = []
const assert = (name, cond, detail) => {
  if (cond) passes.push(name)
  else fails.push(name + (detail === undefined ? '' : ' —— ' + String(detail)))
}
const run = (args) => tool.execute(args, {})
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, k) => (r && r.value ? r.value[k] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const arr = (x) => (Array.isArray(x) ? x : [])
const eqArr = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const kernel = (capability, extra) => Object.assign({ operation: 'kernel', capability }, extra)

try {
  // ── 密码学：椭圆曲线点运算 + ECDSA ──
  const g2 = await run(kernel('crypto', { op: 'ecc_mul', a: 2, b: 2, p: 17, point1: [5, 1], e: 2 }))
  assert('ecc_mul 2G 可算', g2.ok === true, JSON.stringify(g2.error))
  assert('y^2=x^3+2x+2 mod 17 上 2G=(6,3)', eqArr(val(g2, 'point'), [6, 3]), JSON.stringify(val(g2, 'point')))

  const g5 = await run(kernel('crypto', { op: 'ecc_mul', a: 2, b: 2, p: 17, point1: [5, 1], e: 5 }))
  assert('5G=(9,16)（手算：4G=(3,1) 再加 G）', eqArr(val(g5, 'point'), [9, 16]), JSON.stringify(val(g5, 'point')))
  assert('ecc_mul 回显标量', val(g5, 'factor') === 5, val(g5, 'factor'))

  const addReg = await run(kernel('crypto', { op: 'ecc_add', a: 2, b: 2, p: 17, point1: [5, 1], point2: [6, 3] }))
  assert('ecc_add 回归 (5,1)+(6,3)=(10,6)', eqArr(val(addReg, 'point'), [10, 6]), JSON.stringify(val(addReg, 'point')))

  const sig = await run(kernel('crypto', { op: 'ecdsa', a: 2, b: 2, p: 17, n: 19, point1: [5, 1], d: 5, e: 3, m: 8 }))
  assert('ecdsa 可签可验', sig.ok === true, JSON.stringify(sig.error))
  const sigR = arr(val(sig, 'signature'))
  assert('签名 (r,s)=(10,13)', eqArr(sigR, [10, 13]), JSON.stringify(sigR))
  assert('公钥 = dG = (9,16)', eqArr(val(sig, 'publicKey'), [9, 16]), JSON.stringify(val(sig, 'publicKey')))
  assert('原消息验签通过', val(sig, 'verified') === true, val(sig, 'verified'))
  assert('篡改消息后验签被拒', val(sig, 'tamperVerified') === false, val(sig, 'tamperVerified'))
  // 独立口径：s*k ≡ m + r*d (mod n)，即 13*3 = 39 ≡ 1，8+10*5 = 58 ≡ 1 (mod 19)
  assert('验签式 s*k ≡ m+r*d (mod 19) 两侧均为 1', (sigR[1] * 3) % 19 === 1 && (8 + sigR[0] * 5) % 19 === 1,
    'L=' + ((sigR[1] * 3) % 19) + ' R=' + ((8 + sigR[0] * 5) % 19))

  // ── 密码学：Diffie-Hellman 与 SHA-256 ──
  const dh = await run(kernel('crypto', { op: 'dh', p: 23, m: 5, privateA: 6, privateB: 15 }))
  assert('dh 可算', dh.ok === true, JSON.stringify(dh.error))
  assert('dh 公钥 A=8、B=19', val(dh, 'publicA') === 8 && val(dh, 'publicB') === 19,
    val(dh, 'publicA') + '/' + val(dh, 'publicB'))
  assert('dh 共享密钥 = 2', val(dh, 'shared') === 2, val(dh, 'shared'))
  assert('dh 双方一致', val(dh, 'agree') === true, val(dh, 'agree'))
  assert('dh 手算核对：5^6 mod 23 = 8 且 19^6 mod 23 = 2', Math.pow(5, 6) % 23 === 8 && Math.pow(19, 6) % 23 === 2, '')

  const shaAbc = await run(kernel('crypto', { op: 'sha256', text: 'abc' }))
  assert('sha256 标准向量 abc',
    val(shaAbc, 'digest') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    val(shaAbc, 'digest'))
  const shaEmpty = await run(kernel('crypto', { op: 'sha256', text: '' }))
  assert('sha256 空串标准向量',
    val(shaEmpty, 'digest') === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    val(shaEmpty, 'digest'))
  const cryptoBad = await run(kernel('crypto', { op: 'zzz' }))
  assert('crypto 未知 op 报 unknown_subcommand', errType(cryptoBad) === 'unknown_subcommand', errType(cryptoBad))

  // ── 金融：Black-Scholes 回归与二叉树收敛 ──
  const bs = await run(kernel('finance', { op: 'black_scholes', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2 }))
  assert('black_scholes 回归 call=10.4506', near(val(bs, 'call'), 10.450583, 1e-5), val(bs, 'call'))
  // 独立口径：put-call 平价 C - P = S - K e^{-rT} = 100 - 100*e^{-0.05} = 4.877058
  const parity = val(bs, 'call') - val(bs, 'put')
  assert('put-call 平价成立', near(parity, 100 - 100 * Math.exp(-0.05), 1e-9), parity)

  const b1 = await run(kernel('finance', { op: 'binomial', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, steps: 1 }))
  const b5 = await run(kernel('finance', { op: 'binomial', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, steps: 5 }))
  const b50 = await run(kernel('finance', { op: 'binomial', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, steps: 50 }))
  const b500 = await run(kernel('finance', { op: 'binomial', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, steps: 500 }))
  assert('二叉树 1 步可算', b1.ok === true, JSON.stringify(b1.error))
  assert('二叉树 500 步收敛到 BS 10.4506', near(val(b500, 'numeric'), 10.450583, 0.01), val(b500, 'numeric'))
  const e1 = Math.abs(val(b1, 'numeric') - 10.450583)
  const e50 = Math.abs(val(b50, 'numeric') - 10.450583)
  const e500 = Math.abs(val(b500, 'numeric') - 10.450583)
  assert('二叉树误差随步数单调下降', e1 > e50 && e50 > e500, e1.toFixed(4) + '>' + e50.toFixed(4) + '>' + e500.toFixed(4))

  const bPut = await run(kernel('finance', { op: 'binomial', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, steps: 500, optionType: 'put' }))
  assert('二叉树 put 与 call 满足平价', near(val(b500, 'numeric') - val(bPut, 'numeric'), 100 - 100 * Math.exp(-0.05), 0.02),
    val(b500, 'numeric') - val(bPut, 'numeric'))

  const mc = await run(kernel('finance', { op: 'montecarlo', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, simulations: 20000, seed: 42 }))
  assert('蒙特卡洛可算', mc.ok === true, JSON.stringify(mc.error))
  assert('蒙特卡洛落在 BS 的 3 倍标准误内', Math.abs(val(mc, 'numeric') - 10.450583) < 3 * val(mc, 'standardError'),
    val(mc, 'numeric') + ' +- ' + val(mc, 'standardError'))
  assert('置信区间夹住 BS 价', arr([0]).length === 1 && val(mc, 'lower95') < 10.450583 && val(mc, 'upper95') > 10.450583,
    val(mc, 'lower95') + '..' + val(mc, 'upper95'))
  const mc2 = await run(kernel('finance', { op: 'montecarlo', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, simulations: 20000, seed: 42 }))
  assert('蒙特卡洛同 seed 结果可复现', val(mc, 'numeric') === val(mc2, 'numeric'), val(mc, 'numeric') + ' vs ' + val(mc2, 'numeric'))

  // ── 金融：VaR / 希腊字母 ──
  const risk = await run(kernel('finance', { op: 'risk', volatility: 0.01, confidence: 0.95, drift: 0, riskHorizon: 1 }))
  assert('risk 可算', risk.ok === true, JSON.stringify(risk.error))
  assert('VaR(95%) = z*sigma = 0.0164485', near(val(risk, 'var'), 0.0164485, 1e-6), val(risk, 'var'))
  assert('z 分位 = 1.6449', near(val(risk, 'z'), 1.6448536, 1e-6), val(risk, 'z'))
  assert('CVaR 大于 VaR（尾部期望）', val(risk, 'cvar') > val(risk, 'var'), val(risk, 'cvar') + ' vs ' + val(risk, 'var'))

  const gr = await run(kernel('finance', { op: 'greeks', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, optionType: 'call' }))
  assert('greeks 可算', gr.ok === true, JSON.stringify(gr.error))
  assert('call delta = N(d1) = 0.63683', near(val(gr, 'delta'), 0.6368307, 1e-6), val(gr, 'delta'))
  assert('gamma = 0.018762', near(val(gr, 'gamma'), 0.018762, 1e-6), val(gr, 'gamma'))
  assert('vega = 37.524', near(val(gr, 'vega'), 37.52403, 1e-4), val(gr, 'vega'))
  assert('rho = 53.2325', near(val(gr, 'rho'), 53.23248, 1e-4), val(gr, 'rho'))
  assert('vegaPerPercent = vega/100', near(val(gr, 'vegaPerPercent'), val(gr, 'vega') / 100, 1e-12), val(gr, 'vegaPerPercent'))
  const grPut = await run(kernel('finance', { op: 'greeks', spot: 100, strike: 100, time: 1, rate: 0.05, volatility: 0.2, optionType: 'put' }))
  assert('call 与 put 的 delta 相差 1', near(val(gr, 'delta') - val(grPut, 'delta'), 1, 1e-9),
    val(gr, 'delta') - val(grPut, 'delta'))

  // ── 金融：随机过程与利率模型 ──
  const gbm = await run(kernel('finance', { op: 'sde', sdeType: 'gbm', x0: 100, drift: 0.05, volatility: 0.2, time: 1, steps: 252, seed: 42 }))
  assert('sde gbm 可算', gbm.ok === true, JSON.stringify(gbm.error))
  assert('gbm 理论均值 = S0*e^{mu T} = 105.127', near(val(gbm, 'analyticMean'), 100 * Math.exp(0.05), 1e-9), val(gbm, 'analyticMean'))
  assert('gbm 理论方差 = S0^2 e^{2muT}(e^{sigma^2 T}-1)', near(val(gbm, 'analyticVariance'), 10000 * Math.exp(0.1) * (Math.exp(0.04) - 1), 1e-6), val(gbm, 'analyticVariance'))
  assert('gbm 末值为正', val(gbm, 'terminal') > 0, val(gbm, 'terminal'))

  const ou = await run(kernel('finance', { op: 'sde', sdeType: 'ou', x0: 0.03, speed: 0.5, longRate: 0.05, volatility: 0.01, time: 1, steps: 252, seed: 42 }))
  assert('sde ou 可算', ou.ok === true, JSON.stringify(ou.error))
  assert('ou 的 longRate 被当作长期均值（0.037869）',
    near(val(ou, 'analyticMean'), 0.05 + (0.03 - 0.05) * Math.exp(-0.5), 1e-9), val(ou, 'analyticMean'))
  const ouDrift = await run(kernel('finance', { op: 'sde', sdeType: 'ou', x0: 0.03, drift: 0.05, speed: 0.5, volatility: 0.01, time: 1, steps: 252, seed: 42 }))
  assert('ou 不传 longRate 时仍认 drift', near(val(ouDrift, 'analyticMean'), 0.05 + (0.03 - 0.05) * Math.exp(-0.5), 1e-9),
    val(ouDrift, 'analyticMean'))
  const sdeBad = await run(kernel('finance', { op: 'sde', sdeType: 'zzz', volatility: 0.2 }))
  assert('sde 未知类型报 unknown_subcommand', errType(sdeBad) === 'unknown_subcommand', errType(sdeBad))

  const vas = await run(kernel('finance', { op: 'rates', rateModel: 'vasicek', speed: 0.15, longRate: 0.05, volatility: 0.01, x0: 0.03, time: 1 }))
  assert('rates vasicek 可算', vas.ok === true, JSON.stringify(vas.error))
  assert('vasicek E[r(1)] = 0.032786', near(val(vas, 'expectedRate'), 0.05 + (0.03 - 0.05) * Math.exp(-0.15), 1e-9), val(vas, 'expectedRate'))
  assert('vasicek 方差 = sigma^2(1-e^{-2aT})/(2a)',
    near(val(vas, 'variance'), 1e-4 / (2 * 0.15) * (1 - Math.exp(-0.3)), 1e-12), val(vas, 'variance'))
  assert('vasicek 零息债价在 (0,1)', val(vas, 'zeroCouponBond') > 0 && val(vas, 'zeroCouponBond') < 1, val(vas, 'zeroCouponBond'))

  const cir = await run(kernel('finance', { op: 'rates', rateModel: 'cir', speed: 0.15, longRate: 0.05, volatility: 0.05, x0: 0.03, time: 1 }))
  assert('rates cir 可算且均值公式与 vasicek 一致',
    cir.ok === true && near(val(cir, 'expectedRate'), val(vas, 'expectedRate'), 1e-12), val(cir, 'expectedRate'))
  assert('cir 方差与 vasicek 不同（依赖 r0）', val(cir, 'variance') !== val(vas, 'variance'), val(cir, 'variance'))
  assert('cir 不虚构零息债解析价', val(cir, 'zeroCouponBond') === null, val(cir, 'zeroCouponBond'))
  const rateBad = await run(kernel('finance', { op: 'rates', rateModel: 'zzz' }))
  assert('rates 未知模型报 unknown_subcommand', errType(rateBad) === 'unknown_subcommand', errType(rateBad))

  const npv = await run(kernel('finance', { op: 'npv', cashflows: [-100, 50, 60], rate: 0.05 }))
  assert('npv 回归 = 2.0408', near(val(npv, 'numeric'), 2.0408163, 1e-6), val(npv, 'numeric'))
  const finBad = await run(kernel('finance', { op: 'zzz' }))
  assert('finance 未知 op 报 unknown_subcommand', errType(finBad) === 'unknown_subcommand', errType(finBad))

  // ── 博弈：Shapley 值 ──
  const sh = await run(kernel('game', { op: 'shapley', coalitionValues: [0, 1, 1, 2, 1, 2, 2, 3] }))
  assert('shapley 可算', sh.ok === true, JSON.stringify(sh.error))
  const shV = arr(val(sh, 'shapley'))
  assert('v(S)=|S| 时三人均分 1', shV.length === 3 && shV.every((x) => near(x, 1, 1e-12)), JSON.stringify(shV))
  assert('Shapley 效率性：和 = v(全体) = 3', near(val(sh, 'sum'), 3, 1e-12), val(sh, 'sum'))
  assert('对称性成立', val(sh, 'symmetric') === true, val(sh, 'symmetric'))

  const shMaj = await run(kernel('game', { op: 'shapley', coalitionValues: [0, 0, 0, 1, 0, 1, 1, 1] }))
  const shM = arr(val(shMaj, 'shapley'))
  assert('三人多数表决的 Shapley 各为 1/3', shM.every((x) => near(x, 1 / 3, 1e-12)), JSON.stringify(shM))
  assert('多数表决效率性成立', near(val(shMaj, 'sum'), 1, 1e-12), val(shMaj, 'sum'))

  // ── 博弈：Nim 的 SG 值与演化博弈 ──
  const sg = await run(kernel('game', { op: 'sg', piles: [3, 4, 5] }))
  assert('sg 可算', sg.ok === true, JSON.stringify(sg.error))
  assert('Nim 异或 3^4^5 = 2', val(sg, 'nimSum') === 2, val(sg, 'nimSum'))
  assert('单堆的 SG 值等于石子数', eqArr(val(sg, 'grundy'), [3, 4, 5]), JSON.stringify(val(sg, 'grundy')))
  assert('异或非零 → 先手必胜', val(sg, 'firstPlayerWins') === true, val(sg, 'firstPlayerWins'))
  const wm = val(sg, 'winningMove') || {}
  assert('制胜着法把 3 改为 1（3^1=2，再异或 2 得 0）', wm.pile === 0 && wm.from === 3 && wm.to === 1, JSON.stringify(wm))
  const sg1 = await run(kernel('game', { op: 'sg', piles: [7] }))
  assert('单堆 Nim 的异或即为该堆', val(sg1, 'nimSum') === 7, val(sg1, 'nimSum'))

  const evo = await run(kernel('game', { op: 'evolutionary', payoff: [[-1, 2], [0, 1]] }))
  assert('演化博弈可算', evo.ok === true, JSON.stringify(evo.error))
  assert('鹰鸽博弈内部不动点 x* = V/C = 0.5', near(val(evo, 'interiorFixedPoint'), 0.5, 1e-12), val(evo, 'interiorFixedPoint'))
  assert('该不动点演化稳定（分母 (a11-a12)-(a21-a22) = -2 < 0）',
    val(evo, 'interiorStable') === true && val(evo, 'stabilityDenominator') === -2,
    val(evo, 'stabilityDenominator'))

  // ── 博弈：严格劣势迭代消去 ──
  const dom = await run(kernel('game', { op: 'dominance', payoff: [[3, 1], [2, 0], [0, 2]], payoff2: [[1, 3], [2, 1], [1, 2]] }))
  assert('dominance 可算', dom.ok === true, JSON.stringify(dom.error))
  assert('消去后剩第 3 行', eqArr(val(dom, 'remainingRows'), [2]), JSON.stringify(val(dom, 'remainingRows')))
  assert('消去后剩第 2 列', eqArr(val(dom, 'remainingCols'), [1]), JSON.stringify(val(dom, 'remainingCols')))
  assert('共 3 次消去（不把最后空转的一轮算进去）', val(dom, 'rounds') === 3, val(dom, 'rounds'))
  assert('约化后收益矩阵 = [[2]]', eqArr(val(dom, 'reducedPayoff'), [[2]]), JSON.stringify(val(dom, 'reducedPayoff')))
  assert('消去顺序：行 1 被行 0 支配、列 0 被列 1 支配、行 0 被行 2 支配',
    JSON.stringify(val(dom, 'eliminatedRows')) === JSON.stringify([{ index: 1, dominatedBy: 0 }, { index: 0, dominatedBy: 2 }]) &&
    JSON.stringify(val(dom, 'eliminatedCols')) === JSON.stringify([{ index: 0, dominatedBy: 1 }]),
    JSON.stringify(val(dom, 'eliminatedRows')) + ' / ' + JSON.stringify(val(dom, 'eliminatedCols')))

  const nash = await run(kernel('game', { op: 'nash', payoff: [[3, 0], [0, 2]], payoff2: [[2, 0], [0, 3]] }))
  assert('nash 回归：两个纯策略均衡', eqArr(val(nash, 'equilibria'), [[0, 0], [1, 1]]), JSON.stringify(val(nash, 'equilibria')))
  const gameBad = await run(kernel('game', { op: 'zzz' }))
  assert('game 未知 op 报 unknown_subcommand', errType(gameBad) === 'unknown_subcommand', errType(gameBad))

  // ── 动力系统：洛伦兹吸引子与 Poincaré 截面 ──
  const lor = await run(kernel('dynamics', { op: 'lorenz', initial: [1, 1, 1], dt: 0.01, steps: 5000 }))
  assert('lorenz 可算', lor.ok === true, JSON.stringify(lor.error))
  const term = arr(val(lor, 'terminal'))
  assert('末状态落在吸引体范围内（|x|,|y|<40，0<z<60）',
    term.length === 3 && Math.abs(term[0]) < 40 && Math.abs(term[1]) < 40 && term[2] > 0 && term[2] < 60, JSON.stringify(term))
  assert('lorenz 回显步数', val(lor, 'steps') === 5000, val(lor, 'steps'))
  assert('lorenz 轨迹有采样点', arr(val(lor, 'trajectory')).length > 0, arr(val(lor, 'trajectory')).length)
  const lor2 = await run(kernel('dynamics', { op: 'lorenz', initial: [1, 1, 1], dt: 0.01, steps: 5000 }))
  assert('lorenz 定步长 RK4 结果可复现', eqArr(val(lor, 'terminal'), val(lor2, 'terminal')), '')

  const poi = await run(kernel('dynamics', { op: 'poincare', initial: [1, 1, 1], dt: 0.01, steps: 5000, section: 27 }))
  assert('poincare 可算', poi.ok === true, JSON.stringify(poi.error))
  assert('z=27 截面向上穿越 69 次', val(poi, 'crossingCount') === 69, val(poi, 'crossingCount'))
  const cr = arr(val(poi, 'crossings'))
  assert('首个穿越点为 (16.8859, 27.1226)', cr.length > 0 && near(cr[0][0], 16.885915, 1e-5) && near(cr[0][1], 27.122537, 1e-5),
    JSON.stringify(cr[0]))
  assert('穿越点记录的是 (x,y) 而非 z', cr.every((p) => p.length === 2 && Math.abs(p[1]) < 60), cr.length)
  const poiNone = await run(kernel('dynamics', { op: 'poincare', initial: [1, 1, 1], dt: 0.01, steps: 200, section: 1e6 }))
  assert('截面取不到穿越时报 no_solution', errType(poiNone) === 'no_solution', errType(poiNone))

  // ── 动力系统：混沌判据与回归 ──
  const c4 = await run(kernel('dynamics', { op: 'chaos', map: 'r*x*(1-x)', parameter: 4, steps: 2000 }))
  assert('chaos 可算', c4.ok === true, JSON.stringify(c4.error))
  assert('logistic r=4 的 Lyapunov = ln2 = 0.6931', near(val(c4, 'maxLyapunov'), Math.log(2), 2e-3), val(c4, 'maxLyapunov'))
  assert('r=4 判为混沌', val(c4, 'chaotic') === true, val(c4, 'verdict'))
  const c28 = await run(kernel('dynamics', { op: 'chaos', map: 'r*x*(1-x)', parameter: 2.8, steps: 2000 }))
  assert('logistic r=2.8 的 Lyapunov = ln0.8 = -0.2231', near(val(c28, 'maxLyapunov'), Math.log(0.8), 2e-3), val(c28, 'maxLyapunov'))
  assert('r=2.8 判为非混沌', val(c28, 'chaotic') === false, val(c28, 'verdict'))

  const lyap = await run(kernel('dynamics', { op: 'lyapunov', map: 'r*x*(1-x)', parameter: 4, steps: 2000, x0: 0.3 }))
  assert('lyapunov 回归并暴露 maxLyapunov 字段',
    lyap.ok === true && near(val(lyap, 'maxLyapunov'), Math.log(2), 2e-2), val(lyap, 'maxLyapunov'))
  const bif = await run(kernel('dynamics', { op: 'bifurcation', map: 'r*x*(1-x)', x0: 2.8, parameter: 4, steps: 800 }))
  assert('bifurcation 回归 800 步各取 20 点 = 16000（points 按输出上限采样 2000 条）',
    bif.ok === true && val(bif, 'numeric') === 16000 && arr((bif.value || {}).points).length === 2000,
    val(bif, 'numeric'))
  const dynBad = await run(kernel('dynamics', { op: 'zzz' }))
  assert('dynamics 未知 op 报 unknown_subcommand', errType(dynBad) === 'unknown_subcommand', errType(dynBad))

  // ── 接线：四个能力都在内核能力清单里 ──
  const caps = await run({ operation: 'kernel', capability: 'capabilities' })
  const capBody = (caps && caps.value) || {}
  const capNames = Object.keys(capBody.capabilities || {})
  for (const name of ['crypto', 'finance', 'game', 'dynamics']) {
    assert('内核能力清单含 ' + name, capNames.includes(name), capNames.length)
  }
} catch (error) {
  fails.push('执行抛错：' + (error && error.stack ? error.stack.split('\n')[0] : String(error)))
}

console.log(' [r144] 通过 ' + passes.length + '，失败 ' + fails.length)
if (fails.length) {
  for (const f of fails) console.log('   FAIL ' + f)
  process.exit(1)
}
process.exit(0)