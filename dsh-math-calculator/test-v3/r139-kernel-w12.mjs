/** 内核 W12：一阶逻辑与证明搜索（新能力 prover）+ 有限域 CSP（optimize 的 csp op 走内核）。
 *
 * 覆盖 56 领域 #12（一阶逻辑、归结证明、模型检验、CSP）与 #28（一阶归结、模型检验、证明搜索、反例生成）。
 * 锚点全部可独立核对，不拿另一引擎的结果当标准答案：
 * - 三段论：forall x. man(x)->mortal(x) 与 man(socrates) 蕴含 mortal(socrates)（归结必得空子句）；
 * - 全称例化 forall x. P(x) ⊢ P(a)；存在引入 P(a) ⊢ exists x. P(x)；换名 forall x.P(x) ⊢ forall y.P(y)；
 * - 反例：exists x.P(x) ⊬ forall x.P(x)（子句集饱和而无空子句）；
 * - 模型检验在域 {a,b} 上穷举 2^(谓词元组数) 个解释，反例必须给出真/假原子清单；
 * - 前提不可满足时必须标 vacuous（空真不等于结论被支持）；
 * - K3 三色可满足、K4 三色不可满足（图着色是 CSP 的标准锚点）。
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
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-w12-'))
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
const pv = (args) => run({ operation: 'kernel', capability: 'prover', ...args })
const opt = (args) => run({ operation: 'optimize', ...args })
const errType = (r) => (r && r.error && r.error.type ? r.error.type : '')
const val = (r, key) => (r && r.value ? r.value[key] : undefined)
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol

// ── 归结反证 ─────────────────────────────────────────────
const socrates = await pv({ op: 'resolve', premises: ['forall x. man(x) -> mortal(x)', 'man(socrates)'], conclusion: 'mortal(socrates)' })
assert('三段论：结论是前提的逻辑推论', val(socrates, 'valid') === true, String(val(socrates, 'valid')))
assert('三段论：numeric=1（归结导出空子句）', near(val(socrates, 'numeric'), 1, 1e-12))
assert('三段论：确实处理了子句（clauseCount>=3）', (val(socrates, 'clauseCount') || 0) >= 3, String(val(socrates, 'clauseCount')))
assert('三段论：给出归结步骤', Array.isArray(val(socrates, 'steps')) && val(socrates, 'steps').length > 0)

const wrong = await pv({ op: 'resolve', premises: ['forall x. man(x) -> mortal(x)'], conclusion: 'mortal(socrates)' })
assert('缺前提时不能证明（不猜）', val(wrong, 'valid') === false)
assert('缺前提时 numeric=0', near(val(wrong, 'numeric'), 0, 1e-12))

const lem = await pv({ op: 'resolve', premises: ['P(a) | ~P(a)'], conclusion: 'P(a) | ~P(a)' })
assert('排中律自证（前提取反得 P 与 ~P 两条单元子句）', val(lem, 'valid') === true)

const spec = await pv({ op: 'resolve', premises: ['forall x. P(x)'], conclusion: 'P(a)' })
assert('全称例化 forall x.P(x) ⊢ P(a)', val(spec, 'valid') === true)

const exist = await pv({ op: 'resolve', premises: ['P(a)'], conclusion: 'exists x. P(x)' })
assert('存在引入 P(a) ⊢ exists x.P(x)', val(exist, 'valid') === true)

const rename = await pv({ op: 'resolve', premises: ['forall x. P(x)'], conclusion: 'forall y. P(y)' })
assert('约束变量换名 forall x.P(x) ⊢ forall y.P(y)', val(rename, 'valid') === true)

const bad = await pv({ op: 'resolve', premises: ['exists x. P(x)'], conclusion: 'forall x. P(x)' })
assert('exists 不能推出 forall（子句集饱和）', val(bad, 'valid') === false)
assert('exists 推 forall 不给出反证步骤为空', (val(bad, 'stepCount') || 0) === 0, String(val(bad, 'stepCount')))

const parseErr = await pv({ op: 'resolve', premises: ['forall x P(x)'], conclusion: 'P(a)' })
assert('量词缺句点必须报 syntax', errType(parseErr) === 'syntax', errType(parseErr))
const noPremise = await pv({ op: 'resolve', conclusion: 'P(a)' })
assert('缺 premises 必须报 missing_params', errType(noPremise) === 'missing_params', errType(noPremise))
const badOp = await pv({ op: 'z3', premises: ['P(a)'] })
assert('未知 op 必须报 unknown_subcommand', errType(badOp) === 'unknown_subcommand', errType(badOp))

// ── 有限域模型检验 ───────────────────────────────────────
const mcOk = await pv({ op: 'model_check', premises: ['forall x. P(x) -> Q(x)', 'P(a)'], conclusion: 'Q(a)', domain: ['a', 'b'] })
assert('模型检验：蕴含在域 {a,b} 上成立', val(mcOk, 'valid') === true, JSON.stringify(val(mcOk, 'counterexample')))
assert('模型检验：穷举解释数为 2^4=16', (val(mcOk, 'interpretations') || 0) === 16, String(val(mcOk, 'interpretations')))

const mcCe = await pv({ op: 'model_check', premises: ['exists x. P(x)'], conclusion: 'forall x. P(x)', domain: ['a', 'b'] })
assert('模型检验：exists ⊬ forall 必须找到反例', val(mcCe, 'valid') === false)
const ce = val(mcCe, 'counterexample')
assert('反例含真原子 P(a)', ce && Array.isArray(ce.trueAtoms) && ce.trueAtoms.indexOf('P(a)') >= 0, JSON.stringify(ce))
assert('反例不含假原子 P(a)', ce && Array.isArray(ce.falseAtoms) && ce.falseAtoms.indexOf('P(a)') < 0)

const vac = await pv({ op: 'model_check', premises: ['P(a)', '~P(a)'], conclusion: 'Q(a)', domain: ['a'] })
assert('前提矛盾时标 vacuous', val(vac, 'vacuous') === true, String(val(vac, 'vacuous')))
assert('前提矛盾时空真不算证明（valid=false）', val(vac, 'valid') === false)

const bigDomain = await pv({ op: 'model_check', premises: ['P(a)'], conclusion: 'P(a)', domain: ['a', 'b', 'c', 'd', 'e', 'f'] })
assert('域超过 5 个元素必须报 invalid_argument（资源上限而非无解）', errType(bigDomain) === 'invalid_argument', errType(bigDomain))
const bigAtoms = await pv({ op: 'model_check', premises: ['R(a,b)', 'S(b,c)', 'T(c,a)'], conclusion: 'R(a,b)', domain: ['a', 'b', 'c'] })
assert('谓词元组超过 12 个必须报 invalid_argument（资源上限而非无解）', errType(bigAtoms) === 'invalid_argument', errType(bigAtoms))

// ── CSP（optimize 的 csp op 走内核）───────────────────────
const k3 = await opt({ op: 'csp', domains: { a: [0, 1, 2], b: [0, 1, 2], c: [0, 1, 2] }, cspConstraints: ['a != b', 'b != c', 'a != c'] })
assert('K3 三色可满足', near(val(k3, 'numeric'), 1, 1e-12), String(val(k3, 'numeric')))
assert('K3 给出一个合法着色', Array.isArray(val(k3, 'solutions')) && val(k3, 'solutions').length === 1, JSON.stringify(val(k3, 'solutions')))
const sol = (val(k3, 'solutions') || [])[0] || {}
assert('K3 解满足互不相同', sol.a !== sol.b && sol.b !== sol.c && sol.a !== sol.c, JSON.stringify(sol))

const k4 = await opt({ op: 'csp', domains: { a: [0, 1, 2], b: [0, 1, 2], c: [0, 1, 2], d: [0, 1, 2] }, cspConstraints: ['a != b', 'a != c', 'a != d', 'b != c', 'b != d', 'c != d'] })
assert('K4 三色不可满足', near(val(k4, 'numeric'), 0, 1e-12), String(val(k4, 'numeric')))
assert('K4 无解时 solutions 为空', Array.isArray(val(k4, 'solutions')) && val(k4, 'solutions').length === 0)

const cspMissing = await opt({ op: 'csp', cspConstraints: ['a != b'] })
assert('csp 缺 domains 必须报 missing_params', errType(cspMissing) === 'missing_params', errType(cspMissing))

// ── 回归守护：LP 分支不被 csp 抢走 ────────────────────────
const lp = await opt({ objective: 'profit', constraints: { wood: { max: 10 } }, lpVariables: { table: { wood: 2, profit: 3 } } })
assert('LP 仍走内置求解（不被 csp 分支吞掉）', typeof lp.result === 'string' && lp.result.indexOf('线性规划') >= 0, String(lp.result).slice(0, 80))
const lpBad = await opt({ objective: 'profit', constraints: { wood: { min: 100, max: 10 } }, lpVariables: { table: { wood: 2, profit: 3 } } })
assert('LP 无解仍报 no_solution', errType(lpBad) === 'no_solution', errType(lpBad))

console.log('')
console.log('  通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) {
  console.log('  失败项：')
  for (const f of fails) console.log('   - ' + f)
}
process.exit(fails.length > 0 ? 1 : 0)