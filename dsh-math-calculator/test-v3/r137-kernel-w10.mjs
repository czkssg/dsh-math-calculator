/** 内核 W10：机器学习扩 op（ml）与张量分解/压缩感知（decomp）。
 *
 * 覆盖 56 领域 #18（数值实验/ML）、#46（张量分解）、#47（压缩感知）、#53（系统辨识符号回归）。
 * 锚点全部可独立核对：
 * - PCA：两簇共线数据的第一主成分方差比应接近 1；
 * - Ridge：λ 越大系数越向 0 收缩；λ=0 退化为普通最小二乘；
 * - Lasso：真系数只有 2 个非零，稀疏解的非零个数不应超过 2；
 * - 交叉验证：完美线性数据的折外 R² 应为 1；
 * - 梯度下降：0.5(x-2)^2 + 0.5(2x-4)^2 的最优点唯一为 x=2；
 * - 自动微分：与 sympy 符号导数最大差应为 0（同一表达式两种求导路径）；
 * - 符号回归：线性数据应选中线性族且表达式含 x0；
 * - Tucker：秩 1 张量的相对重建误差应为 0；
 * - 数值秩：单个外积秩 1、两个独立外积之和秩 2；
 * - 补全：已知项相对残差 < 1e-2，且补齐值接近真值；
 * - 收缩：abc,ce->abe 的结果形状 [2,2,2] 且范数可由手算核对；
 * - 字典学习 / RIP / 恢复保证：误差有界、δ 在 (0,1)、稀疏支撑命中。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w10-'))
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
const ml = (args) => run({ operation: 'kernel', capability: 'ml', ...args })
const dc = (args) => run({ operation: 'kernel', capability: 'decomp', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const flat = (a) => (Array.isArray(a) ? a.map((v) => (Array.isArray(v) ? v.join(',') : String(v))).join('|') : String(a))

/** 确定性伪随机（xorshift32），避免测试依赖 Math.random。 */
function rng(seed) {
  let s = seed >>> 0
  return () => {
    s ^= s << 13; s >>>= 0
    s ^= s >>> 17
    s ^= s << 5; s >>>= 0
    return s / 4294967296
  }
}

