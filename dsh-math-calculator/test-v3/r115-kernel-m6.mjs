/** 内核 M6：第二批零新依赖能力。
 *
 * tensor(CP 分解) / omp(压缩感知) / integral_eq(积分方程) /
 * fuzzy(模糊数学) / control(状态空间) / order(序理论)。
 * 补的是 56 领域里的 46/47/39/27/16/45。
 *
 * 断言用独立锚点：解析解、手算值、构造性验证。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m6-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const kernelMod = await import(pathToFileURL(join(root, 'lib/features/kernel/client.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const run = (args) => tool.execute(args, {})
const near = (r, expected, tol) => Number.isFinite(r) && Math.abs(r - expected) <= tol

try {
  console.log('-- 1. tensor（CP 分解）--')
  {
    // 纯 rank-1 张量：T = λ·u⊗v⊗w，λ = sqrt(125) = 11.1803
    const t = [[[1, 2], [2, 4]], [[2, 4], [4, 8]]]
    const r = await run({ operation: 'kernel', capability: 'tensor', tensor: t, rank: 1 })
    assert('rank-1 张量完美重建', r.ok === true && near(r.value && r.value.numeric, 0, 1e-10), String(r.value && r.value.numeric))
    assert('识别出秩 1', r.ok === true && r.value && r.value.rank === 1, JSON.stringify(r.value && r.value.rank))
    const bad = await run({ operation: 'kernel', capability: 'tensor', tensor: [[1, 2], [3, 4]] })
    assert('二维输入 → missing_params', bad.ok === false && bad.error && bad.error.type === 'missing_params', JSON.stringify(bad.error || '').slice(0, 90))
  }

  console.log('-- 2. omp（压缩感知）--')
  {
    // 观测 y = A·x，真值 x=[1,2,0,0]
    const dict = [[1, 0, 0, 0], [0, 1, 0, 0], [1, 1, 0, 0], [0, 0, 1, 0]]
    const r = await run({ operation: 'kernel', capability: 'omp', signal: [1, 2, 3, 0], dictionary: dict, sparsity: 2 })
    assert('残差接近 0', r.ok === true && near(r.value && r.value.numeric, 0, 1e-9), String(r.value && r.value.numeric))
    const support = (r.value && Array.isArray(r.value.support)) ? r.value.support.slice().sort((a, b) => a - b) : []
    assert('恢复支撑集 {0,1}', support.length === 2 && support[0] === 0 && support[1] === 1, JSON.stringify(support))
  }

  console.log('-- 3. integral_eq（Fredholm 积分方程）--')
  {
    // x(t) = 1 + ½∫₀¹ 1·x(s)ds（n=2 离散）→ x ≡ 2
    const r = await run({ operation: 'kernel', capability: 'integral_eq', kernel: [[0.5, 0.5], [0.5, 0.5]], rhs: [1, 1] })
    const sol = (r.value && Array.isArray(r.value.solution)) ? r.value.solution : []
    assert('解 x ≡ 2', r.ok === true && sol.length === 2 && near(sol[0], 2, 1e-9) && near(sol[1], 2, 1e-9), JSON.stringify(sol))
  }

  console.log('-- 4. fuzzy（模糊数学）--')
  {
    const u = await run({ operation: 'kernel', capability: 'fuzzy', op: 'union', a: [0.2, 0.8], b: [0.6, 0.4] })
    assert('并 = 逐点 max', u.ok === true && JSON.stringify(u.value && u.value.result) === JSON.stringify([0.6, 0.8]), JSON.stringify(u.value && u.value.result))
    const i = await run({ operation: 'kernel', capability: 'fuzzy', op: 'intersection', a: [0.2, 0.8], b: [0.6, 0.4] })
    assert('交 = 逐点 min', i.ok === true && JSON.stringify(i.value && i.value.result) === JSON.stringify([0.2, 0.4]), JSON.stringify(i.value && i.value.result))
    const c = await run({ operation: 'kernel', capability: 'fuzzy', op: 'complement', a: [0.2, 0.8] })
    assert('补 = 1 − μ', c.ok === true && near(c.value && c.value.result && c.value.result[1], 0.2, 1e-12), JSON.stringify(c.value && c.value.result))
    const card = await run({ operation: 'kernel', capability: 'fuzzy', op: 'cardinality', a: [0.2, 0.8] })
    assert('基数 = Σμ = 1', card.ok === true && near(card.value && card.value.numeric, 1, 1e-12), String(card.value && card.value.numeric))
    const bad = await run({ operation: 'kernel', capability: 'fuzzy', op: 'union', a: [1.5], b: [0.5] })
    assert('隶属度越界 → no_solution', bad.ok === false && bad.error && bad.error.type === 'no_solution', JSON.stringify(bad.error || '').slice(0, 80))
  }

  console.log('-- 5. control（状态空间）--')
  {
    // A = [[0,1],[-2,-3]] → 特征方程 λ²+3λ+2 → 极点 -1,-2
    const r = await run({ operation: 'kernel', capability: 'control', a: [[0, 1], [-2, -3]], b: [[0], [1]], c: [[1, 0]] })
    assert('极点 -1 与 -2', r.ok === true && /-1/.test(String(r.result)) && /-2/.test(String(r.result)), String(r.result).slice(0, 70))
    assert('判定稳定', r.ok === true && /稳定/.test(String(r.result)), String(r.result).slice(0, 60))
    assert('判定可控', r.ok === true && /可控（秩 2\/2）/.test(String(r.result)), String(r.result).slice(0, 80))
    // 不可控例子：B 在 A 的不变子空间里
    const nc = await run({ operation: 'kernel', capability: 'control', a: [[1, 0], [0, 2]], b: [[1], [0]] })
    assert('漏掉模态 → 不可控', nc.ok === true && /不可控/.test(String(nc.result)), String(nc.result).slice(0, 80))
  }

  console.log('-- 6. order（序理论）--')
  {
    const chain = await run({ operation: 'kernel', capability: 'order', elements: ['a', 'b', 'c'], relations: [[0, 1], [1, 2]] })
    assert('链 → 全序', chain.ok === true && /全序/.test(String(chain.result)), String(chain.result).slice(0, 60))
    assert('极小元 a、极大元 c', chain.ok === true && JSON.stringify(chain.value && chain.value.minimal) === JSON.stringify(['a']) && JSON.stringify(chain.value && chain.value.maximal) === JSON.stringify(['c']), JSON.stringify(chain.value && [chain.value.minimal, chain.value.maximal]))
    const anti = await run({ operation: 'kernel', capability: 'order', elements: ['x', 'y'], relations: [] })
    assert('无关系 → 离散序', anti.ok === true && /离散序/.test(String(anti.result)), String(anti.result).slice(0, 60))
    const bad = await run({ operation: 'kernel', capability: 'order', elements: ['a'], relations: [[0, 5]] })
    assert('下标越界 → missing_params', bad.ok === false && bad.error && bad.error.type === 'missing_params', JSON.stringify(bad.error || '').slice(0, 80))
  }
} catch (e) {
  fails.push('套件异常: ' + e.message)
  console.log('  FAIL 套件异常 :: ' + e.message)
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
try { await kernelMod.shutdownKernel() } catch { /* 关不掉也要退出 */ }
process.exit(fails.length > 0 ? 1 : 0)
