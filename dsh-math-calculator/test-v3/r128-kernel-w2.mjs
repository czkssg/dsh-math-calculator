/** 内核 W2：数论与特殊函数补全。
 *
 * number_theory 扩：crt / contfrac / legendre / jacobi / primroot / dlog / diophantine。
 * specfun 新：zeta / hyper（超几何）/ elliptic_k / elliptic_f / lambertw。
 * 补的是 56 领域里的 #1 算术与数系、#2 特殊函数。
 *
 * 断言用独立锚点：手算同余解、连分数展开、勒让德符号、ζ(2)=π²/6、1F1(1;1;1)=e。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w2-'))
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
const near = (r, expected, tol) => Number.isFinite(r) && Math.abs(r - expected) <= tol
const nt = (args) => run({ operation: 'kernel', capability: 'number_theory', ...args })
const sf = (args) => run({ operation: 'kernel', capability: 'specfun', ...args })

try {
  console.log('-- 1. CRT（中国剩余定理）--')
  {
    const r = await nt({ op: 'crt', moduli: [3, 5], residues: [2, 3] })
    assert('x≡2(3), x≡3(5) → 8 mod 15', r.ok === true && text(r) === 'x ≡ 8 (mod 15)' && r.value.numeric === 8, text(r))
    assert('modulus 字段 = 15', r.ok === true && r.value.modulus === 15, String(r.value && r.value.modulus))
    const lenBad = await nt({ op: 'crt', moduli: [3, 5], residues: [2] })
    assert('长度不等 → missing_params', lenBad.ok === false && lenBad.error && lenBad.error.type === 'missing_params', JSON.stringify(lenBad.error || '').slice(0, 80))
  }

  console.log('-- 2. contfrac（连分数）--')
  {
    const r = await nt({ op: 'contfrac', expr: 'sqrt(2)', k: 6 })
    assert('sqrt(2) → [1; 2,2,2,2,2]', r.ok === true && text(r).replace(/ /g, '') === '[1;2,2,2,2,2]', text(r))
    const q = await nt({ op: 'contfrac', expr: '355/113' })
    assert('355/113 → [3; 7, 16]', q.ok === true && text(q).replace(/ /g, '') === '[3;7,16]', text(q))
    assert('有理数 precision=exact', q.ok === true && q.value.precision === 'exact', String(q.value && q.value.precision))
  }

  console.log('-- 3. legendre / jacobi（二次剩余）--')
  {
    const lg = await nt({ op: 'legendre', m: 2, n: 7 })
    assert('(2|7) = 1', lg.ok === true && text(lg) === '1', text(lg))
    const non = await nt({ op: 'legendre', m: 3, n: 7 })
    assert('(3|7) = -1', non.ok === true && text(non) === '-1', text(non))
    const jc = await nt({ op: 'jacobi', m: 2, n: 15 })
    assert('(2|15) = 1', jc.ok === true && text(jc) === '1', text(jc))
  }

  console.log('-- 4. primroot / dlog（原根与离散对数）--')
  {
    const g = await nt({ op: 'primroot', n: 7 })
    assert('7 的最小原根 = 3', g.ok === true && text(g) === '3', text(g))
    const six = await nt({ op: 'primroot', n: 6 })
    assert('6 = 2·3 有原根 5（按定理不是凭直觉）', six.ok === true && text(six) === '5', text(six))
    const none = await nt({ op: 'primroot', n: 8 })
    assert('8 无原根 → no_solution', none.ok === false && none.error && none.error.type === 'no_solution', JSON.stringify(none.error || '').slice(0, 90))
    const d = await nt({ op: 'dlog', a: 3, b: 6, n: 7 })
    assert('3^x ≡ 6 (mod 7) → x = 3', d.ok === true && text(d) === '3', text(d))
    const bad = await nt({ op: 'dlog', a: 2, b: 3, n: 4 })
    assert('无解离散对数 → no_solution', bad.ok === false && bad.error && bad.error.type === 'no_solution', JSON.stringify(bad.error || '').slice(0, 90))
  }

  console.log('-- 5. diophantine（丢番图）--')
  {
    const r = await nt({ op: 'diophantine', expr: 'x^2+y^2=25', vars: ['x', 'y'] })
    assert('x^2+y^2=25 有 12 组整数解', r.ok === true && r.value.count === 12, String(r.value && r.value.count))
    assert('解集含 (3, 4)', r.ok === true && text(r).includes('(3, 4)'), text(r))
    assert('超过 10 组时标注总数', r.ok === true && text(r).includes('共 12 组'), text(r))
  }

  console.log('-- 6. number_theory 旧分支未退步 --')
  {
    const f = await nt({ op: 'factor', n: 360 })
    assert('360 = 2^3 × 3^2 × 5', f.ok === true && text(f) === '360 = 2^3 × 3^2 × 5', text(f))
    const phi = await nt({ op: 'totient', n: 36 })
    assert('φ(36) = 12', phi.ok === true && phi.value.numeric === 12, String(phi.value && phi.value.numeric))
  }

  console.log('-- 7. zeta（黎曼 ζ）--')
  {
    const two = await sf({ op: 'zeta', expr: '2' })
    assert('ζ(2) = π²/6', two.ok === true && text(two).replace(/ /g, '') === 'pi**2/6', text(two))
    assert('ζ(2) ≈ 1.644934', two.ok === true && near(two.value.numeric, 1.6449340668, 1e-9), String(two.value && two.value.numeric))
    const neg = await sf({ op: 'zeta', expr: '-1' })
    assert('ζ(-1) = -1/12', neg.ok === true && text(neg).replace(/ /g, '') === '-1/12', text(neg))
    const pole = await sf({ op: 'zeta', expr: '1' })
    assert('ζ(1) 发散 → no_solution（不硬给值）', pole.ok === false && pole.error && pole.error.type === 'no_solution', JSON.stringify(pole.error || '').slice(0, 90))
  }

  console.log('-- 8. hyper / elliptic / lambertw --')
  {
    const h = await sf({ op: 'hyper', polyA: '1', polyB: '1', point: 1 })
    assert('1F1(1;1;1) = e', h.ok === true && text(h) === 'E' && near(h.value.numeric, Math.E, 1e-12), text(h) + ' ' + String(h.value && h.value.numeric))
    const k = await sf({ op: 'elliptic_k', modulus: 0.5 })
    assert('K(1/2) ≈ 1.854075', k.ok === true && near(k.value.numeric, 1.8540746773, 1e-9), String(k.value && k.value.numeric))
    const w = await sf({ op: 'lambertw', expr: '1' })
    assert('W(1) ≈ 0.567143', w.ok === true && near(w.value.numeric, 0.5671432904, 1e-9), String(w.value && w.value.numeric))
  }

  console.log('-- 9. 拒绝路径 --')
  {
    const badOp = await sf({ op: 'nope' })
    assert('specfun 未知 op → unknown_subcommand', badOp.ok === false && badOp.error && badOp.error.type === 'unknown_subcommand', JSON.stringify(badOp.error || '').slice(0, 90))
    const noKey = await sf({ op: 'zeta' })
    assert('specfun 缺参数 → missing_params', noKey.ok === false && noKey.error && noKey.error.type === 'missing_params', JSON.stringify(noKey.error || '').slice(0, 90))
    const ntBad = await nt({ op: 'nope', n: 7 })
    assert('number_theory 未知 op → unknown_subcommand', ntBad.ok === false && ntBad.error && ntBad.error.type === 'unknown_subcommand', JSON.stringify(ntBad.error || '').slice(0, 90))
  }
} finally {
  console.log('\n通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
  process.exit(0)
}
