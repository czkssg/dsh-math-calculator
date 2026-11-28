/** 内核 M11：交换代数/范畴论/代数拓扑/泛函/证明检查/表示论。
 *
 * groebner / category / homology / operator / proofcheck / grouprep
 * 补的是 56 领域里最后一批「轻量可实现」的代数与拓扑方向。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m11-'))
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
const k = (capability, args) => tool.execute({ operation: 'kernel', capability, ...args }, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))

try {
  console.log('-- 交换代数 --')
  {
    const g = await k('groebner', { polynomials: ['x^2-y', 'x*y-1'], vars: ['x', 'y'], target: 'x^3-1' })
    assert('Gröbner 基含 x−y²', g.ok === true && /x - y\*\*2/.test(text(g)), text(g).slice(0, 90))
    assert('x³−1 判定在理想中', g.ok === true && g.value && g.value.inIdeal === true, JSON.stringify(g.value && g.value.inIdeal))
    const notIn = await k('groebner', { polynomials: ['x^2-y', 'x*y-1'], vars: ['x', 'y'], target: 'x+y+1' })
    assert('x+y+1 判定不在理想中', notIn.ok === true && notIn.value && notIn.value.inIdeal === false, JSON.stringify(notIn.value && notIn.value.inIdeal))
  }

  console.log('-- 范畴论 --')
  {
    const ok = await k('category', {
      objects: ['A', 'B'],
      morphisms: [{ name: 'idA', from: 'A', to: 'A' }, { name: 'idB', from: 'B', to: 'B' }, { name: 'f', from: 'A', to: 'B' }],
      composition: [['f', 'idB', 'f'], ['idA', 'f', 'f']],
    })
    assert('合法范畴判定', ok.ok === true && ok.value && ok.value.valid === true, JSON.stringify(ok.value && ok.value.valid))
    const bad = await k('category', { objects: ['A'], morphisms: [{ name: 'f', from: 'A', to: 'B' }] })
    assert('端点未声明 → 报错', bad.ok === false, JSON.stringify(bad.error || '').slice(0, 80))
  }

  console.log('-- 代数拓扑（同调）--')
  {
    const circle = await k('homology', { facets: [[0, 1], [1, 2], [2, 3], [3, 0]] })
    assert('圆 S¹：β0=1、β1=1', circle.ok === true && JSON.stringify(circle.value && circle.value.betti) === JSON.stringify([1, 1]), JSON.stringify(circle.value && circle.value.betti))
    assert('圆 χ=0', circle.ok === true && circle.value && circle.value.euler === 0, String(circle.value && circle.value.euler))
    const disk = await k('homology', { facets: [[0, 1, 2]] })
    assert('实心三角 χ=1', disk.ok === true && disk.value && disk.value.euler === 1, String(disk.value && disk.value.euler))
  }

  console.log('-- 泛函分析（算子的量）--')
  {
    const diag = await k('operator', { matrix: [[2, 0], [0, 3]] })
    assert('对角算子谱半径 = 3', diag.ok === true && Math.abs((diag.value && diag.value.spectralRadius) - 3) < 1e-9, String(diag.value && diag.value.spectralRadius))
    const nonSquare = await k('operator', { matrix: [[1, 2, 3]] })
    assert('非方阵 → 报错', nonSquare.ok === false, JSON.stringify(nonSquare.error || '').slice(0, 80))
  }

  console.log('-- 证明检查 --')
  {
    const valid = await k('proofcheck', { premises: [[1]], proofSteps: [{ clauses: [[1]] }] })
    assert('有效证明步骤', valid.ok === true && valid.value && valid.value.valid === true, JSON.stringify(valid.value && valid.value.valid))
    const invalid = await k('proofcheck', { premises: [[1]], proofSteps: [{ clauses: [[2]] }] })
    assert('无效步骤被拒', invalid.ok === true && invalid.value && invalid.value.valid === false, JSON.stringify(invalid.value && invalid.value.valid))
  }

  console.log('-- 表示论（置换群量）--')
  {
    const c3 = await k('grouprep', { generators: [[1, 2, 0]] })
    assert('3-循环生成的群阶 = 3', c3.ok === true && c3.value && c3.value.order === 3, String(c3.value && c3.value.order))
    assert('作用可迁', c3.ok === true && c3.value && c3.value.transitive === true, JSON.stringify(c3.value && c3.value.transitive))
    const s2 = await k('grouprep', { generators: [[1, 0, 2]] })
    assert('交换生成 S2 阶 = 2', s2.ok === true && s2.value && s2.value.order === 2, String(s2.value && s2.value.order))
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
