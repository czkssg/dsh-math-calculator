/** 内核 W1：多项式代数（algebra）。
 *
 * factor / gcd / lcm / apart / resultant / discriminant / ratroots /
 * ineq（多项式不等式）/ poly_add / poly_mul / poly_div / param_solve。
 * 补的是 56 领域里的 #3 代数。
 *
 * 断言用独立锚点：手算的因式、结式、判别式、有理根与不等式解集。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w1-'))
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
const text = (r) => (r && r.value && typeof r.value.value === 'string' ? r.value.value : '')

try {
  console.log('-- 1. factor（因式分解）--')
  {
    const r = await run({ operation: 'kernel', capability: 'algebra', op: 'factor', expr: 'x^2-1' })
    assert('x^2-1 → (x - 1)*(x + 1)', r.ok === true && text(r).includes('x - 1') && text(r).includes('x + 1'), text(r))
    assert('标记 changed=true', r.ok === true && r.value && r.value.changed === true, String(r.value && r.value.changed))
    const same = await run({ operation: 'kernel', capability: 'algebra', op: 'factor', expr: 'x^2-2' })
    assert('不可分解时 changed=false', same.ok === true && same.value && same.value.changed === false, String(same.value && same.value.changed))
  }

  console.log('-- 2. gcd / lcm --')
  {
    const g = await run({ operation: 'kernel', capability: 'algebra', op: 'gcd', polyA: 'x^2-1', polyB: 'x-1' })
    assert('gcd(x^2-1, x-1) = x - 1', g.ok === true && text(g).replace(/ /g, '') === 'x-1', text(g))
    const l = await run({ operation: 'kernel', capability: 'algebra', op: 'lcm', polyA: 'x^2-1', polyB: 'x-1' })
    assert('lcm = x**2 - 1', l.ok === true && text(l).replace(/ /g, '') === 'x**2-1', text(l))
  }

  console.log('-- 3. apart（部分分式）--')
  {
    const r = await run({ operation: 'kernel', capability: 'algebra', op: 'apart', expr: '1/(x^2-1)', var: 'x' })
    const t = text(r).replace(/ /g, '')
    assert('1/(x^2-1) → 1/(2(x-1)) - 1/(2(x+1))', r.ok === true && t.includes('1/(2*(x-1))') && t.includes('-1/(2*(x+1))'), text(r))
  }

  console.log('-- 4. resultant / discriminant --')
  {
    const res = await run({ operation: 'kernel', capability: 'algebra', op: 'resultant', polyA: 'x^2-1', polyB: 'x-2', var: 'x' })
    assert('Res(x^2-1, x-2) = 3', res.ok === true && res.value && res.value.numeric === 3, String(res.value && res.value.numeric))
    const dis = await run({ operation: 'kernel', capability: 'algebra', op: 'discriminant', expr: 'x^2-4', var: 'x' })
    assert('Disc(x^2-4) = 16', dis.ok === true && dis.value && dis.value.numeric === 16, String(dis.value && dis.value.numeric))
  }

  console.log('-- 5. ratroots（有理根）--')
  {
    const r = await run({ operation: 'kernel', capability: 'algebra', op: 'ratroots', expr: '2*x^2-3*x+1', var: 'x' })
    const roots = (r.value && r.value.roots) || []
    const flat = JSON.stringify(roots)
    assert('2x^2-3x+1 的有理根 = 1/2 与 1', r.ok === true && flat === '[["1/2",1],["1",1]]', flat)
    assert('计数字段 count=2', r.ok === true && r.value && r.value.count === 2, String(r.value && r.value.count))
    const none = await run({ operation: 'kernel', capability: 'algebra', op: 'ratroots', expr: 'x^2-2', var: 'x' })
    assert('x^2-2 无有理根', none.ok === true && String(none.value && none.value.value).includes('无有理根'), String(none.value && none.value.value))
  }

  console.log('-- 6. ineq（多项式不等式）--')
  {
    const r = await run({ operation: 'kernel', capability: 'algebra', op: 'ineq', expr: 'x^2-1>=0', var: 'x' })
    const t = text(r).replace(/ /g, '')
    assert('x^2-1>=0 → (-oo,-1]∪[1,oo)', r.ok === true && t.includes('Interval(-oo,-1)') && t.includes('Interval(1,oo)'), text(r))
    const inside = await run({ operation: 'kernel', capability: 'algebra', op: 'ineq', expr: 'x^2-1<0', var: 'x' })
    const ti = text(inside).replace(/ /g, '')
    assert('x^2-1<0 → (-1,1)', inside.ok === true && (ti.includes('Interval.open(-1,1)') || ti.includes('Interval(-1,1)')), text(inside))
  }

  console.log('-- 7. 多项式四则 --')
  {
    const add = await run({ operation: 'kernel', capability: 'algebra', op: 'poly_add', polyA: 'x+1', polyB: 'x-1' })
    assert('(x+1)+(x-1) = 2*x', add.ok === true && text(add).replace(/ /g, '') === '2*x', text(add))
    const mul = await run({ operation: 'kernel', capability: 'algebra', op: 'poly_mul', polyA: 'x+1', polyB: 'x-1' })
    assert('(x+1)(x-1) = x**2 - 1', mul.ok === true && text(mul).replace(/ /g, '') === 'x**2-1', text(mul))
    const div = await run({ operation: 'kernel', capability: 'algebra', op: 'poly_div', polyA: 'x^3-1', polyB: 'x-1', var: 'x' })
    const q = (div.value && div.value.quotient) || ''
    const rem = (div.value && div.value.remainder) || ''
    assert('(x^3-1)/(x-1) 商 x^2+x+1 余 0', div.ok === true && q.replace(/ /g, '') === 'x**2+x+1' && rem === '0', q + ' | ' + rem)
  }

  console.log('-- 8. param_solve（含参方程）--')
  {
    const r = await run({ operation: 'kernel', capability: 'algebra', op: 'param_solve', expr: 'a*x-1=0', var: 'x' })
    assert('a*x-1=0 → x = 1/a', r.ok === true && text(r).replace(/ /g, '') === '1/a', text(r))
  }

  console.log('-- 9. 拒绝路径（成对断言）--')
  {
    const badOp = await run({ operation: 'kernel', capability: 'algebra', op: 'nope', expr: 'x' })
    assert('未知 op → unknown_subcommand（不静默忽略）', badOp.ok === false && badOp.error && badOp.error.type === 'unknown_subcommand', JSON.stringify(badOp.error || '').slice(0, 90))
    const noExpr = await run({ operation: 'kernel', capability: 'algebra', op: 'factor' })
    assert('缺 expr → missing_params', noExpr.ok === false && noExpr.error && noExpr.error.type === 'missing_params', JSON.stringify(noExpr.error || '').slice(0, 90))
    const badIneq = await run({ operation: 'kernel', capability: 'algebra', op: 'ineq', expr: 'x^2-1', var: 'x' })
    assert('不等式缺比较符 → syntax', badIneq.ok === false && badIneq.error && badIneq.error.type === 'syntax', JSON.stringify(badIneq.error || '').slice(0, 90))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
  process.exit(0)
}
