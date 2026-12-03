import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_LOG = 'off'
const root = 'D:/0cengxu/5/dsh-math-calculator'
const home = 'D:/0cengxu/5/.scratch/tmp/home-perf-' + Date.now()
mkdirSync(home, { recursive: true })
process.env.DSH_MATH_CALC_HOME = home
const hasPython = spawnSync('python', ['--version']).status === 0

await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const { kernelScaleNotice } = await import(pathToFileURL(join(root, 'lib/dispatch.js')).href)
const run = (args) => tool.execute(args, {})

let pass = 0, fail = 0
const check = (name, cond, detail) => { if (cond) pass++; else { fail++; console.log('FAIL: ' + name + ' :: ' + String(detail ?? '')) } }
const zero = (n) => Array.from({ length: n }, () => new Array(n).fill(0))
const eye = (n) => { const m = zero(n); for (let i = 0; i < n; i++) m[i][i] = 1; return m }
const diag = (arr) => { const n = arr.length; const m = zero(n); for (let i = 0; i < n; i++) m[i][i] = arr[i]; return m }
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b))

// 1. kernelScaleNotice 四分支（成对：超限有提示 / 未超无提示）
check('linalg 501 阶有提示', kernelScaleNotice('linalg', { matrix: zero(501) }).includes('规模提示'), '')
check('linalg 500 阶无提示', kernelScaleNotice('linalg', { matrix: zero(500) }) === '', kernelScaleNotice('linalg', { matrix: zero(500) }))
check('fft >2^20 有提示', kernelScaleNotice('fft', { data: new Array(1048577).fill(0) }).includes('fft'), '')
check('fft 2^20 无提示', kernelScaleNotice('fft', { data: new Array(1048576).fill(0) }) === '', '')
check('kriging 2001 有提示', kernelScaleNotice('kriging', { samplePoints: new Array(2001).fill([0,0,0]) }).includes('kriging'), '')
check('kriging 2000 无提示', kernelScaleNotice('kriging', { samplePoints: new Array(2000).fill([0,0,0]) }) === '', '')
check('mcmc 1000001 有提示', kernelScaleNotice('mcmc', { particles: 1000001 }).includes('mcmc'), '')
check('mcmc 1000000 无提示', kernelScaleNotice('mcmc', { particles: 1000000 }) === '', '')
check('无关能力无提示', kernelScaleNotice('integrate', { expr: 'x' }) === '', '')

// 2. 端到端 linalg 大矩阵提示（需 python，否则跳过不伪造）
if (hasPython) {
  const big = await run({ operation: 'kernel', capability: 'linalg', op: 'det', matrix: eye(501) })
  check('linalg 501 阶 det 有规模提示', typeof big.notice === 'string' && big.notice.includes('规模提示'), JSON.stringify(big.notice ?? null).slice(0, 120))
  check('linalg 501 阶 det = 1', near(Number(big.value?.numeric), 1, 1e-6), String(big.value?.numeric))
  const small = await run({ operation: 'kernel', capability: 'linalg', op: 'det', matrix: [[1,2],[3,4]] })
  check('linalg 小矩阵无规模提示', !(typeof small.notice === 'string' && small.notice.includes('规模提示')), JSON.stringify(small.notice ?? null).slice(0, 120))
} else { console.log('SKIP: 无 python，端到端规模闸跳过') }

// 3. 大矩阵求逆走双精度（>8 阶）
const m12 = diag(Array.from({ length: 12 }, (_, i) => i + 2))
const inv12 = await run({ operation: 'matrix', matrix: m12 })
check('12 阶求逆值正确', near(Number(inv12.value?.inverse?.[0]?.[0]), 0.5, 1e-9), String(inv12.value?.inverse?.[0]?.[0]))
check('12 阶求逆带双精度提示', typeof inv12.notice === 'string' && inv12.notice.includes('双精度'), JSON.stringify(inv12.notice ?? null).slice(0, 150))
const m8 = diag(Array.from({ length: 8 }, (_, i) => i + 2))
const inv8 = await run({ operation: 'matrix', matrix: m8 })
check('8 阶求逆无精度提示', !(typeof inv8.notice === 'string' && inv8.notice.includes('双精度')), JSON.stringify(inv8.notice ?? null).slice(0, 120))

// 4. hosvd 与 tucker 等价（需 python）
if (hasPython) {
  const tensor = [[[1,2],[3,4]],[[5,6],[7,8]]]
  const h = await run({ operation: 'kernel', capability: 'decomp', op: 'hosvd', tensor })
  const t = await run({ operation: 'kernel', capability: 'decomp', op: 'tucker', tensor })
  check('hosvd 可执行', h.ok !== false && h.value != null, JSON.stringify(h).slice(0, 150))
  check('hosvd 与 tucker 结果一致', JSON.stringify(h.value) === JSON.stringify(t.value), '')
} else { console.log('SKIP: 无 python，hosvd 跳过') }

// 5. 静态：内核错误提示列出 hosvd
const ksrc = readFileSync(join(root, 'kernel/localmath_kernel.py'), 'utf8')
check('内核错误提示列出 hosvd', ksrc.includes('tucker/hosvd/rank'), '')

console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(0)
