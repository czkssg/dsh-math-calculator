/** 内核 W14：生存、精算与可靠性（survival / actuarial 各加 op）。
 *
 * 覆盖 56 领域 #33（生存分析）参数生存模型/竞争风险/更换策略/可靠性 MTBF、
 * #34（精算）偿付能力/多状态模型。
 *
 * 锚点全部可独立核算：
 * - Weibull(k=2, scale=3) 的均值 = 3*Gamma(1.5) = 2.65868；R(3) = exp(-1) = 0.367879
 * - 指数分布率 0.1 的 MTBF = 10（不是 1）——单参数分布不能按两参数解析
 * - 竞争风险 Aalen-Johansen 的 sum(CIF) 必须等于 1 - S(t)
 * - 手算 CIF：times [1,2,3,4,5,6] / causes [1,2,0,1,2,1] -> CIF1 = 0.6111、CIF2 = 0.3889
 * - 年龄更换最优 t* 的单位成本必须低于「坏了再换」
 * - 正态近似 99.5% 的 z = 2.575829；SCR = z * 负债波动
 * - Q=[[-0.02,0.02,0],[0,-0.1,0.1],[0,0,0]]、t=10 的占用概率是 e^-0.2 / 0.25(e^-0.2-e^-1) / 余项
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w14-'))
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
const surv = (args) => run({ operation: 'kernel', capability: 'survival', ...args })
const act = (args) => run({ operation: 'kernel', capability: 'actuarial', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const arr = (x) => (Array.isArray(x) ? x : [])
const has = (a, b) => typeof a === 'string' && a.includes(b)

const T = [0.8452, 3.691, 2.2788, 3.4013, 5.8606, 2.6381, 2.5017, 0.8204, 1.6773, 2.4972,
  3.1989, 3.8282, 2.0775, 0.7835, 1.749, 4.6509, 1.4697, 2.3271, 4.9081, 0.4764,
  2.8738, 5.1947, 1.5349, 2.6751, 4.6459, 1.1341, 2.5826, 3.5343, 3.1545, 2.3824,
  1.4363, 2.4645, 2.0475, 2.4167, 2.0248, 4.0468, 3.6296, 1.8417, 2.766, 1.7051]

try {
  console.log('-- 1. 参数生存模型（四族） --')
  {
    const r = await surv({ op: 'param', family: 'weibull', times: T })
    assert('weibull 拟合成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('family 回显 weibull', val(r, 'family') === 'weibull', String(val(r, 'family')))
    const p = arr(val(r, 'params'))
    assert('形状 k 约 2.2338', near(Number(p[0]), 2.23379, 1e-4), JSON.stringify(p))
    assert('尺度 lambda 约 2.9898', near(Number(p[1]), 2.98976, 1e-4), JSON.stringify(p))
    assert('logLik 约 -64.1726', near(val(r, 'logLik'), -64.1726, 1e-3), String(val(r, 'logLik')))
    assert('AIC 约 132.345', near(val(r, 'aic'), 132.345, 1e-2), String(val(r, 'aic')))
    assert('中位生存约 2.53734', near(val(r, 'median'), 2.53734, 1e-4), String(val(r, 'median')))
    assert('均值约 2.64799（与 3*Gamma(1.5) 同量级）', near(val(r, 'mean'), 2.64799, 1e-4), String(val(r, 'mean')))
    assert('文案声明未给置信区间', has(String(val(r, 'note')), '标准误'), String(val(r, 'note')))
  }
  {
    const r = await surv({ op: 'param', family: 'weibull', times: [1.2, 2.5, 3.1, 4.8, 6.0, 7.5], events: [1, 0, 1, 0, 1, 1] })
    assert('删失数据拟合成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const p = arr(val(r, 'params'))
    assert('删失例 k 约 2.1097', near(Number(p[0]), 2.10971, 1e-4), JSON.stringify(p))
    assert('删失例 lambda 约 5.75654', near(Number(p[1]), 5.75654, 1e-4), JSON.stringify(p))
    assert('事件数 4 / 删失数 2', val(r, 'events') === 4 && val(r, 'censored') === 2,
      String(val(r, 'events')) + '/' + String(val(r, 'censored')))
  }
  {
    const e = await surv({ op: 'param', family: 'exponential', times: T })
    assert('exponential 只有 1 个参数', arr(val(e, 'params')).length === 1, JSON.stringify(val(e, 'params')))
    assert('exponential 率约 0.378171', near(Number(arr(val(e, 'params'))[0]), 0.378171, 1e-5), JSON.stringify(val(e, 'params')))
    assert('exponential 均值约 2.64431', near(val(e, 'mean'), 2.64431, 1e-4), String(val(e, 'mean')))
    const ln = await surv({ op: 'param', family: 'lognormal', times: T })
    assert('lognormal 中位约 2.32018', near(val(ln, 'median'), 2.32018, 1e-4), String(val(ln, 'median')))
    assert('lognormal 均值约 2.69437', near(val(ln, 'mean'), 2.69437, 1e-4), String(val(ln, 'mean')))
    const ll = await surv({ op: 'param', family: 'loglogistic', times: T })
    assert('loglogistic 中位等于参数 a 约 2.41846', near(Number(arr(val(ll, 'params'))[0]), 2.41846, 1e-4),
      JSON.stringify(val(ll, 'params')))
  }
  {
    const r = await surv({ op: 'param', family: 'weibull', shape: 2, scale: 3 })
    assert('给定 shape/scale 时不拟合', arr(val(r, 'params')).length === 2 && near(Number(arr(val(r, 'params'))[0]), 2, 1e-12),
      JSON.stringify(val(r, 'params')))
    assert('给定参数时均值仍是 3*Gamma(1.5)=2.65868', near(val(r, 'mean'), 2.65868, 1e-4), String(val(r, 'mean')))
    assert('文案说明参数由 shape/scale 给定', has(String(val(r, 'note')), '给定'), String(val(r, 'note')))
  }

  console.log('-- 2. 竞争风险 --')
  {
    const r = await surv({ op: 'competing', times: [1, 2, 3, 4, 5, 6], events: [1, 2, 0, 1, 2, 1], causeCount: 2 })
    assert('竞争风险求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('原因数 2', val(r, 'causeCount') === 2, String(val(r, 'causeCount')))
    assert('两条累积发生率曲线', arr(val(r, 'curves')).length === 2, String(arr(val(r, 'curves')).length))
    const cif = arr(val(r, 'cif'))
    assert('末时点 CIF1 约 0.61111', near(Number(cif[0]), 0.61111, 1e-4), JSON.stringify(cif))
    assert('末时点 CIF2 约 0.38889', near(Number(cif[1]), 0.38889, 1e-4), JSON.stringify(cif))
    assert('sum(CIF) = 1', near(val(r, 'sumCif'), 1, 1e-12), String(val(r, 'sumCif')))
    assert('1-S(t) 与 sum(CIF) 一致（恒等式差为 0）', near(val(r, 'identityGap'), 0, 1e-12), String(val(r, 'identityGap')))
    assert('全体累积发生率为 0 时 S=1 之外，此处 S=0', val(r, 'survival') === 0, String(val(r, 'survival')))
  }

  console.log('-- 3. 更换策略 --')
  {
    const r = await surv({ op: 'replacement', family: 'weibull', shape: 2, scale: 3, costFailure: 100, costPreventive: 10 })
    assert('年龄更换求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('最优更换年龄约 1.01096', near(val(r, 'optimalAge'), 1.01096, 1e-4), String(val(r, 'optimalAge')))
    assert('最优单位成本约 20.2285', near(val(r, 'unitCost'), 20.2285, 1e-3), String(val(r, 'unitCost')))
    assert('预防性更换成本低于坏了再换（37.6126）', near(val(r, 'costIfRunToFailure'), 37.6126, 1e-3) &&
      val(r, 'unitCost') < val(r, 'costIfRunToFailure'),
      String(val(r, 'unitCost')) + ' vs ' + String(val(r, 'costIfRunToFailure')))
    assert('成本曲线非空', arr(val(r, 'curve')).length > 10, String(arr(val(r, 'curve')).length))
  }

  console.log('-- 4. 可靠性与可用度 --')
  {
    const r = await surv({ op: 'mtbf', family: 'weibull', shape: 2, scale: 3, mttr: 1, timeAt: 3 })
    assert('MTBF 约 2.65868（= 3*Gamma(1.5)）', near(val(r, 'mtbf'), 2.65868, 1e-4), String(val(r, 'mtbf')))
    assert('可用度约 0.726677', near(val(r, 'availability'), 0.726677, 1e-5), String(val(r, 'availability')))
    assert('R(3) 约 0.367879（= exp(-1)）', near(val(r, 'reliabilityAt'), 0.367879, 1e-5), String(val(r, 'reliabilityAt')))
    const e = await surv({ op: 'mtbf', family: 'exponential', shape: 0.1 })
    assert('指数分布率 0.1 的 MTBF = 10（不是 1）', near(val(e, 'mtbf'), 10, 1e-9), String(val(e, 'mtbf')))
    assert('未给 MTTR 时可用度 = 1', val(e, 'availability') === 1 && val(e, 'mttr') === 0,
      String(val(e, 'availability')) + '/' + String(val(e, 'mttr')))
    const bad = await surv({ op: 'replacement', family: 'exponential', scale: 3, costFailure: 1, costPreventive: 1 })
    assert('指数分布给 scale 要报错（它没有 scale）', errType(bad) === 'invalid_argument', String(errType(bad)))
  }

  console.log('-- 5. 偿付能力 --')
  {
    const r = await act({ op: 'solvency', assets: 1000, liabilities: 800, liabVol: 100, confidence: 0.995 })
    assert('偿付能力求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    assert('z 约 2.575829（99.5% 正态分位）', near(val(r, 'zScore'), 2.575829, 1e-5), String(val(r, 'zScore')))
    assert('SCR 约 257.583', near(val(r, 'scr'), 257.583, 1e-3), String(val(r, 'scr')))
    assert('自有资本 = A - L = 200', near(val(r, 'ownFunds'), 200, 1e-9), String(val(r, 'ownFunds')))
    assert('覆盖率约 0.776449', near(val(r, 'solvencyRatio'), 0.776449, 1e-5), String(val(r, 'solvencyRatio')))
    assert('缺口约 57.583', near(val(r, 'shortfall'), 57.583, 1e-3), String(val(r, 'shortfall')))
    assert('文案声明不是监管口径', has(String(val(r, 'note')), '不是监管口径'), String(val(r, 'note')))
  }

  console.log('-- 6. 多状态模型 --')
  {
    const r = await act({ op: 'multistate', stateNames: ['healthy', 'disabled', 'dead'],
      transRates: [[-0.02, 0.02, 0], [0, -0.1, 0.1], [0, 0, 0]], timeAt: 10 })
    assert('多状态求解成功', r.ok === true, String(errType(r) || (r.error && r.error.message)))
    const st = arr(val(r, 'states'))
    assert('状态名按 stateNames 回显', st[0] === 'healthy' && st[2] === 'dead', JSON.stringify(st))
    const occ = arr(val(r, 'occupancy'))
    assert('P(healthy->healthy) = exp(-0.2) = 0.818731', near(Number(occ[0]), 0.818731, 1e-5), JSON.stringify(occ))
    assert('P(healthy->disabled) = 0.25(exp(-0.2)-exp(-1)) = 0.112713', near(Number(occ[1]), 0.112713, 1e-5), JSON.stringify(occ))
    assert('P(healthy->dead) = 0.0685564', near(Number(occ[2]), 0.0685564, 1e-6), JSON.stringify(occ))
    assert('转移矩阵行和偏差 < 1e-12（浮点累加，别要求恰好 0）', Math.abs(Number(val(r, 'rowSumMaxDeviation'))) < 1e-12, String(val(r, 'rowSumMaxDeviation')))
    const m = arr(val(r, 'matrix'))
    assert('P(disabled->dead) = 1 - exp(-1) = 0.632121', near(Number(arr(m[1])[2]), 0.632121, 1e-5), JSON.stringify(m[1]))
    const bad = await act({ op: 'multistate', transRates: [[0, -1], [1, 0]] })
    assert('非对角为负要报错（DOMAIN_ERROR 归 no_solution）', errType(bad) === 'no_solution', String(errType(bad)))
  }

  console.log('-- 7. 边界与回归 --')
  {
    const b1 = await surv({ op: 'zzz' })
    assert('survival 未知 op 报 unknown_subcommand', errType(b1) === 'unknown_subcommand', String(errType(b1)))
    assert('未知 op 的错误信息带 op 名', has(String(b1.error && b1.error.message), 'zzz'), String(b1.error && b1.error.message))
    const b2 = await act({ op: 'zzz' })
    assert('actuarial 未知 op 报 unknown_subcommand', errType(b2) === 'unknown_subcommand', String(errType(b2)))
    const b3 = await surv({ op: 'param', family: 'gompertz', times: T })
    assert('未知分布族报 unknown_subcommand', errType(b3) === 'unknown_subcommand', String(errType(b3)))
    const b4 = await surv({ op: 'km' })
    assert('km 不给 times 报错（不是静默返回空）', b4.ok !== true, String(errType(b4)))

    const km = await surv({ times: [1, 2, 3, 4], events: [1, 1, 1, 1] })
    assert('不带 op 仍是 Kaplan-Meier', km.ok === true && arr(val(km, 'curve')).length === 4,
      String(arr(val(km, 'curve')).length))
    const lt = await act({ qx: [0.5] })
    assert('不带 op 仍是生命表（qx=[0.5] 时 e0 = 1）', lt.ok === true && near(val(lt, 'numeric'), 1, 1e-9),
      String(val(lt, 'numeric')))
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
