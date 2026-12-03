// r177-kernel-ops.mjs — Python 内核 op 级子命令手算锚点守护
// 覆盖 test-v3 尚未显式守护的 30 个 (capability, op) 组合，每条尽量成对：
//   正常输入 → 精确/可手算锚点；缺参或非法输入 → 应报错。
// 调用形态：mathExecuteTool.execute({ operation:'kernel', capability, op, ...args }, {})
// 无 python 时相关用例记为「跳过（内核不可用）」，绝不伪造通过。
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// 本沙箱 os.tmpdir() 返回畸形值，固定到仓库外 scratch 目录
const tmpHome = join('D:/0cengxu/5/.scratch/tmp', 'home-r177-' + Date.now())
mkdirSync(tmpHome, { recursive: true })
process.env.DSH_MATH_CALC_HOME = tmpHome

const pyProbe = spawnSync(process.env.LOCALMATH_PYTHON ?? 'python', ['--version'])
const hasPython = pyProbe.status === 0

await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib', 'tool.js')).href)

let pass = 0
let fail = 0
let skip = 0
const fails = []
function ok() { pass += 1 }
function bad(name, msg) { fail += 1; fails.push('FAIL  ' + name + ' :: ' + msg) }
function skipCase() { skip += 1 }

const K = (capability, extra) => Object.assign({ operation: 'kernel', capability }, extra)
const run = (args) => tool.execute(args, {})

function isUnavailable(r) {
  if (!r || r.ok !== false || !r.error) return false
  const t = String(r.error.type || '') + ' ' + String(r.error.message || '')
  return /unavailable|not available|未安装|不可用/i.test(t)
}
function near(a, b, eps) {
  eps = eps == null ? 1e-6 : eps
  return typeof a === 'number' && isFinite(a) && Math.abs(a - b) <= eps
}
function arrNear(a, b, eps) {
  eps = eps == null ? 1e-6 : eps
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (typeof a[i] !== 'number' || Math.abs(a[i] - b[i]) > eps) return false
  }
  return true
}
function must(cond, msg) { if (!cond) throw new Error(msg) }

async function check(name, args, verify) {
  let r
  try { r = await run(args) } catch (e) { bad(name, 'THROW ' + (e && e.message)); return }
  if (!hasPython || isUnavailable(r)) { skipCase(); return }
  if (!r || r.ok !== true) { bad(name, 'ok!=true ' + (r && r.error ? r.error.message : 'no result')); return }
  const v = (r.value && typeof r.value === 'object') ? r.value : {}
  try { verify(v, r); ok() } catch (e) { bad(name, e.message) }
}
async function expectError(name, args) {
  let r
  try { r = await run(args) } catch (e) { bad(name, 'THROW ' + (e && e.message)); return }
  if (!hasPython || isUnavailable(r)) { skipCase(); return }
  if (r && r.ok === true) { bad(name, '期望报错但 ok=true'); return }
  if (!r || !r.error || typeof r.error.message !== 'string' || !r.error.message.trim()) {
    bad(name, '缺少 error.message'); return
  }
  ok()
}

// ---------------------------------------------------------------- linalg
await check('linalg.svd 首奇异值', K('linalg', { op: 'svd', matrix: [[3, 0], [0, 2]] }), (v) => {
  must(near(v.numeric, 3, 1e-9), 'numeric 应≈3，实际 ' + v.numeric)
  must(typeof v.value === 'string' && v.value.indexOf(',') >= 0 && v.value.indexOf('2.99') >= 0 && v.value.indexOf('2.000') >= 0, 'value 应为两个奇异值(3,2)的近似串，实际 ' + v.value)
})
await expectError('linalg.svd 缺 matrix 应报错', K('linalg', { op: 'svd' }))

