/** P1 性能优化守护：内核四类重计算输入「规模提示」+ 提示不阻断计算。
 *
 * 端到端走 tool.execute，验证 dispatch 把内核 notice 透传到最终结果；
 * kriging/mcmc 的提示判据是纯参数比较，用源码静态断言守护
 * （避免 2000 点求逆 / 百万步真跑拖慢整套）。
 * 无 Python 时整组跳过并输出「通过 0，失败 0」。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核测试跳过')
  console.log('通过 0，失败 0')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-perf-budget-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool
const k = (capability, args) => tool.execute({ operation: 'kernel', capability, ...args }, {})
const noteOf = (r) => String(r && r.notice ? r.notice : '') + ' ' + String(r && r.value && r.value.notice ? r.value.notice : '')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

try {
  // ---- 静态：规模常量与判据存在（守护 kriging/mcmc 等不适合端到端真跑的判据）----
  const src = readFileSync(join(root, 'kernel', 'localmath_kernel.py'), 'utf8')
  assert('源码定义 _KERNEL_SIZE_LIMITS', /_KERNEL_SIZE_LIMITS\s*=/.test(src))
  assert('linalg 阈值 = 500', /"linalg_square"\s*:\s*500/.test(src))
  assert('fft 阈值 = 1<<20 或 1048576', /"fft_points"\s*:\s*1\s*<<\s*20/.test(src))
  assert('mcmc 阈值 = 1000000', /"mcmc_samples"\s*:\s*1000000/.test(src))
  assert('kriging 阈值 = 2000', /"kriging_points"\s*:\s*2000/.test(src))
  assert('_budget_notice 覆盖四类能力', /capability == "linalg"/.test(src) && /capability == "fft"/.test(src) && /capability == "mcmc"/.test(src) && /capability == "kriging"/.test(src))
  assert('_budget_notice 有调用点', /_budget_notice\(capability/.test(src))

  // ---- 端到端：linalg 放行 vs 提示 ----
  const small = await k('linalg', { op: 'det', matrix: [[1, 2], [3, 4]] })
  assert('linalg 2×2 det 正常求解（= -2）', small.ok === true && /-2/.test(String(small.result)), String(small.result))
  assert('linalg 小矩阵无规模提示（放行）', !/O\(n³\)/.test(noteOf(small)), noteOf(small))
  const bigMat = Array.from({ length: 501 }, (_, i) => Array.from({ length: 501 }, (_, j) => (i === j ? 1 : 0)))
  const big = await k('linalg', { op: 'norm', matrix: bigMat })
  assert('linalg 501×501 norm 仍计算（提示不阻断）', big.ok === true && !!big.value, String(big.result))
  assert('linalg 501×501 触发规模提示', /较大/.test(noteOf(big)) && /501×501|O\(n³\)/.test(noteOf(big)), noteOf(big))

  // ---- 端到端：fft 放行 vs 提示 ----
  const smallFft = await k('fft', { data: [1, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0] })
  assert('fft 16 点正常', smallFft.ok === true, String(smallFft.result))
  assert('fft 小输入无规模提示（放行）', !/FFT 输入/.test(noteOf(smallFft)), noteOf(smallFft))
  const bigFftData = new Array((1 << 20) + 1).fill(0); bigFftData[0] = 1
  const bigFft = await k('fft', { data: bigFftData })
  assert('fft 超限仍计算（提示不阻断）', bigFft.ok === true && !!bigFft.value, String(bigFft.result).slice(0, 80))
  assert('fft 超 1048576 点触发规模提示', /1048576/.test(noteOf(bigFft)), noteOf(bigFft))
} catch (e) {
  fails.push('异常：' + (e && e.message ? e.message : String(e))); console.log('  FAIL 异常：' + (e && e.message ? e.message : String(e)))
} finally {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('   - ' + f); process.exit(1) }
  process.exit(0)
}
