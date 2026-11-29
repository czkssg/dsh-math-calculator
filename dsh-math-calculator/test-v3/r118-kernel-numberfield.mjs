/** 内核 M12：代数数域（判别式 / 整数环基 / 素理想分解 / Pell / 类数 / 基本单位）。
 *
 * 独立锚点全部来自教科书：Q(sqrt5) 判别式 5、整数环基 [[2,0],[1,1]]/2；
 * (2) 惰性、(5) 分歧；x^2-5y^2=1 最小解 (9,4)；h(-20)=2、h(-23)=3；
 * Q(sqrt5) 基本单位 (3+sqrt5)/2，Q(sqrt2) 是 3+2sqrt2。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-m12-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const toolMod = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const tool = toolMod.mathExecuteTool

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
const k = (args) => tool.execute({ operation: 'kernel', capability: 'numberfield', ...args }, {})
const text = (r) => (typeof r.result === 'string' ? r.result : String(r.result ?? ''))

try {
  console.log('-- 不变量 --')
  {
    const r = await k({ op: 'invariants', poly: 'x^2-5' })
    assert('Q(sqrt5) 判别式为 5', r.ok === true && r.value?.discriminant === 5, String(r.value?.discriminant))
    assert('Q(sqrt5) 整数环基是半整数基', /Submodule/.test(String(r.value?.ring_basis ?? '')), text(r).slice(0, 80))
    assert('二次域标记为实二次域', r.value?.kind === '实二次域', String(r.value?.kind))
  }
  {
    const r = await k({ op: 'invariants', poly: 'x^3-x-1' })
    assert('x^3-x-1 判别式为 -23', r.ok === true && r.value?.discriminant === -23, String(r.value?.discriminant))
    assert('三次域不标二次类型', r.value?.kind === undefined, String(r.value?.kind))
  }

  console.log('-- 素理想分解 --')
  {
    const r = await k({ op: 'factor_prime', poly: 'x^2-5', primeP: 2 })
    assert('(2) 惰性', r.ok === true && r.value?.inert === true, text(r).slice(0, 80))
    assert('(2) 的剩余次数 f=2', r.value?.decomposition?.[0]?.f === 2, String(r.value?.decomposition?.[0]?.f))
  }
  {
    const r = await k({ op: 'factor_prime', poly: 'x^2-5', primeP: 5 })
    assert('(5) 分歧', r.ok === true && r.value?.ramified === true, text(r).slice(0, 80))
    assert('(5) 的分歧指数 e=2', r.value?.decomposition?.[0]?.e === 2, String(r.value?.decomposition?.[0]?.e))
  }
  {
    const r = await k({ op: 'factor_prime', poly: 'x^2-5', primeP: 11 })
    assert('(11) 完全分裂', r.ok === true && r.value?.split === true, text(r).slice(0, 80))
  }

  console.log('-- Pell --')
  {
    const r = await k({ op: 'pell', poly: 'x^2-5' })
    assert('x^2-5y^2=1 最小解 (9,4)', r.ok === true && r.value?.x === 9 && r.value?.y === 4,
      String(r.value?.x) + '/' + String(r.value?.y))
    assert('Pell 残差为 0', r.value?.residual === 0, String(r.value?.residual))
  }
  {
    const r = await k({ op: 'pell', poly: 'x^2-2' })
    assert('x^2-2y^2=1 最小解 (3,2)', r.ok === true && r.value?.x === 3 && r.value?.y === 2,
      String(r.value?.x) + '/' + String(r.value?.y))
  }

  console.log('-- 类数 --')
  {
    const r = await k({ op: 'class_number', poly: 'x^2+5' })
    assert('h(-20)=2', r.ok === true && r.value?.class_number === 2, String(r.value?.class_number))
  }
  {
    const r = await k({ op: 'class_number', poly: 'x^2+x+6' })
    assert('h(-23)=3（非 x^2-d 形式也能识别）', r.ok === true && r.value?.class_number === 3,
      String(r.value?.class_number))
  }

  console.log('-- 基本单位 --')
  {
    const r = await k({ op: 'units', poly: 'x^2-5' })
    assert('Q(sqrt5) 基本单位是半整数 (3+sqrt5)/2', r.ok === true && r.value?.half_integer === true,
      String(r.value?.unit))
    assert('半整数形式的分子为 3', r.value?.x === 3, String(r.value?.x))
  }
  {
    const r = await k({ op: 'units', poly: 'x^2-2' })
    assert('Q(sqrt2) 基本单位是 3+2sqrt2', r.ok === true && r.value?.x === 3 && r.value?.y === 2,
      String(r.value?.unit))
    assert('整数形式不标半整数', r.value?.half_integer === false, String(r.value?.half_integer))
  }
  {
    const r = await k({ op: 'units', poly: 'x^2+1' })
    assert('Q(sqrt-1) 单位群阶数 4', r.ok === true && r.value?.unit_count === 4, String(r.value?.unit_count))
  }

  console.log('-- 边界 --')
  {
    const r = await k({ op: 'pell', poly: 'x^2+5' })
    assert('虚二次域求 Pell 应拒绝', r.ok === false, text(r).slice(0, 80))
  }
  {
    const r = await k({ op: 'class_number', poly: 'x^2-5' })
    assert('实二次域类数明确报未实现', r.ok === false && /实二次域/.test(text(r)), text(r).slice(0, 80))
  }
  {
    const r = await k({ op: 'invariants' })
    assert('缺 poly 应拒绝', r.ok === false, text(r).slice(0, 60))
  }
  {
    const r = await k({ op: 'bogus', poly: 'x^2-5' })
    assert('未知 op 应拒绝', r.ok === false, text(r).slice(0, 60))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { console.log('失败：\n' + fails.join('\n')); process.exit(1) }
  process.exit(0)
}
