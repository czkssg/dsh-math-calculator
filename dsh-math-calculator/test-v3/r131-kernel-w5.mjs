/** 内核 W5：统计与计量补全（stats 扩 8 项 + timeseries 新能力 + econometrics 扩 4 项）。
 *
 * 覆盖 56 领域 #5/#8/#49/#52 的十五项缺口：差分方程闭式解、置信区间、
 * ANOVA、时间序列 AR、贝叶斯推断、多重检验校正、功效与样本量、Bootstrap、
 * 随机效应、GMM、离散选择、动态面板、M 估计、LOESS。
 *
 * 全部锚点独立可手算：三组 1-9 的 ANOVA F=27（SSB=54/2、SSW=6/6）；
 * [1..5] 的 t 区间 [1.0368, 4.9632]（t=2.7764）；0.5/100 的 Wilson 区间
 * [0.4038, 0.5962]；bonferroni [0.03,0.12,0.09]、holm [0.03,0.06,0.06]、
 * bh [0.03,0.04,0.04]；d=0.5 达 0.8 功效需每组 34；y(n+1)=2y(n)+1 的
 * 解 2^n-1 前五项 1,3,7,15,31。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w5-'))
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
const st = (args) => run({ operation: 'kernel', capability: 'stats', ...args })
const ts = (args) => run({ operation: 'kernel', capability: 'timeseries', ...args })
const ec = (args) => run({ operation: 'kernel', capability: 'econometrics', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol

try {
  console.log('-- 1. 单因素 ANOVA --')
  {
    const r = await st({ op: 'anova', data: [1, 2, 3, 4, 5, 6, 7, 8, 9], groups: ['a', 'a', 'a', 'b', 'b', 'b', 'c', 'c', 'c'] })
    assert('F(2,6) = 27', r.ok === true && val(r, 'F') === 27, String(val(r, 'F')))
    assert('p 值约 0.001', near(val(r, 'pValue'), 0.001, 1e-9), String(val(r, 'pValue')))
    assert('组间平方和 54', val(r, 'ssBetween') === 54, String(val(r, 'ssBetween')))
    assert('组内平方和 6', val(r, 'ssWithin') === 6, String(val(r, 'ssWithin')))
    assert('组均值 2/5/8', JSON.stringify(val(r, 'means')) === '{"a":2,"b":5,"c":8}', JSON.stringify(val(r, 'means')))
    const bad = await st({ op: 'anova', data: [1, 2, 3], groups: ['a', 'b'] })
    assert('ANOVA 标签长度不符被拒', bad.ok === false && errType(bad) !== '', errType(bad))
  }

  console.log('-- 2. 置信区间 --')
  {
    const r = await st({ op: 'ci', data: [1, 2, 3, 4, 5] })
    assert('均值 t 区间下界 1.0368', near(val(r, 'lower'), 1.03676, 2e-4), String(val(r, 'lower')))
    assert('均值 t 区间上界 4.9632', near(val(r, 'upper'), 4.96324, 2e-4), String(val(r, 'upper')))
    assert('边际误差 1.9632', near(val(r, 'margin'), 1.96324, 2e-4), String(val(r, 'margin')))
    assert('自由度 4', val(r, 'df') === 4, String(val(r, 'df')))
    const w = await st({ op: 'ci', proportion: 0.5, n: 100 })
    assert('Wilson 区间 [0.4038, 0.5962]', near(val(w, 'lower'), 0.4038, 3e-4) && near(val(w, 'upper'), 0.5962, 3e-4),
      JSON.stringify([val(w, 'lower'), val(w, 'upper')]))
    const bad = await st({ op: 'ci', proportion: 1.5, n: 100 })
    assert('比例越界被拒', bad.ok === false && errType(bad) !== '', errType(bad))
  }

  console.log('-- 3. 多重检验校正 --')
  {
    const b = await st({ op: 'p_adjust', pvals: [0.01, 0.04, 0.03], method: 'bonferroni' })
    assert('bonferroni [0.03,0.12,0.09]', JSON.stringify((val(b, 'adjusted') || []).map((v) => +v.toFixed(4))) === '[0.03,0.12,0.09]', JSON.stringify(val(b, 'adjusted')))
    const h = await st({ op: 'p_adjust', pvals: [0.01, 0.04, 0.03], method: 'holm' })
    assert('holm [0.03,0.06,0.06]', JSON.stringify((val(h, 'adjusted') || []).map((v) => +v.toFixed(4))) === '[0.03,0.06,0.06]', JSON.stringify(val(h, 'adjusted')))
    const f = await st({ op: 'p_adjust', pvals: [0.01, 0.04, 0.03], method: 'bh' })
    assert('bh [0.03,0.04,0.04]', JSON.stringify((val(f, 'adjusted') || []).map((v) => +v.toFixed(4))) === '[0.03,0.04,0.04]', JSON.stringify(val(f, 'adjusted')))
    assert('bh 三项全部显著', (val(f, 'rejected') || []).every(Boolean), JSON.stringify(val(f, 'rejected')))
    const bad = await st({ op: 'p_adjust', pvals: [0.01, 1.4], method: 'bh' })
    assert('p 值越界被拒', bad.ok === false && errType(bad) !== '', errType(bad))
    const badm = await st({ op: 'p_adjust', pvals: [0.01], method: 'nope' })
    assert('未知校正方法被拒', badm.ok === false && errType(badm) !== '', errType(badm))
  }

  console.log('-- 4. 功效与样本量 --')
  {
    const r = await st({ op: 'power', method: 'ttest', effect: 0.5, n: 64 })
    assert('n=64 时功效 0.9761', near(val(r, 'power'), 0.9761, 1e-3), String(val(r, 'power')))
    const need = await st({ op: 'power', method: 'ttest', effect: 0.5 })
    assert('达 0.8 功效需每组 34', val(need, 'requiredN') === 34, String(val(need, 'requiredN')))
    assert('n=34 时功效约 0.8078', near(val(need, 'power'), 0.8078, 1e-3), String(val(need, 'power')))
  }

  console.log('-- 5. Bootstrap --')
  {
    const r = await st({ op: 'bootstrap', data: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], draws: 2000 })
    assert('均值估计 5.5', val(r, 'estimate') === 5.5, String(val(r, 'estimate')))
    const ci = val(r, 'percentile') || []
    assert('百分位区间覆盖真值 5.5', ci.length === 2 && ci[0] < 5.5 && ci[1] > 5.5, JSON.stringify(ci))
    assert('重抽样次数记 2000', val(r, 'draws') === 2000, String(val(r, 'draws')))
    const bad = await st({ op: 'bootstrap', data: [1, 2, 3], draws: 50 })
    assert('重抽样次数过少被拒', bad.ok === false && errType(bad) !== '', errType(bad))
  }

  console.log('-- 6. M 估计与 LOESS --')
  {
    const r = await st({ op: 'mest', data: [1, 2, 3, 4, 5, 6, 7, 8, 9, 100] })
    assert('Huber 位置远离均值 14.5', near(val(r, 'location'), 5.5539, 1e-3), String(val(r, 'location')))
    assert('尺度为正', typeof val(r, 'scale') === 'number' && val(r, 'scale') > 0, String(val(r, 'scale')))
    const l = await st({ op: 'loess', data: [1, 2, 3, 4, 5, 6, 7, 8, 9], dataY: [1, 3, 2, 5, 4, 7, 6, 9, 8], bandwidth: 0.6 })
    const fitted = val(l, 'fitted') || []
    assert('LOESS 给出 9 个拟合值', l.ok === true && fitted.length === 9, String(fitted.length))
    assert('拟合值全为有限数', fitted.every((v) => Number.isFinite(v)), JSON.stringify(fitted.slice(0, 3)))
  }

  console.log('-- 7. 贝叶斯推断 --')
  {
    const r = await st({ op: 'bayes', method: 'beta', data: [1, 1, 1, 0, 0], priorA: 1, priorB: 1 })
    assert('后验 Beta(4,3) 均值 0.5714', near(val(r, 'posteriorMean'), 4 / 7, 1e-9), String(val(r, 'posteriorMean')))
    const ci = [val(r, 'lower'), val(r, 'upper')]
    assert('可信区间覆盖后验均值', ci.length === 2 && ci[0] < 4 / 7 && ci[1] > 4 / 7, JSON.stringify(ci))
    const n = await st({ op: 'bayes', method: 'normal', data: [10.1, 9.9, 10.0], priorMean: 0, priorSd: 1, sigma: 1 })
    assert('正态更新后验均值向数据靠拢', val(n, 'posteriorMean') > 5, String(val(n, 'posteriorMean')))
  }

  console.log('-- 8. 时间序列与差分方程 --')
  {
    const series = []
    let prev = 0
    let seed = 12345
    for (let i = 0; i < 600; i += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      prev = 0.7 * prev + (seed / 2147483648 - 0.5) * 2
      series.push(prev)
    }
    const r = await ts({ op: 'arima', data: series, orderP: 1, horizon: 3 })
    const phi = (val(r, 'phi') || [])[0]
    assert('AR(1) 系数恢复到 0.7 附近', near(phi, 0.7, 0.08), String(phi))
    assert('预测给 3 步', (val(r, 'forecast') || []).length === 3, JSON.stringify(val(r, 'forecast')))
    const d = await ts({ op: 'diffeq', expr: 'y(n+1) = 2*y(n) + 1', y0: 0 })
    assert('差分方程解 2^n-1', String(val(d, 'expression') || '').replace(/\s/g, '') === '2**n-1', String(val(d, 'expression')))
    assert('前五项 1,3,7,15,31', JSON.stringify(val(d, 'firstTerms')) === '[1,3,7,15,31]', JSON.stringify(val(d, 'firstTerms')))
    const bad = await ts({ op: 'nonsense', data: series })
    assert('未知时间序列 op 被拒（不静默当 ARIMA）', bad.ok === false && errType(bad) !== '', errType(bad))
  }

  console.log('-- 9. 计量经济学 --')
  {
    const re = await ec({ op: 'random_effects', labels: [2, 3, 4.5, 5, 6.5, 7], groups: ['a', 'a', 'b', 'b', 'c', 'c'], design: [[1], [2], [1], [2], [1], [2]] })
    const theta = val(re, 'theta')
    assert('随机效应 theta 落在 (0,1)', typeof theta === 'number' && theta > 0 && theta < 1, String(theta))
    assert('随机效应系数有限', (val(re, 'coefficients') || []).every((v) => Number.isFinite(v)), JSON.stringify(val(re, 'coefficients')))

    const g = await ec({ op: 'gmm', data: [2, 4.1, 5.9, 8.2, 9.8], design: [[1], [2], [3], [4], [5]], instruments: [[1], [2], [3], [4], [5]] })
    assert('恰好识别 GMM ≈ OLS 斜率 2', near((val(g, 'coefficients') || [])[0], 2, 0.05), JSON.stringify(val(g, 'coefficients')))
    assert('恰好识别时 J 统计量约 0', near(val(g, 'jStat'), 0, 1e-12), String(val(g, 'jStat')))

    const lg = await ec({ op: 'discrete', data: [0, 0, 0, 1, 1, 1, 1], design: [[1], [2], [3], [1], [2], [3], [4]], link: 'logit' })
    assert('logit 斜率符号为正', (val(lg, 'coefficients') || [])[1] > 0, JSON.stringify(val(lg, 'coefficients')))
    assert('logit 报告边际效应', (val(lg, 'marginalEffects') || []).length === 2, JSON.stringify(val(lg, 'marginalEffects')))

    const dp = await ec({ op: 'dynamic_panel', labels: [1, 2, 3.2, 4.5, 1.5, 2.6, 3.9, 5.3], groups: ['a', 'a', 'a', 'a', 'b', 'b', 'b', 'b'], nLags: 1 })
    assert('动态面板 rho 为有限数', dp.ok === true && Number.isFinite(val(dp, 'rho')), String(val(dp, 'rho')))
    assert('动态面板观测数 4', val(dp, 'observations') === 4, String(val(dp, 'observations')))
    const bad = await ec({ op: 'nonsense', labels: [1, 2], groups: ['a', 'b'], design: [[1], [2]] })
    assert('未知计量 op 被拒', bad.ok === false && errType(bad) !== '', errType(bad))
  }

  console.log('-- 10. 回归：旧 op 未受影响 --')
  {
    const r = await st({ op: 'describe', data: [1, 2, 3, 4] })
    assert('describe 均值 2.5', val(r, 'stats').mean === 2.5, String(val(r, 'stats').mean))
    const t = await st({ op: 'ttest_1samp', data: [1, 2, 3, 4, 5], x: 3 })
    assert('ttest_1samp 仍可用', t.ok === true, errType(t))
  }
} catch (error) {
  fails.push('异常：' + (error && error.message ? error.message : String(error)))
}

console.log('\nW5 统计与计量：通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) {
  console.log('失败清单：')
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
process.exit(0)
