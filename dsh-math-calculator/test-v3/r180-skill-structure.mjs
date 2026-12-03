/**
 * r180-skill-structure.mjs —— 技能文件结构守护。
 *
 * 为什么：SKILL.md 曾到 14991/15000（几乎写不进新功能），现已拆成 SKILL.md + reference/。
 * 拆完必须有闸，防四类回归：
 *   a) SKILL 又长回去  b) 引用 reference 悬空/空文件  c) 写死数字漂移  d) reference 夹带不存在的 operation
 * 守护只保下限：数字一律与实测比对，不写死条数。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const home = mkdtempSync(join(tmpdir(), 'dsh-skill-struct-'))
process.env.DSH_MATH_CALC_HOME = home

const { mathExecuteTool } = await import(pathToFileURL(join(root, 'lib/index.js')).href)
const operations = mathExecuteTool.parameters.properties.operation.enum
const formulas = JSON.parse(readFileSync(join(root, 'src/data/formulas.json'), 'utf8'))
const help = JSON.parse(readFileSync(join(root, 'src/data/help.json'), 'utf8'))
const systems = JSON.parse(readFileSync(join(root, 'src/data/systems.json'), 'utf8'))
const sysCount = Array.isArray(systems) ? systems.length : (systems && Array.isArray(systems.systems) ? systems.systems.length : 0)

const skillsDir = join(root, 'skills/world-deduction')
const skillPath = join(skillsDir, 'SKILL.md')
const refDir = join(skillsDir, 'reference')
const readN = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

const KERNEL = new Set(['integrate','differentiate','simplify','solve','dsolve','series','limit','linalg','stats','optimize','root_find','number_theory','fft','ode_num','special','combinatorics','markov','fractal','nonparam','sysid','tensor','omp','integral_eq','fuzzy','control','order','optimal_control','queue','decomp','graph_alg','prover','survival','kriging','kalman','sensitivity','doe','mcmc','logic','lqr','causal','ml','fem','actuarial','crypto','finance','game','dynamics','info','signalproc','lie','diffgeom','complex','econometrics','proof','groebner','category','homology','operator','proofcheck','grouprep','health','capabilities','algebra','specfun','timeseries','transform','numethods','geometry','misc'])
const ERR = new Set(['unknown_subcommand','missing_params','invalid_argument','no_solution','syntax_error','internal_error','resource_exhausted','timeout','unavailable'])
const TOOL = new Set(['math_execute'])

// 内核能力数：括号匹配取 CAPABILITIES 块，再数顶层能力（每个能力值都是 {…}）。
function kernelCapCount() {
  const py = readFileSync(join(root, 'kernel/localmath_kernel.py'), 'utf8')
  const m = /CAPABILITIES\s*=\s*\{/.exec(py)
  if (!m) return null
  let i = m.index + m[0].length
  let depth = 1
  let inStr = false
  let esc = false
  while (i < py.length && depth > 0) {
    const c = py[i]
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false }
    else { if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') depth-- }
    i++
  }
  const block = py.slice(m.index + m[0].length, i - 1)
  return (block.match(/^\s{4}"([^"]+)"\s*:\s*\{/gm) || []).length
}
const capCount = kernelCapCount()

function suspicious(corpus) {
  const known = new Set(operations)
  const cand = new Set()
  for (const m of corpus.matchAll(/`([a-z_][a-z0-9_]*)`/g)) cand.add(m[1])
  return [...cand].filter((w) => !known.has(w) && !KERNEL.has(w) && !ERR.has(w) && !TOOL.has(w) && /^[a-z]+(_[a-z]+)+$/.test(w))
}

function analyze(skill, refTexts) {
  const problems = []
  if (skill.length >= 15000) problems.push('SKILL 超长 ' + skill.length)
  const grab = (re) => { const m = re.exec(skill); return m ? Number(m[1]) : null }
  const opsN = grab(/(\d+)\s*个\s*operation/)
  if (opsN !== null && opsN !== operations.length) problems.push('operation 数 ' + opsN + ' != ' + operations.length)
  const helpN = grab(/(\d+)\s*节/)
  if (helpN !== null && helpN !== help.length) problems.push('help 节数 ' + helpN + ' != ' + help.length)
  const fN = grab(/(\d+)\s*条公式/)
  if (fN !== null && fN !== formulas.length) problems.push('公式数 ' + fN + ' != ' + formulas.length)
  const sysN = grab(/(\d+)\s*条推演链/)
  if (sysN !== null && sysN !== sysCount) problems.push('推演链 ' + sysN + ' != ' + sysCount)
  const capN = grab(/(\d+)\s*个(?:内核)?能力/)
  if (capN !== null && capCount !== null && capN !== capCount) problems.push('能力数 ' + capN + ' != ' + capCount)
  for (const m of skill.matchAll(/reference\/([A-Za-z0-9._-]+\.md)/g)) {
    const p = join(refDir, m[1])
    if (!existsSync(p) || readN(p).trim().length === 0) problems.push('引用悬空 ' + m[1])
  }
  const s = suspicious([skill, ...refTexts].join('\n'))
  if (s.length) problems.push('可疑 operation ' + s.join(','))
  return problems
}

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name) } else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

const skill = readN(skillPath)
const refFiles = existsSync(refDir) ? readdirSync(refDir).filter((f) => f.endsWith('.md')) : []
const refTexts = refFiles.map((f) => readN(join(refDir, f)))

console.log('-- r180 技能文件结构守护 --')
assert('SKILL.md 存在', existsSync(skillPath))
assert('SKILL 长度 < 15000', skill.length < 15000, skill.length + ' 字符（余 ' + (15000 - skill.length) + '）')
assert('reference 目录有 .md', refFiles.length > 0, String(refFiles.length))
const realProblems = analyze(skill, refTexts)
assert('真实技能文件通过结构检查', realProblems.length === 0, realProblems.join(' | '))
assert('内核能力数可解析（>0）', typeof capCount === 'number' && capCount > 0, String(capCount))
const skillCapN = (/(\d+)\s*个(?:内核)?能力/.exec(skill) || [])[1]
assert('SKILL 写的能力数 = 实测 ' + capCount, skillCapN !== undefined && Number(skillCapN) === capCount, String(skillCapN))
for (const f of refFiles) assert('reference/' + f + ' 被 SKILL 引用', skill.includes('reference/' + f))
const bad1 = analyze(skill.replace(/(\d+)\s*个\s*operation/, '999 个 operation'), refTexts)
assert('成对：operation 数写错能被抓', bad1.some((p) => p.indexOf('operation 数') >= 0), JSON.stringify(bad1))
const bad2 = analyze(skill + '\n[reference/nope-xyz.md](reference/nope-xyz.md)', refTexts)
assert('成对：引用悬空能被抓', bad2.some((p) => p.indexOf('引用悬空') >= 0), JSON.stringify(bad2))
const bad3 = analyze(skill + '\n`not_a_real_op_name`', refTexts)
assert('成对：可疑 operation 能被抓', bad3.some((p) => p.indexOf('可疑 operation') >= 0), JSON.stringify(bad3))
const bad4 = analyze(skill.replace(/(\d+)\s*个(?:内核)?能力/, '999 个能力'), refTexts)
assert('成对：能力数写错能被抓', bad4.some((p) => p.indexOf('能力数') >= 0), JSON.stringify(bad4))

rmSync(home, { recursive: true, force: true })
console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const f of fails) console.log('  - ' + f) }
process.exit(fails.length === 0 ? 0 : 1)
