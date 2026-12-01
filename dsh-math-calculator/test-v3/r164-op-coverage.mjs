/** 第十三批：16 个能力下 27 个 op 子命令的显式守护（能力级已全覆盖，这里补 op 粒度）。
 *
 * 全部走 tool.execute（验证接线与参数名）。锚点均为可手算 / 可解析的确定值。
 * 无 Python 时整组跳过并输出「通过 0，失败 0」。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) { console.log('  skip 本机无 Python，内核测试跳过'); console.log('通过 0，失败 0'); process.exit(0) }

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-opcov-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool
const k = (cap, args) => tool.execute({ operation: 'kernel', capability: cap, ...args }, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))
const near = (v, exp, tol) => Number.isFinite(v) && Math.abs(v - exp) <= tol

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

try {
  console.log('-- linalg --')
  {
    const svd = await k('linalg', { op: 'svd', matrix: [[3, 0], [0, 4]] })
    assert('linalg svd 奇异值 4,3', svd.ok === true && /4\.0, 3\.0/.test(text(svd)) && near(svd.value && svd.value.numeric, 4, 1e-9), text(svd))
    const nrm = await k('linalg', { op: 'norm', matrix: [[3, 0], [0, 4]] })
    assert('linalg norm Frobenius=5', nrm.ok === true && near(nrm.value && nrm.value.numeric, 5, 1e-9), text(nrm))
  }
  console.log('-- stats --')
  {
    const tt = await k('stats', { op: 'ttest_ind', data: [1, 2, 3, 4], dataY: [1, 2, 3, 4] })
    assert('stats ttest_ind 同组 t=0 p=1', tt.ok === true && /t=0 p=1/.test(text(tt)), text(tt))
    const pr = await k('stats', { op: 'pearsonr', data: [1, 2, 3], dataY: [2, 4, 6] })
    assert('stats pearsonr r=1', pr.ok === true && near(pr.value && pr.value.numeric, 1, 1e-6), text(pr))
    const sp = await k('stats', { op: 'spearmanr', data: [1, 2, 3], dataY: [1, 4, 9] })
    assert('stats spearmanr ρ=1（单调非线性）', sp.ok === true && near(sp.value && sp.value.numeric, 1, 1e-9), text(sp))
    const ppf = await k('stats', { op: 'norm_ppf', x: 0.975 })
    assert('stats norm_ppf(0.975)=1.95996', ppf.ok === true && near(ppf.value && ppf.value.numeric, 1.959963984540054, 1e-9), text(ppf))
  }
  console.log('-- number_theory --')
  {
    const dv = await k('number_theory', { op: 'divisors', n: 12 })
    assert('number_theory divisors(12)=6 个', dv.ok === true && /1, 2, 3, 4, 6, 12/.test(text(dv)) && dv.value && dv.value.count === 6, text(dv))
    const np = await k('number_theory', { op: 'nextprime', n: 10 })
    assert('number_theory nextprime(10)=11', np.ok === true && np.value && np.value.numeric === 11, text(np))
  }
  console.log('-- special --')
  {
    const by = await k('special', { op: 'bessely', x: 1, n: 0 })
    assert('special bessely Y0(1)≈0.088257', by.ok === true && near(by.value && by.value.numeric, 0.08825696421567696, 1e-6), text(by))
    const ef = await k('special', { op: 'erfc', x: 1 })
    assert('special erfc(1)≈0.157299', ef.ok === true && near(ef.value && ef.value.numeric, 0.15729920705028513, 1e-6), text(ef))
    const gm = await k('special', { op: 'gamma', x: 5 })
    assert('special gamma(5)=24', gm.ok === true && near(gm.value && gm.value.numeric, 24, 1e-9), text(gm))
    const dg = await k('special', { op: 'digamma', x: 1 })
    assert('special digamma(1)=-γ≈-0.577216', dg.ok === true && near(dg.value && dg.value.numeric, -0.5772156649015329, 1e-6), text(dg))
  }
  console.log('-- combinatorics --')
  {
    const fa = await k('combinatorics', { op: 'factorial', n: 5 })
    assert('combinatorics 5!=120', fa.ok === true && fa.value && fa.value.numeric === 120, text(fa))
    const st = await k('combinatorics', { op: 'stirling1', n: 4, k: 2 })
    assert('combinatorics 第一类 Stirling(4,2)=11', st.ok === true && st.value && st.value.numeric === 11, text(st))
    const pa = await k('combinatorics', { op: 'partition', n: 5 })
    assert('combinatorics 分拆 p(5)=7', pa.ok === true && pa.value && pa.value.numeric === 7, text(pa))
  }
  console.log('-- nonparam --')
  {
    const ks = await k('nonparam', { op: 'kstest', data: [0] })
    assert('nonparam kstest 单点 D=0.5', ks.ok === true && /D=0\.5/.test(text(ks)), text(ks))
  }
  console.log('-- sysid --')
  {
    const arx = await k('sysid', { op: 'arx', output: [1, 0.5, 0.25, 0.125, 0.0625, 0.03125], order: 1 })
    assert('sysid arx AR(1) a≈0.5、R2=1', arx.ok === true && near(arx.value && arx.value.coefficients && arx.value.coefficients.a[0], 0.5, 1e-6) && near(arx.value && arx.value.numeric, 1, 1e-6), text(arx))
  }
  console.log('-- fuzzy --')
  {
    const ac = await k('fuzzy', { op: 'alpha_cut', a: [0.2, 0.5, 0.8, 1.0], alpha: 0.5 })
    assert('fuzzy alpha_cut(0.5)=[0,1,1,1] 基数3', ac.ok === true && JSON.stringify(ac.value && ac.value.result) === '[0,1,1,1]' && ac.value && ac.value.numeric === 3, text(ac))
  }
  console.log('-- survival --')
  {
    const wb = await k('survival', { op: 'weibull', times: [0.5, 1.0, 1.5, 2.0] })
    assert('survival weibull 形状 k≈2.453', wb.ok === true && near(wb.value && wb.value.numeric, 2.4532457968706836, 0.05), text(wb))
  }
  console.log('-- ml --')
  {
    const lg = await k('ml', { op: 'logreg', design: [[0], [1], [2], [3]], labels: [0, 0, 1, 1] })
    assert('ml logreg 线性可分 系数>0、准确率1', lg.ok === true && lg.value && Array.isArray(lg.value.coefficients) && lg.value.coefficients[0] > 0 && near(lg.value.numeric, 1, 1e-9), text(lg))
  }
  console.log('-- actuarial --')
  {
    const rv = await k('actuarial', { op: 'reserve', qx: [0.1, 0.1], rate: 0 })
    assert('actuarial reserve rate=0 V0=1.71、V1=0.81', rv.ok === true && near(rv.value && rv.value.reserves && rv.value.reserves[0], 1.71, 1e-9) && near(rv.value && rv.value.reserves && rv.value.reserves[1], 0.81, 1e-9), text(rv))
  }
  console.log('-- crypto --')
  {
    const rsa = await k('crypto', { op: 'rsa', m: 65, e: 17, n: 3233 })
    assert('crypto rsa 65^17 mod 3233=2790', rsa.ok === true && rsa.value && rsa.value.numeric === 2790, text(rsa))
  }
  console.log('-- signalproc --')
  {
    const lp = await k('signalproc', { op: 'lowpass', signal: new Array(20).fill(1), cutoff: 0.2 })
    assert('signalproc lowpass 直流增益1（前8个全1）', lp.ok === true && /前 8 个 1, 1, 1/.test(text(lp)), text(lp))
    const ma = await k('signalproc', { op: 'moving_average', signal: [1, 2, 3, 4, 5], kernel: 3 })
    assert('signalproc moving_average 中心点=3', ma.ok === true && near(ma.value && ma.value.smoothed && ma.value.smoothed[2], 3, 1e-9), text(ma))
  }
  console.log('-- transform --')
  {
    const il = await k('transform', { op: 'ilaplace', expr: '1/s', var: 't', targetVar: 's' })
    assert('transform ilaplace 1/s → Heaviside(t)', il.ok === true && /Heaviside/.test(text(il)), text(il))
    const ifr = await k('transform', { op: 'ifourier', expr: '1/(1+s^2)', var: 'x', targetVar: 's' })
    assert('transform ifourier 返回符号结果', ifr.ok === true && !!ifr.value && !!ifr.value.transform, text(ifr))
  }
  console.log('-- plot --')
  {
    const sf = await k('plot', { op: 'surface', matrix: [[0, 0], [0, 1]] })
    assert('plot surface 2×2 返回 SVG', sf.ok === true && sf.value && sf.value.rows === 2 && sf.value.cols === 2 && /<svg/.test(String(sf.value.svg ?? '')), text(sf).slice(0, 60))
  }
} catch (e) {
  fails.push('异常：' + (e && e.message ? e.message : String(e))); console.log('  FAIL 异常：' + (e && e.message ? e.message : String(e)))
} finally {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('   - ' + f); process.exit(1) }
  process.exit(0)
}
