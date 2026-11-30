/**
 * r145 —— W19：其余小项（misc 区间/进制/舍入，fuzzy 关系与粗糙集，causal 潜在结果/DAG/倾向得分/断点/反驳，fractal Hausdorff/IFS/L 系统）。
 *
 * 全部走 tool.execute 端到端。锚点取独立口径：区间乘法端点积、Cantor 集 ln2/ln3=0.63093、
 * 方程 x^d+(x^2)^d=1 的解 0.69424、ATE 的手算均值差、断点两侧斜率均为 2 而截距差 3、
 * Hamming 无关的置换反驳 p 值落在 [0,1]、L 系统 F+F--F+F 两次迭代 16 个 F 共 36 字符。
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

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w19-'))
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
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol
const arr = (x) => (Array.isArray(x) ? x : [])
const eqArr = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const kernel = (capability, extra) => Object.assign({ operation: 'kernel', capability }, extra)

try {
  console.log('-- 1. misc：区间算术 --')
  const mul = await run(kernel('misc', { op: 'interval', method: 'mul', intervalA: [1, 2], intervalB: [3, 4] }))
  assert('区间 [1,2]*[3,4] 可算', mul.ok === true, JSON.stringify(mul.error))
  assert('下界 3、上界 8', val(mul, 'lower') === 3 && val(mul, 'upper') === 8, val(mul, 'lower') + '/' + val(mul, 'upper'))
  assert('结果数组 [3,8]', eqArr(val(mul, 'result'), [3, 8]), JSON.stringify(val(mul, 'result')))
  assert('回显运算名 mul', val(mul, 'method') === 'mul', val(mul, 'method'))
  const add = await run(kernel('misc', { op: 'interval', method: 'add', intervalA: [1, 2], intervalB: [3, 4] }))
  assert('[1,2]+[3,4]=[4,6]', eqArr(val(add, 'result'), [4, 6]), JSON.stringify(val(add, 'result')))
  const sub = await run(kernel('misc', { op: 'interval', method: 'sub', intervalA: [1, 4], intervalB: [2, 3] }))
  assert('[1,4]-[2,3]=[-2,2]', eqArr(val(sub, 'result'), [-2, 2]), JSON.stringify(val(sub, 'result')))
  const div = await run(kernel('misc', { op: 'interval', method: 'div', intervalA: [2, 4], intervalB: [1, 2] }))
  assert('[2,4]/[1,2]=[1,4]', eqArr(val(div, 'result'), [1, 4]), JSON.stringify(val(div, 'result')))
  const pw = await run(kernel('misc', { op: 'interval', method: 'pow', intervalA: [-3, 2], n: 2 }))
  assert('[-3,2]^2=[0,9]（跨 0 的偶次幂补 0）', eqArr(val(pw, 'result'), [0, 9]), JSON.stringify(val(pw, 'result')))
  const div0 = await run(kernel('misc', { op: 'interval', method: 'div', intervalA: [1, 2], intervalB: [0, 1] }))
  assert('除数区间含 0 → no_solution', div0.ok === false && errType(div0) === 'no_solution', errType(div0))
  const badMethod = await run(kernel('misc', { op: 'interval', method: 'zzz', intervalA: [1, 2], intervalB: [3, 4] }))
  assert('未知区间运算 → unknown_subcommand', badMethod.ok === false && errType(badMethod) === 'unknown_subcommand', errType(badMethod))

  console.log('-- 2. misc：进制转换与舍入 --')
  const hex = await run(kernel('misc', { op: 'base', valueText: '255', fromBase: 10, toBase: 16 }))
  assert('255 十进制 → ff 十六进制', val(hex, 'converted') === 'ff', val(hex, 'converted'))
  assert('十进制值回填 255', val(hex, 'decimal') === 255, val(hex, 'decimal'))
  const bin = await run(kernel('misc', { op: 'base', valueText: '1010', fromBase: 2, toBase: 10 }))
  assert('1010 二进制 → 10', val(bin, 'converted') === '10', val(bin, 'converted'))
  const neg = await run(kernel('misc', { op: 'base', valueText: '-10', fromBase: 10, toBase: 2 }))
  assert('-10 → -1010（保留符号）', val(neg, 'converted') === '-1010', val(neg, 'converted'))
  const frac = await run(kernel('misc', { op: 'base', valueText: '1.5', fromBase: 10, toBase: 2 }))
  assert('1.5 → 1.1（小数位）', val(frac, 'converted') === '1.1', val(frac, 'converted'))
  const badBase = await run(kernel('misc', { op: 'base', valueText: 'zz', fromBase: 10, toBase: 2 }))
  assert('非法数字 → no_solution', badBase.ok === false && errType(badBase) === 'no_solution', errType(badBase))
  const r25 = await run(kernel('misc', { op: 'round', valueText: '2.5', digits: 0, roundMode: 'half_even' }))
  assert('2.5 半偶舍入 = 2', val(r25, 'rounded') === '2', val(r25, 'rounded'))
  const r25u = await run(kernel('misc', { op: 'round', valueText: '2.5', digits: 0, roundMode: 'half_up' }))
  assert('2.5 四舍五入 = 3（对照：规则不同结果不同）', val(r25u, 'rounded') === '3', val(r25u, 'rounded'))
  const rfloor = await run(kernel('misc', { op: 'round', valueText: '-2.5', digits: 0, roundMode: 'floor' }))
  assert('-2.5 向下取整 = -3', val(rfloor, 'rounded') === '-3', val(rfloor, 'rounded'))
  const r2 = await run(kernel('misc', { op: 'round', valueText: '1.2345', digits: 2, roundMode: 'half_even' }))
  assert('1.2345 保留 2 位 = 1.23', val(r2, 'rounded') === '1.23', val(r2, 'rounded'))
  const rneg = await run(kernel('misc', { op: 'round', valueText: '1234', digits: -2, roundMode: 'half_up' }))
  assert('1234 保留到百位 = 1200', val(rneg, 'rounded') === '1200', val(rneg, 'rounded'))
  const miscBad = await run(kernel('misc', { op: 'zzz' }))
  assert('misc 未知 op → unknown_subcommand', miscBad.ok === false && errType(miscBad) === 'unknown_subcommand', errType(miscBad))

  console.log('-- 3. fuzzy：模糊关系与粗糙集 --')
  const rel = await run(kernel('fuzzy', { op: 'relation', relationA: [[0.5, 0.2], [0.1, 0.9]], relationB: [[1, 0.3], [0.4, 1]] }))
  assert('max-min 合成可算', rel.ok === true, JSON.stringify(rel.error))
  assert('合成结果 [[0.5,0.3],[0.4,0.9]]（手算 max(min)）', eqArr(val(rel, 'result'), [[0.5, 0.3], [0.4, 0.9]]), JSON.stringify(val(rel, 'result')))
  assert('合成尺寸 [2,2]', eqArr(val(rel, 'composedSize'), [2, 2]), JSON.stringify(val(rel, 'composedSize')))
  const inf = await run(kernel('fuzzy', { op: 'inference', ruleStrengths: [0.8, 0.4], ruleCenters: [2, 8] }))
  assert('Mamdani 重心 = (0.8*2+0.4*8)/1.2 = 4', near(val(inf, 'centroid'), 4, 1e-9), val(inf, 'centroid'))
  assert('推理回显触发强度', eqArr(val(inf, 'firingStrengths'), [0.8, 0.4]), JSON.stringify(val(inf, 'firingStrengths')))
  const inf0 = await run(kernel('fuzzy', { op: 'inference', ruleStrengths: [0, 0], ruleCenters: [1, 2] }))
  assert('触发强度全 0 → no_solution（不硬给重心）', inf0.ok === false && errType(inf0) === 'no_solution', errType(inf0))
  const ra1 = await run(kernel('fuzzy', { op: 'rough_approx', equivalence: [0, 0, 1, 1, 2], targetSet: [0, 1] }))
  assert('目标集是等价类并 → 近似精度 1', near(val(ra1, 'accuracy'), 1, 1e-12), val(ra1, 'accuracy'))
  assert('下近似 [0,1]、上近似 [0,1]', eqArr(val(ra1, 'lower'), [0, 1]) && eqArr(val(ra1, 'upper'), [0, 1]), JSON.stringify([val(ra1, 'lower'), val(ra1, 'upper')]))
  assert('边界域为空', eqArr(val(ra1, 'boundary'), []), JSON.stringify(val(ra1, 'boundary')))
  const ra2 = await run(kernel('fuzzy', { op: 'rough_approx', equivalence: [0, 0, 1, 1, 2], targetSet: [0, 2] }))
  assert('目标集跨等价类 → 精度 0', near(val(ra2, 'accuracy'), 0, 1e-12), val(ra2, 'accuracy'))
  assert('边界域 4 个对象', arr(val(ra2, 'boundary')).length === 4, JSON.stringify(val(ra2, 'boundary')))
  const rd = await run(kernel('fuzzy', { op: 'rough_reduct', decisionTable: [[1, 1, 0], [1, 1, 0], [2, 1, 1], [2, 2, 1]] }))
  assert('约简 = [0]（第一列即可分）', eqArr(val(rd, 'reduct'), [0]), JSON.stringify(val(rd, 'reduct')))
  assert('正域覆盖 4 个对象、依赖度 1', arr(val(rd, 'positiveRegion')).length === 4 && near(val(rd, 'dependency'), 1, 1e-12), JSON.stringify(val(rd, 'positiveRegion')) + '/' + val(rd, 'dependency'))
  const unionReg = await run(kernel('fuzzy', { op: 'union', a: [0.6, 0.2], b: [0.3, 0.8] }))
  assert('并集回归 [0.6,0.8]', eqArr(val(unionReg, 'result'), [0.6, 0.8]), JSON.stringify(val(unionReg, 'result')))
  const fuzzyBad = await run(kernel('fuzzy', { op: 'zzz' }))
  assert('fuzzy 未知 op → unknown_subcommand', fuzzyBad.ok === false && errType(fuzzyBad) === 'unknown_subcommand', errType(fuzzyBad))

  console.log('-- 4. causal：潜在结果 / DAG / 倾向得分 / 断点 / 反驳 --')
  const pot = await run(kernel('causal', { op: 'potential', outcomes: [[1, 5], [1, 7], [0, 3], [0, 1]] }))
  assert('处理组均值 6、对照组均值 2', val(pot, 'meanTreated') === 6 && val(pot, 'meanControl') === 2, val(pot, 'meanTreated') + '/' + val(pot, 'meanControl'))
  assert('ATE = 6-2 = 4', val(pot, 'ate') === 4, val(pot, 'ate'))
  const dag = await run(kernel('causal', { op: 'dag', edges: [{ from: 'X', to: 'T' }, { from: 'T', to: 'Y' }, { from: 'X', to: 'Y' }], treatment: 'T', outcome: 'Y' }))
  assert('混杂图有 1 条后门路径', dag.ok === true && near(val(dag, 'numeric'), 1, 1e-12), JSON.stringify(dag.error || val(dag, 'numeric')))
  assert('后门路径为 [T,X,Y]', eqArr(val(dag, 'backdoorPaths'), [['T', 'X', 'Y']]), JSON.stringify(val(dag, 'backdoorPaths')))
  assert('调整集 = [X]（路径第二个结点）', eqArr(val(dag, 'adjustmentSet'), ['X']), JSON.stringify(val(dag, 'adjustmentSet')))
  assert('图可识别', val(dag, 'identifiable') === true, val(dag, 'identifiable'))
  const dag2 = await run(kernel('causal', { op: 'dag', edges: [{ from: 'T', to: 'Y' }], treatment: 'T', outcome: 'Y' }))
  assert('无混杂 → 0 条后门路径、调整集空', near(val(dag2, 'numeric'), 0, 1e-12) && eqArr(val(dag2, 'adjustmentSet'), []), JSON.stringify(val(dag2, 'backdoorPaths')))
  const ps = await run(kernel('causal', { op: 'pscore', covariates: [[0], [1], [2], [3], [4], [5]], treatmentBinary: [0, 0, 1, 0, 1, 1], outcomes: [1, 2, 4, 3, 6, 7] }))
  assert('倾向得分 1:1 匹配 3 对', val(ps, 'matchedPairs') === 3, val(ps, 'matchedPairs'))
  assert('ATT = 11/3（配对差 2,1,8 取均值）', near(val(ps, 'att'), 11 / 3, 1e-9), val(ps, 'att'))
  assert('匹配对 [[2,1],[4,3],[5,0]]', eqArr(val(ps, 'pairs'), [[2, 1], [4, 3], [5, 0]]), JSON.stringify(val(ps, 'pairs')))
  const rdd = await run(kernel('causal', { op: 'rdd', runningX: [-2, -1.5, -1, -0.5, 0.5, 1, 1.5, 2], runningY: [-4, -3, -2, -1, 4, 5, 6, 7], cutoff: 0, bandwidth: 3 }))
  assert('断点跳跃 = 3（右截距 3 − 左截距 0）', near(val(rdd, 'jump'), 3, 1e-9), val(rdd, 'jump'))
  assert('两侧斜率均为 2', near(val(rdd, 'leftSlope'), 2, 1e-9) && near(val(rdd, 'rightSlope'), 2, 1e-9), val(rdd, 'leftSlope') + '/' + val(rdd, 'rightSlope'))
  assert('两侧各 4 个观测', val(rdd, 'nLeft') === 4 && val(rdd, 'nRight') === 4, val(rdd, 'nLeft') + '/' + val(rdd, 'nRight'))
  const rf = await run(kernel('causal', { op: 'refute', treated: [5, 6, 7, 8], control: [1, 2, 3, 4], refutations: 500, seed: 7 }))
  assert('安慰剂反驳可算、原效应 4', rf.ok === true && near(val(rf, 'effect'), 4, 1e-12), JSON.stringify(rf.error || val(rf, 'effect')))
  assert('p 值 0.034（500 次置换）', near(val(rf, 'pValue'), 0.034, 1e-9), val(rf, 'pValue'))
  assert('置换次数回显 500', val(rf, 'refutations') === 500, val(rf, 'refutations'))
  const didReg = await run(kernel('causal', { op: 'did', treated: [10, 12], control: [8, 9], post: [15, 10] }))
  assert('DID 回归 2.5', near(val(didReg, 'numeric'), 2.5, 1e-12), val(didReg, 'numeric'))
  const causalBad = await run(kernel('causal', { op: 'zzz' }))
  assert('causal 未知 op → unknown_subcommand', causalBad.ok === false && errType(causalBad) === 'unknown_subcommand', errType(causalBad))

  console.log('-- 5. fractal：Hausdorff / IFS / L 系统 --')
  const hd = await run(kernel('fractal', { op: 'hausdorff', ratios: [1 / 3, 1 / 3] }))
  assert('Cantor 集维数 = ln2/ln3 = 0.63093', near(val(hd, 'dimension'), Math.log(2) / Math.log(3), 1e-9), val(hd, 'dimension'))
  assert('相似比方程残差 ≈ 0', Math.abs(val(hd, 'residual')) < 1e-9, val(hd, 'residual'))
  const hd2 = await run(kernel('fractal', { op: 'hausdorff', ratios: [0.5, 0.25] }))
  assert('0.5^d+0.25^d=1 的根 0.694242', near(val(hd2, 'dimension'), 0.694241913630617, 1e-9), val(hd2, 'dimension'))
  const ifs = await run(kernel('fractal', { op: 'ifs', transforms: [{ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 }, { a: 0.5, b: 0, c: 0, d: 0.5, e: 0.5, f: 0 }], iterations: 3000, seed: 1 }))
  assert('IFS 可迭代（2 个 0.5 收缩变换）', ifs.ok === true, JSON.stringify(ifs.error))
  assert('IFS 盒维数估计 0.9126', near(val(ifs, 'boxDimension'), 0.9126, 1e-4), val(ifs, 'boxDimension'))
  assert('IFS 返回采样点', arr(val(ifs, 'sample')).length > 0, arr(val(ifs, 'sample')).length)
  const ls = await run(kernel('fractal', { op: 'lsystem', axiom: 'F', rules: { F: 'F+F--F+F' }, iterations: 2 }))
  assert('L 系统 2 次迭代长度 36', val(ls, 'fullLength') === 36, val(ls, 'fullLength'))
  assert('F 出现 16 次、+/- 各 10 次', val(ls, 'symbolCounts') && val(ls, 'symbolCounts').F === 16 && val(ls, 'symbolCounts')['+'] === 10 && val(ls, 'symbolCounts')['-'] === 10, JSON.stringify(val(ls, 'symbolCounts')))
  assert('迭代串为 F+F--F+F+F+F--F+F--F+F--F+F+F+F--F+F', val(ls, 'result') === 'F+F--F+F+F+F--F+F--F+F--F+F+F+F--F+F', String(val(ls, 'result')).slice(0, 40))
  const ls12 = await run(kernel('fractal', { op: 'lsystem', axiom: 'F', rules: { F: 'FF' }, iterations: 12 }))
  assert('12 次迭代 = 2^12 = 4096 字符', val(ls12, 'fullLength') === 4096, val(ls12, 'fullLength'))
  assert('超长结果标记 truncated', val(ls12, 'truncated') === true, val(ls12, 'truncated'))
  const boxReg = await run(kernel('fractal', { op: 'box_counting', points: [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]], sizes: [0.5, 0.25] }))
  // 5 点属样本不足的接口回归（真实维数锚点见 r114 的直线 1.0 / 平面 2.0）：
  // 边界点夹到末箱后 counts=[4,5]，两点拟合给出 log(5/4)/log(2)。
  assert('盒计数回归：counts [4,5]（边界夹紧）', eqArr(val(boxReg, 'counts'), [4, 5]), JSON.stringify(val(boxReg, 'counts')))
  assert('盒计数回归：boxes [2,4]', eqArr(val(boxReg, 'boxes'), [2, 4]), JSON.stringify(val(boxReg, 'boxes')))
  assert('盒计数回归：维数 = log(5/4)/log2', near(val(boxReg, 'dimension'), Math.log(1.25) / Math.LN2, 1e-9), val(boxReg, 'dimension'))
  const fractalBad = await run(kernel('fractal', { op: 'zzz' }))
  assert('fractal 未知 op → unknown_subcommand', fractalBad.ok === false && errType(fractalBad) === 'unknown_subcommand', errType(fractalBad))

  console.log('-- 6. 能力清单 --')
  const capBody = await run({ operation: 'kernel', capability: 'capabilities' })
  const capNames = Object.keys((capBody.value && capBody.value.capabilities) || {})
  assert('能力清单含 misc（73 项）', capNames.includes('misc') && capNames.length >= 73, capNames.length)
} catch (error) {
  fails.push('执行抛错：' + (error && error.stack ? error.stack.split('\n')[0] : String(error)))
}

console.log(' [r145] 通过 ' + passes.length + '，失败 ' + fails.length)
if (fails.length) {
  for (const f of fails) console.log('   FAIL ' + f)
  process.exit(1)
}
process.exit(0)
