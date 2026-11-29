/** 内核 W6：复分析与变换补全（complex 重写 + transform 新能力 + integrate multi
 *  + combinatorics 容斥/生成函数 + logic 布尔化简）。
 *
 * 覆盖 56 领域 #4/#9/#40 的十一项缺口：多重积分、收敛半径、Laplace/Fourier 变换、
 * 生成函数、容斥原理、布尔代数化简、围道积分、共形映射、解析延拓、奇点分类、复级数。
 *
 * 锚点全部独立可手算：Möbius [1,-i,1,i] 把 z=2i 映到 1/3（|w|=1/3，ad-bc=2i）；
 * ∮_{|z|=1} dz/z = 2πi；sin(z)/z 在 0 可去、exp(1/z) 本性、1/(z(z-1)^2) 二阶极点；
 * ζ(-1) = -1/12；L{e^{-t}} = 1/(s+1)；F{e^{-x²}} = √π e^{-π²k²}；
 * Z{1} = z/(z-1)、Z{n} = z/(z-1)²；1/(1-x) 收敛半径 1；
 * ∫₀¹∫₀ˣ xy dy dx = 1/8；|A∪B∪C| = 9-5+1 = 5。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w6-'))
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
const cx = (args) => run({ operation: 'kernel', capability: 'complex', ...args })
const tf = (args) => run({ operation: 'kernel', capability: 'transform', ...args })
const cb = (args) => run({ operation: 'kernel', capability: 'combinatorics', ...args })
const lg = (args) => run({ operation: 'kernel', capability: 'logic', ...args })
const ig = (args) => run({ operation: 'kernel', capability: 'integrate', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const has = (a, b) => typeof a === 'string' && a.includes(b)

try {
  console.log('-- 1. 共形映射（Möbius） --')
  {
    const r = await cx({ op: 'conformal', mobius: ['1', '-I', '1', 'I'], mapPoint: '2*I' })
    assert('Cayley 变换把 2i 映到 1/3', r.ok === true && val(r, 'w') === '1/3', String(val(r, 'w')))
    assert('|w| = 1/3', val(r, 'modulus') === '1/3', String(val(r, 'modulus')))
    assert('行列式 ad-bc = 2i', val(r, 'determinant') === '2*I', String(val(r, 'determinant')))
  }

  console.log('-- 2. 围道积分 --')
  {
    const r = await cx({ op: 'contour', expr: '1/z', var: 'z', path: 'exp(I*t)', from: 0, to: '2*pi' })
    assert('∮ dz/z = 2πi', r.ok === true && val(r, 'integral') === '2*I*pi', String(val(r, 'integral')))
    assert('虚部 2π', val(r, 'imag') === '2*pi', String(val(r, 'imag')))
    assert('复值不拿实部冒充 numeric（必须 null）', val(r, 'numeric') === null || val(r, 'numeric') === undefined, String(val(r, 'numeric')))
    assert('模 2π', val(r, 'modulus') === '2*pi', String(val(r, 'modulus')))
  }

  console.log('-- 3. 奇点分类 --')
  {
    const a = await cx({ op: 'singularity', expr: 'sin(z)/z', var: 'z', atPoint: '0' })
    assert('sin(z)/z 在 0 是可去奇点', a.ok === true && val(a, 'kind') === '可去奇点', String(val(a, 'kind')))
    const b = await cx({ op: 'singularity', expr: 'exp(1/z)', var: 'z', atPoint: '0' })
    assert('exp(1/z) 在 0 是本性奇点', val(b, 'kind') === '本性奇点', String(val(b, 'kind')))
    const c = await cx({ op: 'singularity', expr: '1/(z*(z-1)**2)', var: 'z', atPoint: '1' })
    assert('1/(z(z-1)^2) 在 1 是二阶极点', val(c, 'order') === 2, String(val(c, 'order')))
    assert('极点文案带阶数', has(val(c, 'kind'), '极点') && has(val(c, 'kind'), '2'), String(val(c, 'kind')))
  }

  console.log('-- 4. 洛朗展开 --')
  {
    const r = await cx({ op: 'laurent', expr: 'exp(z)/z', var: 'z', atPoint: '0', order: 3 })
    assert('exp(z)/z 含主部 1/z', r.ok === true && has(val(r, 'laurent'), '1/z'), String(val(r, 'laurent')))
    assert('展开含 z/2 项', has(val(r, 'laurent'), 'z/2'), String(val(r, 'laurent')))
  }

  console.log('-- 5. 解析延拓 --')
  {
    const r = await cx({ op: 'analytic', func: 'zeta', atPoint: '-1' })
    assert('ζ(-1) = -1/12', r.ok === true && val(r, 'analytic') === '-1/12', String(val(r, 'analytic')))
    assert('ζ(-1) 数值 -0.08333', near(val(r, 'numeric'), -1 / 12, 1e-9), String(val(r, 'numeric')))
  }

  console.log('-- 6. 积分变换 --')
  {
    const a = await tf({ op: 'laplace', expr: 'exp(-t)', var: 't', targetVar: 's' })
    assert('L{e^{-t}} = 1/(s+1)', a.ok === true && val(a, 'transform') === '1/(s + 1)', String(val(a, 'transform')))
    const b = await tf({ op: 'fourier', expr: 'exp(-x**2)', var: 'x', targetVar: 'k' })
    assert('F{e^{-x²}} = √π e^{-π²k²}', b.ok === true && has(val(b, 'transform'), 'exp(-pi**2*k**2)'), String(val(b, 'transform')))
  }

  console.log('-- 7. Z 变换 --')
  {
    const a = await tf({ op: 'ztrans', term: '1', var: 'n', targetVar: 'z' })
    assert('Z{1} = z/(z-1)', a.ok === true && val(a, 'transform') === 'z/(z - 1)', String(val(a, 'transform')))
    const b = await tf({ op: 'ztrans', term: 'n', var: 'n', targetVar: 'z' })
    assert('Z{n} = z/(z-1)^2（不能把 n 当常数提出）', b.ok === true && val(b, 'transform') === 'z/(z - 1)**2', String(val(b, 'transform')))
  }

  console.log('-- 8. 收敛半径 --')
  {
    const a = await tf({ op: 'conv_radius', expr: '1/(1-x)', var: 'x' })
    assert('1/(1-x) 收敛半径 1', a.ok === true && val(a, 'radius') === '1', String(val(a, 'radius')))
    const b = await tf({ op: 'conv_radius', expr: 'exp(x)', var: 'x' })
    assert('exp(x) 收敛半径 ∞', b.ok === true && val(b, 'radius') === 'oo', String(val(b, 'radius')))
  }

  console.log('-- 9. 多重积分 --')
  {
    const r = await ig({ op: 'multi', expr: 'x*y', var: 'x', bounds: [['x', 0, 1], ['y', 0, 'x']] })
    assert('∫₀¹∫₀ˣ xy dy dx = 1/8', r.ok === true && near(val(r, 'numeric'), 0.125, 1e-12), String(val(r, 'numeric')))
  }

  console.log('-- 10. 容斥原理 --')
  {
    const r = await cb({ op: 'inclusion', sets: [[1, 2, 3], [2, 3, 4], [3, 4, 5]] })
    assert('三集合并集 9-5+1 = 5', r.ok === true && val(r, 'unionSize') === 5, String(val(r, 'unionSize')))
    const oc = val(r, 'orderCounts')
    assert('逐阶交叠 9/5/1', Array.isArray(oc) && oc.join(',') === '9,5,1', String(oc))
  }

  console.log('-- 11. 布尔代数化简 --')
  {
    const r = await lg({ op: 'simplify', expr: '(x & ~x) | (x & y)' })
    assert('化简为 x & y（DNF）', r.ok === true && val(r, 'dnf') === 'x & y', String(val(r, 'dnf')))
    assert('CNF 同为 x & y', val(r, 'cnf') === 'x & y', String(val(r, 'cnf')))
  }

  console.log('-- 12. 生成函数 --')
  {
    const a = await cb({ op: 'genfun', data: [1, 1, 1, 1, 1, 1] })
    assert('常数数列是一阶递推', a.ok === true && val(a, 'order') === 1, String(val(a, 'order')))
    assert('递推为 a_n = a_(n-1)', has(val(a, 'recurrence'), 'a_(n-1)'), String(val(a, 'recurrence')))
    const b = await cb({ op: 'genfun', data: [1, 2, 3, 4, 5, 6] })
    assert('自然数是二阶递推', b.ok === true && val(b, 'order') === 2, String(val(b, 'order')))
    const g = String(val(b, 'generatingFunction'))
    assert('生成函数是 1/(1-x)^2 的等价形式', has(g, 'x**2') || has(g, 'x - 1'), g)
  }

  console.log('-- 13. 拒绝路径 --')
  {
    const a = await cx({ op: 'conformal', mapPoint: '1' })
    assert('conformal 缺 mobius 报缺少参数', errType(a) === 'missing_params', errType(a))
    const b = await cx({ op: 'bogus-op', expr: '1/z' })
    assert('complex 未知 op 不再静默当留数', errType(b) === 'unknown_subcommand', errType(b))
    const c = await ig({ op: 'bogus-op', expr: 'x' })
    assert('integrate 未知 op 报错', errType(c) === 'unknown_subcommand', errType(c))
    const d = await tf({ op: 'bogus-op', expr: 'x' })
    assert('transform 未知 op 报错', errType(d) === 'unknown_subcommand', errType(d))
    const e = await lg({ op: 'simplify' })
    assert('logic simplify 缺 expr 报缺少参数', errType(e) === 'missing_params', errType(e))
  }

  console.log('-- 14. 旧行为回归 --')
  {
    const a = await cx({ expr: '1/z', var: 'z', atPoint: '0' })
    assert('默认 op 仍是留数：Res(1/z,0)=1', a.ok === true && near(val(a, 'numeric'), 1, 1e-12), String(val(a, 'numeric')))
    const b = await cb({ op: 'nCr', n: 10, k: 3 })
    assert('combinatorics nCr 回归 120', b.ok === true && val(b, 'numeric') === 120, String(val(b, 'numeric')))
  }
} catch (err) {
  fails.push('异常：' + (err && err.message ? err.message : String(err)))
  console.log('  FAIL 异常：' + (err && err.stack ? err.stack : String(err)))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)
