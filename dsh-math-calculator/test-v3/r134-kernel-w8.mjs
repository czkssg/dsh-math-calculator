/** 内核 W8：敏感性与实验设计（sensitivity / doe / sobol 三能力扩 op）。
 *
 * 覆盖 56 领域 #29（拟蒙特卡洛与随机数）四项、#36（不确定性与敏感性）六项、#37（实验设计）五项。
 * 锚点独立可手算或对抗验证：
 * - PCE 对多项式 1+2x+3y+4xy 必须 R²=1（基能精确表示），主效应 x≈0.207、y≈0.466、交互≈0.276；
 * - Ishigami 的 Sobol 指数 S1(x)=0.3139、S1(y)=0.4424、S2(x,z)=0.2437；
 * - PCE 对 Ishigami 是多项式基逼近超越函数，degree=3 必须自报 R²<0.9 并给提示，degree=6 才收敛；
 * - Halton / Latin 超立方的星差必须显著小于纯随机；LHS 每维层数必须等于样本数；
 * - 控制变量法用 x 作协变量估 E[e^x]，降幅应 >90%；
 * - 中心复合设计的轴点 α=√2（2 因子）、2^4 分数因子分辨度 III、D-最优 log|X'X|>0；
 * - 4 次 2x2 析因响应 [1,5,3,9] 的主效应是 ±5 与 ±3、交互 ±1。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w8-'))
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
const sens = (args) => run({ operation: 'kernel', capability: 'sensitivity', ...args })
const doe = (args) => run({ operation: 'kernel', capability: 'doe', ...args })
const sob = (args) => run({ operation: 'kernel', capability: 'sobol', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const pairOf = (r, key) => { const list = val(r, 'secondOrder'); if (!Array.isArray(list)) return undefined; const hit = list.find((e) => Array.isArray(e.pair) && e.pair.join('+') === key); return hit ? hit.index : undefined }
const ish = 'sin(x) + 7*sin(y)**2 + 0.1*z**4*sin(x)'
const pi3 = [[-3.141592653589793, 3.141592653589793], [-3.141592653589793, 3.141592653589793], [-3.141592653589793, 3.141592653589793]]

try {
  console.log('-- 1. PCE 多项式（基能精确表示）--')
  {
    const r = await sens({ op: 'pce', expr: '1 + 2*x + 3*y + 4*x*y', vars: ['x', 'y'], degree: 2, ranges: [[-1, 1], [-1, 1]], seed: 11 })
    assert('多项式拟合 R²=1', r.ok === true && near(val(r, 'r2'), 1, 1e-6), String(val(r, 'r2')))
    assert('残差标准差为 0', near(val(r, 'residualStd'), 0, 1e-9), String(val(r, 'residualStd')))
    assert('x 主效应 0.207', near(val(r, 'firstOrder')?.['x'], 0.207, 0.05), String(val(r, 'firstOrder')?.['x']))
    assert('y 主效应 0.466', near(val(r, 'firstOrder')?.['y'], 0.466, 0.05), String(val(r, 'firstOrder')?.['y']))
    assert('交互 x+y 0.276', near(val(r, 'interaction')?.['x+y'], 0.276, 0.05), String(val(r, 'interaction')?.['x+y']))
  }

  console.log('-- 2. PCE 对超越函数必须自报拟合度 --')
  {
    const bad = await sens({ op: 'pce', expr: ish, vars: ['x', 'y', 'z'], degree: 3, ranges: pi3, seed: 7 })
    assert('degree=3 拟合度低（R²<0.9）', bad.ok === true && val(bad, 'r2') < 0.9, String(val(bad, 'r2')))
    assert('degree=3 给出拟合度提示，不假装精确', typeof val(bad, 'notice') === 'string' && val(bad, 'notice').includes('拟合度'), String(val(bad, 'notice')))
    const good = await sens({ op: 'pce', expr: ish, vars: ['x', 'y', 'z'], degree: 6, ranges: pi3, seed: 7 })
    assert('degree=6 拟合度 R²>0.95', good.ok === true && val(good, 'r2') > 0.95, String(val(good, 'r2')))
    assert('degree=6 x 主效应收敛到 0.314', near(val(good, 'firstOrder')?.['x'], 0.314, 0.02), String(val(good, 'firstOrder')?.['x']))
    assert('degree=6 x+z 交互≈0.225', near(val(good, 'interaction')?.['x+z'], 0.225, 0.03), String(val(good, 'interaction')?.['x+z']))
  }

  console.log('-- 3. Sobol 指数（Saltelli 三联）--')
  {
    const r = await sens({ op: 'sobol', expr: ish, vars: ['x', 'y', 'z'], ranges: pi3, samples: 16384, seed: 7 })
    assert('S1(x)=0.3139', r.ok === true && near(val(r, 'firstOrder')?.['x'], 0.3139, 0.02), String(val(r, 'firstOrder')?.['x']))
    assert('S1(y)=0.4424', near(val(r, 'firstOrder')?.['y'], 0.4424, 0.02), String(val(r, 'firstOrder')?.['y']))
    assert('S2(x,z)=0.2437', near(pairOf(r, 'x+z'), 0.2437, 0.03), String(JSON.stringify(val(r, 'secondOrder'))))
    assert('总方差≈13.84', near(val(r, 'variance'), 13.84, 0.6), String(val(r, 'variance')))
  }

  console.log('-- 4. 代理模型与传播 --')
  {
    const gp = await sens({ op: 'gp', expr: 'x**2 + y', vars: ['x', 'y'], ranges: [[0, 1], [0, 1]], samples: 40, seed: 3 })
    assert('GP 在 (0.5,0.5) 预测 0.75', gp.ok === true && Array.isArray(val(gp, 'predictions')) && near(val(gp, 'predictions')[0].mean, 0.75, 0.05), String(JSON.stringify(val(gp, 'predictions'))))
    const mc = await sens({ op: 'mc', expr: 'x*y', vars: ['x', 'y'], ranges: [[0, 1], [0, 1]], samples: 20000, seed: 5 })
    assert('MC 均值 0.25', mc.ok === true && near(val(mc, 'numeric'), 0.25, 0.01), String(val(mc, 'numeric')))
    assert('MC 标准差 0.219', near(val(mc, 'sd'), 0.219, 0.02), String(val(mc, 'sd')))
    const g = await sens({ op: 'gradient', expr: 'x**2*y', vars: ['x', 'y'], point: [2, 3] })
    assert('梯度 x²y 弹性 x=2', g.ok === true && near(val(g, 'sensitivities')?.['x'], 2, 1e-6), String(JSON.stringify(val(g, 'sensitivities'))))
    assert('梯度 x²y 弹性 y=1', near(val(g, 'sensitivities')?.['y'], 1, 1e-6), String(JSON.stringify(val(g, 'sensitivities'))))
    const bad = await sens({ op: 'nope' })
    assert('sensitivity 未知 op 拒绝', bad.ok === false && errType(bad) === 'unknown_subcommand', errType(bad))
  }

  console.log('-- 5. 拟蒙特卡洛序列与随机数质量 --')
  {
    const h = await sob({ op: 'halton', samples: 64, dim: 2 })
    assert('Halton 64 点×2 维星差 0.0244', h.ok === true && near(val(h, 'discrepancy'), 0.0244, 0.005), String(val(h, 'discrepancy')))
    assert('Halton 点数与维数如实返回', val(h, 'count') === 64 && val(h, 'dimension') === 2, String(val(h, 'count')) + '/' + String(val(h, 'dimension')))
    const l = await sob({ op: 'lhs', samples: 32, dim: 2, seed: 9 })
    assert('LHS 每维 32 层全部填满', l.ok === true && Array.isArray(val(l, 'filledLayers')) && val(l, 'filledLayers').every((n) => n === 32), String(JSON.stringify(val(l, 'filledLayers'))))
    const v = await sob({ op: 'variance_reduction', expr: 'exp(x)', vars: ['x'], ranges: [[0, 1]], samples: 20000, seed: 4 })
    assert('控制变量法降幅 >90%', v.ok === true && val(v, 'plainVariance') > 0 && (1 - val(v, 'controlledVariance') / val(v, 'plainVariance')) > 0.9, String(val(v, 'plainVariance')) + '→' + String(val(v, 'controlledVariance')))
    const q = await sob({ op: 'quality', samples: 5000, seed: 2 })
    assert('随机数质量检验通过', q.ok === true && typeof val(q, 'verdict') === 'string' && val(q, 'verdict').length > 0 && typeof val(q, 'pValue') === 'number' && val(q, 'pValue') > 0 && val(q, 'pValue') < 1, String(val(q, 'verdict')) + ' p=' + String(val(q, 'pValue')))
    const s = await sob({ samples: 8, dimension: 2 })
    assert('不带 op 保留原 Sobol 序列行为（星差 0.125）', s.ok === true && near(val(s, 'numeric'), 0.125, 1e-9), String(val(s, 'numeric')))
    const bad = await sob({ op: 'nope' })
    assert('sobol 未知 op 拒绝', bad.ok === false && errType(bad) === 'unknown_subcommand', errType(bad))
  }

  console.log('-- 6. 实验设计 --')
  {
    const full = await doe({ op: 'full', factors: 2 })
    assert('全因子 2x2 得 4 次运行', full.ok === true && Array.isArray(val(full, 'design')) && val(full, 'design').length === 4, String(val(full, 'design') ? val(full, 'design').length : 'null'))
    const frac = await doe({ op: 'fraction', factors: 4, fraction: 8 })
    assert('2^4 分数因子分辨度 III', frac.ok === true && val(frac, 'resolution') === 3, String(val(frac, 'resolution')))
    assert('分辨度 III 必须报出混杂', Array.isArray(val(frac, 'confounded')) && val(frac, 'confounded').length > 0, String(JSON.stringify(val(frac, 'confounded'))))
    const rsm = await doe({ op: 'rsm', factors: 2 })
    assert('中心复合设计轴点 α=√2', rsm.ok === true && near(val(rsm, 'alpha'), Math.SQRT2, 1e-9), String(val(rsm, 'alpha')))
    assert('2 因子 RSM 共 9 次运行（4 因子点+4 轴点+1 中心）', Array.isArray(val(rsm, 'design')) && val(rsm, 'design').length === 9, String(val(rsm, 'design') ? val(rsm, 'design').length : 'null'))
    const dopt = await doe({ op: 'doptimal', points: [[-1, -1], [-1, 1], [1, -1], [1, 1], [1, 0], [0, 1], [0, 0], [-1, 0]], runs: 5 })
    assert('D-最优设计行列式为正', dopt.ok === true && val(dopt, 'logDet') > 0, String(val(dopt, 'logDet')))
    assert('D-最优选出 5 个运行点', Array.isArray(val(dopt, 'selected')) && val(dopt, 'selected').length === 5, String(val(dopt, 'selected') ? val(dopt, 'selected').length : 'null'))
    const blk = await doe({ op: 'blocking', factors: 2, blocks: 2 })
    assert('2 因子分 2 区组，每块 2 次', blk.ok === true && Array.isArray(val(blk, 'blockSizes')) && val(blk, 'blockSizes').join(',') === '2,2', String(JSON.stringify(val(blk, 'blockSizes'))))
    const ana = await doe({ op: 'analysis', points: [[-1, -1], [-1, 1], [1, -1], [1, 1]], values: [1, 5, 3, 9] })
    const mains = Array.isArray(val(ana, 'mainEffects')) ? [...val(ana, 'mainEffects')].map(Math.abs).sort((a, b) => b - a) : []
    assert('析因主效应绝对值是 5 与 3', near(mains[0], 5, 1e-9) && near(mains[1], 3, 1e-9), JSON.stringify(val(ana, 'mainEffects')))
    assert('析因交互效应 1', Array.isArray(val(ana, 'interactions')) && val(ana, 'interactions').length === 1 && near(val(ana, 'interactions')[0].effect, 1, 1e-9), JSON.stringify(val(ana, 'interactions')))
    const bad = await doe({ op: 'nope' })
    assert('doe 未知 op 拒绝', bad.ok === false && errType(bad) === 'unknown_subcommand', errType(bad))
  }
} finally {
  console.log('')
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  - ' + f) }
  process.exit(fails.length ? 1 : 0)
}