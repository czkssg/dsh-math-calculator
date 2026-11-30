/** 压力测试暴露的求解、检索与线性代数缺陷（2026-12-01 真实语料模拟，第四批）。
 *
 * ## 缺陷 1：超越方程一律报「解不出来」
 *
 * 真实需求「合金在大气里衰减到一半要多久」→ solve 'exp(-0.005*t) = 0.5'，
 * 旧实现走 algebrite 的 nroots，抛 'nroots: polynomial?'，直接报 invalid_argument。
 * 而这类方程在工程推演里比多项式多得多（衰减、饱和、交点）。
 * 修法：nroots 失败后回落到数值扫描求根（三档窗口 + 二分 + 下溢伪根过滤），
 * 结果带 notice 说明这是数值解。
 *
 * ## 缺陷 2：公式检索的「必填」栏永远是「（无）」
 *
 * queryFormulas / searchFormulas 用的是 MiniSearch 的命中对象，而 storeFields
 * 不含 params，于是必填栏恒为（无）—— 与真正调用时报「缺必填参数 M、r」
 * 自相矛盾，AI 会照着「无必填」直接调，然后失败。
 * 修法：命中后按 id 回查原表。
 *
 * ## 缺陷 3：eigen 按 help 教的写法调用会内部崩溃
 *
 * help 的 linalg 主题写示例 {expression:'eigen([[2,0],[0,3]])'}，
 * 但 dispatch 的 eigen 只读 matrix；undefined 进到错误消息构造里
 * 碰 JSON.stringify(undefined).slice —— 直接抛 TypeError。
 * 修法：eigen 同时接受 matrix 与 expression 写法；缺参报 missing_params；
 * linalg 的错误消息对 undefined 做兜底。
 *
 * 锚点：0.5 的衰减时间 = ln2/0.005 = 138.6294361；x^2 = 2^x 的实根
 * -0.7666647 / 2 / 4；100e^(-t/5) - 20t e^(-t/5) = 0 的根 t = 5。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r153-'))
process.env.DSH_MATH_CALC_LOG = 'off'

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
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol
const nums = (r) => (Array.isArray(r && r.value) ? r.value.filter((v) => typeof v === 'number') : [])
const text = (r) => String(r && r.result !== undefined ? r.result : '')
const hasRoot = (r, want, tol) => nums(r).some((v) => near(v, want, tol))

console.log('\n超越方程走数值扫描')
{
  const r = await run({ operation: 'solve', expression: 'exp(-0.005*t) = 0.5' })
  assert('exp(-0.005t)=0.5 解得 138.6294', r.ok === true && hasRoot(r, Math.log(2) / 0.005, 1e-3), JSON.stringify(nums(r)))
  assert('并声明这是数值解', r.ok === true && /数值/.test(String(r.notice || '') + text(r)), String(r.notice || text(r)).slice(0, 80))
}
{
  const r = await run({ operation: 'solve', expression: 'x^2 = 2^x' })
  const got = nums(r)
  assert('x^2=2^x 给出 3 个实根', r.ok === true && got.length === 3, JSON.stringify(got))
  assert('含负根 -0.7667', hasRoot(r, -0.7666646959, 1e-4), JSON.stringify(got))
  assert('含根 2 与 4', hasRoot(r, 2, 1e-6) && hasRoot(r, 4, 1e-4), JSON.stringify(got))
}
{
  const r = await run({ operation: 'solve', expression: '100*e^(-t/5) - 20*t*e^(-t/5) = 0' })
  assert('极值方程解得 t=5', r.ok === true && hasRoot(r, 5, 1e-6), JSON.stringify(nums(r)))
}
{
  const r = await run({ operation: 'solve', expression: 'exp(x) + 1 = 0' })
  assert('无实根时明确报错而不是编一个', r.ok === false && /没扫到实根|解不出来/.test(String(r.error && r.error.message)), String(r.error && r.error.message))
}

console.log('\n多项式精确解不退化')
{
  const r = await run({ operation: 'solve', expression: '2*x + 4 = 10' })
  assert('2x+4=10 → 3', r.ok === true && nums(r).length === 1 && near(nums(r)[0], 3, 1e-9), JSON.stringify(nums(r)))
  assert('精确解不挂数值解的提示', r.ok === true && !/数值扫描/.test(String(r.notice || '')), String(r.notice || ''))
}
{
  const r = await run({ operation: 'solve', expression: 'x^2 - 5*x + 6 = 0' })
  assert('x^2-5x+6=0 → 2 与 3', r.ok === true && hasRoot(r, 2, 1e-9) && hasRoot(r, 3, 1e-9), JSON.stringify(nums(r)))
}
{
  const r = await run({ operation: 'solve', expression: '200000 = 0.3*x' })
  assert('小数系数仍解得 666666.7（第三批回归）', r.ok === true && hasRoot(r, 200000 / 0.3, 1e-4), JSON.stringify(nums(r)))
  const s = await run({ operation: 'solve', expression: '50000*p = 0.5*1.2e8' })
  assert('科学计数法仍解得 1200（第三批回归）', s.ok === true && hasRoot(s, 1200, 1e-9), JSON.stringify(nums(s)))
}

console.log('\n公式检索的必填栏')
{
  const r = await run({ operation: 'formulas', query: '逃逸速度', limit: 3 })
  const body = text(r)
  assert('命中 escape_velocity', r.ok === true && /escape_velocity/.test(body), body.slice(0, 120))
  assert('必填栏列出 M、r', /必填:\s*M[^\n]*r|必填:\s*r[^\n]*M/.test(body), body.slice(0, 300))
  assert('不再自称无必填', !/必填:\s*（无）/.test(body), body.slice(0, 300))
  assert('可选栏仍有 G 的默认值', /可选:[^\n]*G=/.test(body), body.slice(0, 300))
}
{
  const r = await run({ operation: 'formulas', query: 'zzzz不存在的公式' })
  assert('零命中仍然零命中（不因回查原表而变宽）', r.ok === true && !/escape_velocity/.test(text(r)), text(r).slice(0, 80))
}

console.log('\neigen 的两种写法与缺参')
{
  const a = await run({ operation: 'eigen', matrix: [[2, 0], [0, 3]] })
  const b = await run({ operation: 'eigen', expression: 'eigen([[2,0],[0,3]])' })
  assert('matrix 写法得到 2、3', a.ok === true && hasRoot(a, 2, 1e-9) && hasRoot(a, 3, 1e-9), JSON.stringify(nums(a)))
  assert('expression 写法得到同样的 2、3', b.ok === true && JSON.stringify(nums(b)) === JSON.stringify(nums(a)), JSON.stringify(nums(b)))
}
{
  const r = await run({ operation: 'eigen' })
  assert('缺参报 missing_params 而不是内部崩溃', r.ok === false && String(r.error && r.error.type).indexOf('internal') !== 0 && r.error && r.error.type === 'missing_params', String(r.error && r.error.type))
  const bad = await run({ operation: 'eigen', matrix: 'oops' })
  assert('非数组矩阵报 invalid_argument', bad.ok === false && bad.error && bad.error.type === 'invalid_argument', String(bad.error && bad.error.type))
  assert('错误消息不出现 TypeError 字样', !/Cannot read properties/.test(String((bad.error && bad.error.message) || '') + String((bad.error && bad.error.hint) || '')), String(bad.error && bad.error.message))
}

console.log('\n矩阵入口的可用性（help 的 linalg 主题）')
{
  const r = await run({ operation: 'matrix', matrix: [[2, 3], [1, -1]] })
  const body = text(r)
  assert('matrix 给出秩 2', r.ok === true && /秩 2/.test(body), body.slice(0, 100))
  assert('matrix 给出行列式 -5', r.ok === true && /-5/.test(body), body.slice(0, 160))
  const s = await run({ operation: 'system', matrix: [[2, 3], [1, -1]], vector: [18, 1] })
  const sol = s.ok === true && s.value && Array.isArray(s.value.solution) ? s.value.solution : []
  assert('system 解出 4.2 与 3.2', s.ok === true && near(sol[0], 4.2, 1e-9) && near(sol[1], 3.2, 1e-9), JSON.stringify(s.value))
}

console.log('')
const total = pass + fails.length
if (fails.length > 0) {
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
console.log('通过 ' + pass + '，失败 0（共 ' + total + ' 项）')
process.exit(0)