try {
  console.log('-- 1. ml pca --')
  {
    // 两簇沿 y=x 分布，第二维近似常数 → 第一主成分方差比应接近 1
    const design = []
    for (let i = 0; i < 10; i += 1) design.push([i + 1, (i + 1) * 1.0001])
    const r = await ml({ op: 'pca', design })
    assert('pca 成功', r.ok === true, errType(r))
    assert('第一主成分方差比 > 0.9', (val(r, 'explainedVarianceRatio')?.[0] ?? 0) > 0.9, flat(val(r, 'explainedVarianceRatio')))
    assert('95% 方差只需 1 个成分', val(r, 'componentsFor95') === 1, String(val(r, 'componentsFor95')))
    const bad = await ml({ op: 'pca' })
    assert('pca 缺 design 必须报错', errType(bad) === 'invalid_params' || errType(bad) === 'missing_params', errType(bad))
  }

  console.log('-- 2. ml ridge（λ 收缩方向）--')
  {
    const design = [[1], [2], [3], [4]]
    const labels = [2, 4, 5.9, 8.1]
    const r0 = await ml({ op: 'ridge', design, labels, ridgeLambda: 0 })
    const r1 = await ml({ op: 'ridge', design, labels, ridgeLambda: 0.1 })
    const r10 = await ml({ op: 'ridge', design, labels, ridgeLambda: 10 })
    assert('ridge 成功', r0.ok === true && r1.ok === true && r10.ok === true, errType(r0) + errType(r1) + errType(r10))
    assert('λ=0 系数约 2.02（普通最小二乘）', near(val(r0, 'coefficients')?.[0], 2.02, 0.02), flat(val(r0, 'coefficients')))
    assert('λ=0.1 系数小于 λ=0', Math.abs(val(r1, 'coefficients')?.[0]) < Math.abs(val(r0, 'coefficients')?.[0]), flat(val(r1, 'coefficients')))
    assert('λ=10 系数进一步收缩到 1 以下', Math.abs(val(r10, 'coefficients')?.[0]) < 1, flat(val(r10, 'coefficients')))
  }

  console.log('-- 3. ml lasso（稀疏性）--')
  {
    const design = []
    const labels = []
    for (let i = 0; i < 24; i += 1) {
      const x1 = i / 10
      const x2 = ((i * 7) % 5) / 5
      const x3 = (i % 4) / 4
      design.push([x1, x2, x3])
      labels.push(3 * x1 - 2 * x3)
    }
    const r = await ml({ op: 'lasso', design, labels, ridgeLambda: 0.02, iterations: 500 })
    assert('lasso 成功', r.ok === true, errType(r))
    assert('非零系数不超过 2 个', val(r, 'nonzeroCount') <= 2 && (val(r, 'nonzero') ?? []).length === val(r, 'nonzeroCount'), String(val(r, 'nonzeroCount')) + ' :: ' + flat(val(r, 'nonzero')))
    assert('拟合优度 R² > 0.99', (val(r, 'numeric') ?? 0) > 0.99, String(val(r, 'numeric')))
  }

  console.log('-- 4. ml cv（k 折交叉验证）--')
  {
    const design = []
    const labels = []
    for (let i = 0; i < 20; i += 1) { design.push([i / 10]); labels.push(2 + 3 * (i / 10)) }
    const r = await ml({ op: 'cv', design, labels, folds: 4, model: 'linreg' })
    assert('cv 成功', r.ok === true, errType(r))
    assert('4 折全部返回', (val(r, 'scores') ?? []).length === 4, String((val(r, 'scores') ?? []).length))
    assert('折外 R² 均值约 1', near(val(r, 'mean'), 1, 1e-6), String(val(r, 'mean')))
    assert('标准差为 0（完美线性）', near(val(r, 'std'), 0, 1e-9), String(val(r, 'std')))
  }

  console.log('-- 5. ml gradient（梯度下降）--')
  {
    const r = await ml({ op: 'gradient', expr: '0.5*(x-2)**2 + 0.5*(2*x-4)**2', vars: ['x'], startPoint: [0], rate: 0.05, iterations: 500 })
    assert('gradient 成功', r.ok === true, errType(r))
    assert('最优点 x=2', near(val(r, 'optimum')?.[0], 2, 1e-4), flat(val(r, 'optimum')))
    assert('标记已收敛', val(r, 'converged') === true, String(val(r, 'converged')))
    assert('函数值接近 0', Math.abs(val(r, 'numeric') ?? 1) < 1e-6, String(val(r, 'numeric')))
  }

  console.log('-- 6. ml autodiff（与符号导数交叉校验）--')
  {
    const r = await ml({ op: 'autodiff', expr: 'x**2*y + sin(x)', vars: ['x', 'y'], startPoint: [2, 3] })
    assert('autodiff 成功', r.ok === true, errType(r))
    assert('∂/∂y = x² = 4', near(val(r, 'gradients')?.[1], 4, 1e-12), flat(val(r, 'gradients')))
    assert('∂/∂x = 2xy+cos x ≈ 11.5839', near(val(r, 'gradients')?.[0], 2 * 2 * 3 + Math.cos(2), 1e-9), flat(val(r, 'gradients')))
    assert('与符号导数最大差为 0', near(val(r, 'maxSymbolicDifference'), 0, 1e-12), String(val(r, 'maxSymbolicDifference')))
  }

  console.log('-- 7. ml symbolic（符号回归）--')
  {
    const design = []
    const labels = []
    for (let i = 0; i < 12; i += 1) { design.push([i / 10]); labels.push(2 + 3 * (i / 10)) }
    const r = await ml({ op: 'symbolic', design, labels })
    assert('symbolic 成功', r.ok === true, errType(r))
    assert('选中线性族', String(val(r, 'form') ?? '').includes('线性'), String(val(r, 'form')))
    assert('表达式含 x0', String(val(r, 'expression') ?? '').includes('x0'), String(val(r, 'expression')))
    assert('R² = 1', near(val(r, 'numeric'), 1, 1e-9), String(val(r, 'numeric')))
  }

  console.log('-- 8. decomp tucker（HOSVD）--')
  {
    const t = [[[1, 2], [2, 4]], [[2, 4], [4, 8]]]
    const r = await dc({ op: 'tucker', tensor: t, ranks: [1, 1, 1] })
    assert('tucker 成功', r.ok === true, errType(r))
    assert('核心形状 [1,1,1]', flat(val(r, 'coreShape')) === '1|1|1', flat(val(r, 'coreShape')))
    assert('秩 1 张量重建误差 0', (val(r, 'reconstructionError') ?? 1) < 1e-12, String(val(r, 'reconstructionError')))
  }

  console.log('-- 9. decomp rank（数值 CP 秩）--')
  {
    const r1 = await dc({ op: 'rank', tensor: [[[1, 2], [2, 4]], [[2, 4], [4, 8]]], maxRank: 3 })
    assert('单个外积判秩 1', val(r1, 'rank') === 1, String(val(r1, 'rank')))
    // 两个正交方向的外积之和：秩必须为 2
    const t2 = []
    for (let i = 0; i < 2; i += 1) {
      t2.push([])
      for (let j = 0; j < 2; j += 1) {
        t2[i].push([])
        for (let k = 0; k < 2; k += 1) {
          const a = i === 0 && j === 0 && k === 0 ? 1 : 0
          const b = i === 1 && j === 1 && k === 1 ? 2 : 0
          t2[i][j].push(a + b)
        }
      }
    }
    const r2 = await dc({ op: 'rank', tensor: t2, maxRank: 3 })
    assert('两个独立外积之和判秩 2', val(r2, 'rank') === 2, String(val(r2, 'rank')))
  }

  console.log('-- 10. decomp completion（低秩补全）--')
  {
    const t = [[[1, null], [2, 4]], [[2, 4], [null, 8]]]
    const r = await dc({ op: 'completion', tensor: t, rank: 1, iterations: 3000, rate: 0.05, seed: 1 })
    assert('completion 成功', r.ok === true, errType(r))
    assert('缺失项计数 2', val(r, 'missingCount') === 2, String(val(r, 'missingCount')))
    assert('已知项相对残差 < 0.01', (val(r, 'knownResidual') ?? 1) < 0.01, String(val(r, 'knownResidual')))
    // 缺失位 (0,1,0) 的真值应为 2（低秩结构决定）
    const filled = val(r, 'completed')?.[0]?.[1]?.[0]
    assert('补齐值接近真值 2', near(filled, 2, 0.1), String(filled))
  }

  console.log('-- 11. decomp contract（张量收缩）--')
  {
    const ra = await dc({
      op: 'contract',
      tensorA: [[[1, 2], [3, 4]], [[0, 1], [2, 3]]],
      tensorB: [[1, 0], [0.5, 2]],
      modes: [[2, 0]],
    })
    assert('contract 成功', ra.ok === true, errType(ra))
    assert('einsum 下标 abc,ce->abe', String(val(ra, 'subscripts')) === 'abc,ce->abe', String(val(ra, 'subscripts')))
    assert('结果形状 [2,2,2]', flat(val(ra, 'shape')) === '2|2|2', flat(val(ra, 'shape')))
    // 手算：(abc·ce) 的第 (a,b,e) 项 = Σ_c A[a,b,c]·B[c,e]。取 a=0,b=0,e=0：1×1 + 2×0.5 = 2
    assert('(0,0,0) 项 = 2', near(val(ra, 'result')?.[0]?.[0]?.[0], 2, 1e-12), JSON.stringify(val(ra, 'result')?.[0]?.[0]))
    assert('范数可由手算核对（12.7083）', near(val(ra, 'numeric'), 12.708265, 1e-5), String(val(ra, 'numeric')))
  }

  console.log('-- 12. decomp dictionary（字典学习）--')
  {
    // 6 个样本、4 维，来自 2 个隐藏原子 → 学 2 原子应能低误差重建
    const design = []
    for (let i = 0; i < 8; i += 1) {
      const a = (i % 3) - 1
      const b = ((i * 5) % 4) - 1.5
      design.push([a + b, 2 * a - b, a * 0 - b, 0.5 * a + 2 * b])
    }
    const r = await dc({ op: 'dictionary', design, atoms: 2, sparsity: 1, iterations: 30, seed: 3 })
    assert('dictionary 成功', r.ok === true, errType(r))
    assert('原子数为 2', val(r, 'atoms') === 2, String(val(r, 'atoms')))
    assert('相对重建误差 < 0.5', (val(r, 'relativeError') ?? 1) < 0.5, String(val(r, 'relativeError')))
  }

  console.log('-- 13. decomp rip（限制等距常数估计）--')
  {
    const rand = rng(11)
    const dictionary = []
    for (let i = 0; i < 48; i += 1) {
      const row = []
      for (let j = 0; j < 96; j += 1) row.push((rand() * 2 - 1) / Math.sqrt(48))
      dictionary.push(row)
    }
    const r = await dc({ op: 'rip', dictionary, sparsity: 2, trials: 200, seed: 5 })
    assert('rip 成功', r.ok === true, errType(r))
    assert('δ 落在 (0,1)', (val(r, 'delta') ?? 0) > 0 && (val(r, 'delta') ?? 1) < 1, String(val(r, 'delta')))
    assert('乘子下界 < 1', (val(r, 'minRatio') ?? 1) < 1, String(val(r, 'minRatio')))
    assert('乘子上界 > 1', (val(r, 'maxRatio') ?? 0) > 1, String(val(r, 'maxRatio')))
  }

  console.log('-- 14. decomp recovery（恢复保证）--')
  {
    const rand = rng(7)
    const dictionary = []
    for (let i = 0; i < 48; i += 1) {
      const row = []
      for (let j = 0; j < 96; j += 1) row.push((rand() * 2 - 1) / Math.sqrt(48))
      dictionary.push(row)
    }
    const signal = []
    for (let i = 0; i < 48; i += 1) signal.push(dictionary[i][5] * 1 + dictionary[i][61] * -2)
    const r = await dc({ op: 'recovery', dictionary, signal, sparsity: 2 })
    assert('recovery 成功', r.ok === true, errType(r))
    assert('相对残差 < 1e-8', (val(r, 'relativeResidual') ?? 1) < 1e-8, String(val(r, 'relativeResidual')))
    const support = (val(r, 'support') ?? []).slice().sort((a, b) => a - b)
    assert('支撑集命中 {5,61}', flat(support) === '5|61', flat(val(r, 'support')))
    assert('给出的是充分条件而非结论', typeof val(r, 'note') === 'string' && val(r, 'note').includes('不满足不等于'), String(val(r, 'note')))
  }

  console.log('-- 15. 未知 op 必须报错（成对）--')
  {
    const a = await ml({ op: 'no_such_op' })
    assert('ml 未知 op 报 unknown_subcommand', errType(a) === 'unknown_subcommand', errType(a))
    const b = await dc({ op: 'no_such_op' })
    assert('decomp 未知 op 报 unknown_subcommand', errType(b) === 'unknown_subcommand', errType(b))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length > 0) { for (const f of fails) console.log('  FAILED: ' + f); process.exitCode = 1 }
  process.exit(process.exitCode ?? 0)
}