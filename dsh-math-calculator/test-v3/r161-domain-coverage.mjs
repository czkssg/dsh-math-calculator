/** 领域覆盖守护（第十一批压测产物）。
 *
 * 这批能力全在内核 Python 里，且【不是顶层 operation】，
 * 必须写 { operation:"kernel", capability:"<名>", ... } 才会路由到内核。
 * 20 条各取一个可独立手算/解析的锚点，防止领域覆盖只是文档上的水分。
 *
 * 覆盖：排队论 / 可靠性 / 生命表 / 因果推断(4 法) / 卡尔曼 / MCMC /
 *       微分几何 / 范畴论 / 李代数 / 面板固定效应 / 线性回归 / 马尔可夫 / 系统动力学 / 群表示
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
const hasPython = pythonProbe.status === 0
if (!hasPython) { console.log('未检测到 Python，跳过内核领域覆盖（内置计算不受影响）'); console.log('通过 0，失败 0'); process.exit(0) }

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-domain-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
const assert = (name, cond, detail) => { if (cond) { pass += 1; console.log('  ok   ' + name) } else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) } }
const K = (capability, extra) => ({ operation: 'kernel', capability, ...extra })
const run = (args) => tool.execute(args, {})
const val = (r) => (r && r.value && typeof r.value === 'object') ? r.value : {}
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= (tol === undefined ? 1e-6 : tol) * Math.max(1, Math.abs(b))

try {
  console.log('-- 排队论 Q1/Q2/Q3 --')
  {
    const r = await run(K('queue', { op: 'mm1', arrivalRate: 8, serviceRate: 10 }))
    const v = val(r)
    assert('M/M/1 λ8 μ10：rho=0.8', r.ok && near(v.rho, 0.8), JSON.stringify(v).slice(0, 160))
    assert('M/M/1：平均队长 L=4', near(v.length, 4))
    assert('M/M/1：平均等待队列 Lq=3.2', near(v.queueLength, 3.2))
    const c = val(await run(K('queue', { op: 'mmc', arrivalRate: 8, serviceRate: 5, servers: 2 })))
    assert('M/M/c λ8 μ5 c=2：Lq=2.84444', near(c.queueLength, 2.844444, 1e-5))
    const l = await run(K('queue', { op: 'little', queueLength: 4, arrivalRate: 8 }))
    assert('Little 定律 L=4 λ=8 → W=0.5', l.ok && near(val(l).wait, 0.5))
  }

  console.log('-- 可靠性 / 生命表 --')
  {
    const w = val(await run(K('survival', { op: 'mtbf', family: 'weibull', shape: 2, scale: 1, timeAt: 1 })))
    assert('Weibull(k=2,λ=1) MTBF=Γ(1.5)=√π/2≈0.886227', near(w.mtbf, Math.sqrt(Math.PI) / 2, 1e-9))
    assert('Weibull R(1)=e^-1≈0.367879', near(w.reliability !== undefined ? w.reliability : w['R(1)'], Math.exp(-1), 1e-6) || /0.367879/.test(String(JSON.stringify(w))))
    const a = await run(K('actuarial', { op: 'life_table', qx: [0.01, 0.01, 0.01], rate: 0.03, age: 100000 }))
    assert('生命表 qx=0.01×3：l3=97029.9', a.ok && near(val(a).lx && val(a).lx[3], 100000 * 0.99 * 0.99 * 0.99, 1e-9), JSON.stringify(val(a)).slice(0, 200))
    assert('生命表 e0≈3.4404', near(val(a).ex && val(a).ex[0], 3.440399, 1e-5))
  }

  console.log('-- 因果推断（4 法） --')
  {
    const d = val(await run(K('causal', { op: 'did', treated: [10, 12, 11], control: [9, 9, 10], post: [13.0, 10.0] })))
    assert('DID：(13−11)−(10−9.333)=1.33333', near(d.numeric, 4 / 3, 1e-5))
    const iv = val(await run(K('causal', { op: 'iv', treated: [1,2,3,4,5], control: [2.1,3.9,6.2,7.8,10.1], instrument: [1,1,2,2,3] })))
    assert('IV/2SLS：效应≈2.024', near(iv.numeric, 2.024, 1e-3))
    const p = val(await run(K('causal', { op: 'pscore', covariates: [[1],[2],[3],[4],[5],[6]], treatmentBinary: [1,0,1,0,1,0], outcomes: [5,3,6,4,7,5] })))
    assert('倾向得分：ATT=2、3 对匹配', near(p.att, 2) && p.matchedPairs === 3, JSON.stringify(p).slice(0, 160))
    const po = val(await run(K('causal', { op: 'potential', outcomes: [[1,5],[1,6],[0,3],[0,4]] })))
    assert('潜在结果：E[Y|T=1]=5.5、E[Y|T=0]=3.5、ATE=2', near(po.meanTreated, 5.5) && near(po.meanControl, 3.5) && near(po.ate, 2))
  }

  console.log('-- 卡尔曼 / MCMC --')
  {
    const k = val(await run(K('kalman', { observations: [5,5,5,5,5], x0: 0, p0: 1, q: 0.01, r: 0.1, h: 1 })))
    assert('卡尔曼：全 5 观测终态收敛 4.93339', near(k.numeric, 4.933387, 1e-4), JSON.stringify(k).slice(0, 160))
    const m = val(await run(K('mcmc', { logpdf: '-0.5*x^2', step_size: 0.5, burn: 200, samples: 2000, seed: 42 })))
    assert('MCMC 标准正态：均值≈0（|m|<0.2）', near(m.numeric, 0, 0.2), String(m.numeric))
    assert('MCMC：标准差≈1（|sd−1|<0.2）', near(m.sd, 1, 0.2), String(m.sd))
  }

  console.log('-- 微分几何 / 范畴论 / 李代数 --')
  {
    const g = val(await run(K('diffgeom', { op: 'geodesic', metric: [[1,0],[0,1]], coords: ['x','y'], point: [0,0], velocity: [1,1] })))
    assert('平面测地线 41 步：弧长=√2≈1.414214', near(g.numeric, Math.SQRT2, 1e-6), JSON.stringify(g).slice(0, 160))
    const cat = val(await run(K('category', { op: 'verify', objects: ['A','B','C'], morphisms: [{name:'f',from:'A',to:'B'},{name:'g',from:'B',to:'C'},{name:'h',from:'A',to:'C'}], composition: [['f','g','h']] })))
    assert('范畴 verify：3 对象 3 态射合法（结合律/单位元）', cat.valid === true && (cat.problems || []).length === 0, JSON.stringify(cat).slice(0, 160))
    const lie = val(await run(K('lie', { op: 'casimir', algebra: 'A1', j: 0.5 })))
    assert('su(2) Casimir j=1/2 → j(j+1)=3/4', near(lie.casimir, 0.75), JSON.stringify(lie).slice(0, 160))
  }

  console.log('-- 面板固定效应 / 线性回归 / 马尔可夫 --')
  {
    const e = val(await run(K('econometrics', { design: [[1],[2],[3],[4]], labels: [2.1,3.9,6.2,7.8], groups: ['a','a','b','b'] })))
    assert('面板组内固定效应：系数=1.7', e.coefficients && near(e.coefficients[0], 1.7, 1e-9), JSON.stringify(e).slice(0, 160))
    const ml = val(await run(K('ml', { op: 'linreg', design: [[1],[2],[3]], labels: [2,4,6] })))
    assert('线性回归 y=2x：系数=2、R²=1', ml.coefficients && near(ml.coefficients[0], 2) && near(ml.numeric, 1), JSON.stringify(ml).slice(0, 160))
    const mk = val(await run(K('markov', { transition: [[0.9,0.1],[0.5,0.5]] })))
    assert('马尔可夫稳态：5/6、1/6', mk.distribution && near(mk.distribution[0], 5/6, 1e-9) && near(mk.distribution[1], 1/6, 1e-9), JSON.stringify(mk).slice(0, 160))
  }

  console.log('-- 系统动力学 / 群表示 --')
  {
    const s = val(await run({ operation: 'simulate', stocks: { A: { initial: 100 } }, flows: { A: { to: 'A', rate: 'A*0.1' } }, dt: 1, simSteps: 10 }))
    const A = s.series && s.series.A
    assert('系统动力学 A×1.1^10：末值≈259.374', A && near(A[A.length - 1].value, 100 * Math.pow(1.1, 10), 1e-6), JSON.stringify(A && A[A.length - 1]))
    const gr = val(await run(K('grouprep', { op: 'char_table', symmetricOrder: 3 })))
    assert('S3 特征标表：维数平方和=6', near(gr.numeric, 6), JSON.stringify(gr).slice(0, 200))
  }
} catch (e) {
  fails.push('THROW ' + String(e && e.message))
  console.log('  FAIL throw :: ' + String(e && e.stack).slice(0, 300))
}

console.log('---')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { console.log(fails.join('\n')); process.exit(1) }
process.exit(0)