await check('linalg.norm Frobenius', K('linalg', { op: 'norm', matrix: [[3, 0], [0, 4]] }), (v) => {
  must(near(v.numeric, 5, 1e-9), 'Frobenius 范数应=5，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- stats
await check('stats.ttest_ind 同分布 p=1', K('stats', { op: 'ttest_ind', data: [1, 2, 3, 4, 5], dataY: [1, 2, 3, 4, 5] }), (v) => {
  must(near(v.numeric, 1, 1e-9), 'p 应=1，实际 ' + v.numeric)
  must(typeof v.value === 'string' && v.value.indexOf('t=0') >= 0, 'value 应含 t=0')
})
await check('stats.pearsonr 完全正相关 r=1', K('stats', { op: 'pearsonr', data: [1, 2, 3, 4], dataY: [2, 4, 6, 8] }), (v) => {
  must(near(v.numeric, 1, 1e-9), 'r 应=1，实际 ' + v.numeric)
})
await check('stats.spearmanr 单调 r=1', K('stats', { op: 'spearmanr', data: [1, 2, 3, 4], dataY: [2, 4, 6, 8] }), (v) => {
  must(near(v.numeric, 1, 1e-9), 'r 应=1，实际 ' + v.numeric)
})
await check('stats.norm_ppf 0.975≈1.959964', K('stats', { op: 'norm_ppf', x: 0.975 }), (v) => {
  must(near(v.numeric, 1.959963984540054, 1e-9), 'ppf 应≈1.9599639845，实际 ' + v.numeric)
})
await expectError('stats.norm_ppf x=1.5 越界应报错', K('stats', { op: 'norm_ppf', x: 1.5 }))

// ---------------------------------------------------------------- number_theory
await check('number_theory.divisors 12', K('number_theory', { op: 'divisors', n: 12 }), (v) => {
  must(v.numeric === 6, '因子个数应=6，实际 ' + v.numeric)
  must(typeof v.value === 'string' && v.value.indexOf('1, 2, 3, 4, 6, 12') >= 0, 'value 应为 1, 2, 3, 4, 6, 12，实际 ' + v.value)
})
await check('number_theory.nextprime 10→11', K('number_theory', { op: 'nextprime', n: 10 }), (v) => {
  must(v.numeric === 11, '下一个素数应=11，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- special
await check('special.bessely J0(1)', K('special', { op: 'bessely', x: 1, n: 0 }), (v) => {
  must(near(v.numeric, 0.08825696421567696, 1e-11), 'J0(1) 应≈0.0882569642，实际 ' + v.numeric)
})
await check('special.erfc 0', K('special', { op: 'erfc', x: 0 }), (v) => {
  must(v.numeric === 1, 'erfc(0) 应=1，实际 ' + v.numeric)
})
await check('special.gamma 5', K('special', { op: 'gamma', x: 5 }), (v) => {
  must(near(v.numeric, 24, 1e-9), 'gamma(5) 应=24，实际 ' + v.numeric)
})
await check('special.digamma 1', K('special', { op: 'digamma', x: 1 }), (v) => {
  must(near(v.numeric, -0.5772156649015329, 1e-9), 'digamma(1) 应≈-0.5772156649（-γ），实际 ' + v.numeric)
})

// ---------------------------------------------------------------- combinatorics
await check('combinatorics.factorial 5', K('combinatorics', { op: 'factorial', n: 5 }), (v) => {
  must(v.numeric === 120, '5! 应=120，实际 ' + v.numeric)
})
await check('combinatorics.stirling1 4,2', K('combinatorics', { op: 'stirling1', n: 4, k: 2 }), (v) => {
  must(v.numeric === 11, '有符号第一类 stirling1(4,2) 应=11，实际 ' + v.numeric)
})
await check('combinatorics.partition 5', K('combinatorics', { op: 'partition', n: 5 }), (v) => {
  must(v.numeric === 7, 'p(5) 应=7，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- nonparam
await check('nonparam.kstest [0] 对正态 D=0.5', K('nonparam', { op: 'kstest', data: [0] }), (v) => {
  must(typeof v.value === 'string' && v.value.indexOf('D=0.5') >= 0, 'value 应含 D=0.5，实际 ' + v.value)
  must(near(v.numeric, 1, 1e-9), 'p（numeric）应=1，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- sysid
await check('sysid.arx 恢复 a=0.5,b=1', K('sysid', { op: 'arx', output: [1, 1.5, 1.75, 1.875, 1.9375, 1.96875, 1.984375, 1.9921875], input: [1, 1, 1, 1, 1, 1, 1, 1], order: 1 }), (v) => {
  must(v.coefficients && near(v.coefficients.a[0], 0.5, 1e-6), 'a 应≈0.5，实际 ' + (v.coefficients && v.coefficients.a && v.coefficients.a[0]))
  must(v.coefficients && near(v.coefficients.b[0], 1, 1e-6), 'b 应≈1，实际 ' + (v.coefficients && v.coefficients.b && v.coefficients.b[0]))
  must(near(v.numeric, 1, 1e-6), 'R² 应=1，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- fuzzy
await check('fuzzy.alpha_cut α=0.5 截集', K('fuzzy', { op: 'alpha_cut', a: [0.2, 0.5, 0.8, 1.0], alpha: 0.5 }), (v) => {
  must(JSON.stringify(v.result) === JSON.stringify([0, 1, 1, 1]), '截集应为 [0,1,1,1]，实际 ' + JSON.stringify(v.result))
  must(v.numeric === 3, 'count 应=3，实际 ' + v.numeric)
})
await expectError('fuzzy.alpha_cut α=2 越界应报错', K('fuzzy', { op: 'alpha_cut', a: [0.2, 0.5, 0.8, 1.0], alpha: 2 }))

// ---------------------------------------------------------------- survival
await check('survival.weibull 拟合', K('survival', { op: 'weibull', times: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }), (v) => {
  must(typeof v.shape === 'number' && v.shape > 0, 'shape 应>0，实际 ' + v.shape)
  must(typeof v.scale === 'number' && v.scale > 0, 'scale 应>0，实际 ' + v.scale)
  must(typeof v.mean === 'number' && v.mean > 0, 'mean 应>0，实际 ' + v.mean)
  must(near(v.numeric, v.shape, 1e-9), 'numeric 应等于 shape')
})
await expectError('survival.weibull 缺 times 应报错', K('survival', { op: 'weibull' }))

// ---------------------------------------------------------------- ml
await check('ml.logreg 线性可分准确率 1', K('ml', { op: 'logreg', design: [[1], [2], [3], [4]], labels: [0, 0, 1, 1] }), (v) => {
  must(near(v.numeric, 1, 1e-9), '准确率应=1，实际 ' + v.numeric)
  must(Array.isArray(v.coefficients) && v.coefficients.length === 1, '系数长度应为 1，实际 ' + JSON.stringify(v.coefficients))
})

// ---------------------------------------------------------------- actuarial
await check('actuarial.reserve qx=[0.1,0.1] V0=1.71', K('actuarial', { op: 'reserve', qx: [0.1, 0.1], rate: 0 }), (v) => {
  must(near(v.numeric, 1.71, 1e-9), 'V0 应=1.71，实际 ' + v.numeric)
  must(arrNear(v.reserves, [1.71, 0.81], 1e-9), 'reserves 应为 [1.71,0.81]，实际 ' + JSON.stringify(v.reserves))
})
await expectError('actuarial.reserve qx>1 越界应报错', K('actuarial', { op: 'reserve', qx: [1.2, 0.1] }))

// ---------------------------------------------------------------- crypto
await check('crypto.rsa 65^17 mod 3233', K('crypto', { op: 'rsa', m: 65, e: 17, n: 3233 }), (v) => {
  must(v.numeric === 2790, '65^17 mod 3233 应=2790，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- signalproc
const const32 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]
await check('signalproc.lowpass 常量信号 DC 保持', K('signalproc', { op: 'lowpass', signal: const32, cutoff: 0.3 }), (v) => {
  must(Array.isArray(v.filtered) && v.filtered.length === 32, 'filtered 长度应为 32，实际 ' + (v.filtered && v.filtered.length))
  let allOne = true
  for (let i = 0; i < v.filtered.length; i += 1) { if (!near(v.filtered[i], 1, 1e-6)) { allOne = false; break } }
  must(allOne, '常量信号低通输出应全≈1')
  must(near(v.numeric, 0, 1e-9), 'std 应≈0，实际 ' + v.numeric)
})
await expectError('signalproc.lowpass cutoff=1.5 越界应报错', K('signalproc', { op: 'lowpass', signal: const32, cutoff: 1.5 }))
await check('signalproc.moving_average 窗口3', K('signalproc', { op: 'moving_average', signal: [1, 2, 3, 4, 5], kernel: 3 }), (v) => {
  must(arrNear(v.smoothed, [1, 2, 3, 4, 3], 1e-6), 'smoothed 应为 [1,2,3,4,3]，实际 ' + JSON.stringify(v.smoothed))
  must(near(v.numeric, 2.6, 1e-9), '均值应=2.6，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- transform
await check('transform.ilaplace 1/s^2→t', K('transform', { op: 'ilaplace', expr: '1/s**2' }), (v) => {
  must(typeof v.transform === 'string' && v.transform.indexOf('t') >= 0 && v.transform.indexOf('Heaviside') >= 0, '逆拉氏应为 t*Heaviside(t)，实际 ' + v.transform)
})
await check('transform.ifourier 高斯自对偶', K('transform', { op: 'ifourier', expr: 'exp(-pi*s**2)' }), (v) => {
  must(typeof v.transform === 'string' && v.transform.indexOf('exp(-pi*t**2)') >= 0, '应含 exp(-pi*t**2)，实际 ' + v.transform)
})

// ---------------------------------------------------------------- wavelet
await check('wavelet.mexh 尖峰能量峰 scale=1', K('wavelet', { op: 'mexh', signal: [0, 0, 0, 0, 1, 0, 0, 0, 0], scales: [1, 2, 4] }), (v) => {
  must(v.basis === 'mexh', 'basis 应为 mexh，实际 ' + v.basis)
  must(near(v.numeric, 1, 1e-9), 'bestScale 应=1，实际 ' + v.numeric)
  must(Array.isArray(v.scalesDetail) && v.scalesDetail.length === 3, 'scalesDetail 应有 3 行')
})
await check('wavelet.dog 尖峰能量峰 scale=1', K('wavelet', { op: 'dog', signal: [0, 0, 0, 0, 1, 0, 0, 0, 0], scales: [1, 2, 4] }), (v) => {
  must(v.basis === 'dog', 'basis 应为 dog，实际 ' + v.basis)
  must(near(v.numeric, 1, 1e-9), 'bestScale 应=1，实际 ' + v.numeric)
})

// ---------------------------------------------------------------- plot
await check('plot.surface 2×2 网格', K('plot', { op: 'surface', matrix: [[0, 1], [2, 3]] }), (v) => {
  must(v.rows === 2 && v.cols === 2, 'rows/cols 应为 2/2，实际 ' + v.rows + '/' + v.cols)
  must(arrNear(v.zRange, [0, 3], 1e-9), 'zRange 应为 [0,3]，实际 ' + JSON.stringify(v.zRange))
  must(v.numeric === 3, 'z_hi 应=3，实际 ' + v.numeric)
  must(v.lineCount === 4, 'lineCount 应=4，实际 ' + v.lineCount)
  must(v.vertexCount === 4, 'vertexCount 应=4，实际 ' + v.vertexCount)
  must(typeof v.svg === 'string' && v.svg.indexOf('<svg') === 0, 'svg 应以 <svg 开头')
})
await expectError('plot.surface 单行 matrix 应报错', K('plot', { op: 'surface', matrix: [[0]] }))

// ---------------------------------------------------------------- summary
console.log('r177-kernel-ops: 通过 ' + pass + '，失败 ' + fail + (skip > 0 ? ('，跳过 ' + skip) : ''))
for (const line of fails) console.log(line)
if (!hasPython) console.log('提示：未检测到 python，内核 op 用例全部跳过（不计入通过）。')
else if (skip > 0) console.log('提示：' + skip + ' 项因内核不可用跳过，未计入通过。')
process.exit(0)
