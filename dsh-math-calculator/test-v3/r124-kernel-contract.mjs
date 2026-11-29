/** 内核契约一致性：声明的参数名、实现真正读取的键、工具白名单、参数 schema 四者对得上。
 *
 * 为什么需要这一套：能力声明（CAPABILITIES 的 params）是 AI 唯一能查到的参数名来源，
 * 而工具侧还有 kernelKeys 白名单与 PARAMETER_SPEC 两处独立清单。任何一处漏改，
 * 表现都是「参数被静默丢弃、回落到默认值」——测试仍会绿，只有人肉调用才发现。
 * 本套件把四处对齐做成断言，任何一边改了名而其余没跟上就红。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pythonProbe = spawnSync(process.env['LOCALMATH_PYTHON'] ?? 'python', ['--version'], { encoding: 'utf8', timeout: 10000 })
if (pythonProbe.status !== 0) {
  console.log('  skip 本机无 Python，内核契约测试跳过')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-kernel-contract-'))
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

const pySrc = readFileSync(join(root, 'kernel/localmath_kernel.py'), 'utf8')
const distSrc = readFileSync(join(root, 'src/dispatch.ts'), 'utf8')
const toolSrc = readFileSync(join(root, 'src/tool.ts'), 'utf8')

// 1) 静态能力表：能力名 → 声明参数（保留 ? 后缀）
// 条目有单行（params 与 domain 同行）与多行两种写法，按能力名切段再取段内 params。
const caps = new Map()
const capSegs = pySrc.split(/^    "([a-z_0-9]+)": \{"domain": /m)
for (let i = 1; i < capSegs.length; i += 2) {
  const pm = capSegs[i + 1].match(/"params": \[([^\]]*)\]/)
  if (!pm) continue
  caps.set(capSegs[i], pm[1].split(',').map((s) => s.trim().replace(/"/g, '')).filter(Boolean))
}

// 2) 实现真正读的键：need(args, "x") / args.get("x") / args["x"]（引号单双都认）
//
// 能力常把解析委托给私有 helper（_w8_names(args)、_doe_full(args)、_sensitivity_sobol(args)…），
// 只扫 cap_ 函数体会把这些参数误判成「声明了却不读」。所以对「显式传 args 的调用」做有限层展开，
// 让检查认的是「这个能力实际消费了哪些键」，而不是「这些键写在第几行」。
const fnBodies = new Map()
const fnSegs = pySrc.split(/^def ([a-z_0-9]+)\(/m)
for (let i = 1; i < fnSegs.length; i += 2) {
  const rest = fnSegs[i + 1] || ''
  const cut = rest.search(/^def /m)
  fnBodies.set(fnSegs[i], cut === -1 ? rest : rest.slice(0, cut))
}
const READ_PATTERNS = [
  /need\(args,\s*['"]([^'"]+)['"]/g,
  /args\.get\(\s*['"]([^'"]+)['"]/g,
  /args\[\s*['"]([^'"]+)['"]\s*\]/g,
]
function readsIn(body) {
  const got = new Set()
  for (const re of READ_PATTERNS) for (const mm of body.matchAll(re)) got.add(mm[1])
  return got
}
const implReads = new Map()
for (const [fnName, fnBody] of fnBodies) {
  if (!fnName.startsWith('cap_')) continue
  const got = new Set()
  const seen = new Set([fnName])
  let level = [fnBody]
  for (let depth = 0; depth < 4 && level.length; depth += 1) {
    const next = []
    for (const body of level) {
      for (const key of readsIn(body)) got.add(key)
      for (const mm of body.matchAll(/([a-z_0-9]+)\(\s*args\b/g)) {
        if (seen.has(mm[1])) continue
        seen.add(mm[1])
        const helperBody = fnBodies.get(mm[1])
        if (helperBody) next.push(helperBody)
      }
      // 字典分派：cap_kalman/cap_ml 把处理器放进 handlers/dispatch 表，
      // helper 名以裸标识符出现（'linear': _kalman_linear），没有 name(args 的字面调用。
      for (const mm of body.matchAll(/\b([_a-z][a-z_0-9]*)\b/g)) {
        const bare = mm[1]
        if (seen.has(bare) || bare.startsWith('cap_') || !fnBodies.has(bare)) continue
        seen.add(bare)
        next.push(fnBodies.get(bare))
      }
    }
    level = next
  }
  implReads.set(fnName.slice(4), got)
}

// 3) 白名单与参数 schema
const km = distSrc.match(/kernelKeys\s*=\s*new Set\(\[([\s\S]*?)\]\)/)
const keys = new Set(km ? [...km[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]) : [])
const tm = toolSrc.match(/PARAMETER_SPEC[^=]*=\s*\{([\s\S]*?)\n\}/)
const spec = new Set(tm ? [...tm[1].matchAll(/^\s{2}([A-Za-z0-9_]+)\s*:\s*\{/gm)].map((m) => m[1]) : [])

console.log('-- 静态契约 --')
const totalEntries = [...pySrc.matchAll(/^    "([a-z_0-9]+)": \{"domain"/gm)].length
assert('能力表解析完整（不漏条目）', caps.size === totalEntries && totalEntries >= 56, '解析 ' + caps.size + ' / 条目 ' + totalEntries)
const noImpl = [...caps.keys()].filter((n) => !implReads.has(n))
assert('每个能力都有 cap_ 实现函数', noImpl.length === 0, noImpl.join(', '))
assert('解析到工具白名单', keys.size > 100, '实际 ' + keys.size)
assert('解析到参数 schema', spec.size > 300, '实际 ' + spec.size)

const dead = []
const hidden = []
const noKey = []
const noSpec = []
for (const [name, params] of caps) {
  const plain = params.map((p) => p.replace(/\?$/, ''))
  const got = implReads.get(name) || new Set()
  for (const p of plain) {
    const optional = params.includes(p + '?')
    if (!got.has(p) && !optional) dead.push(name + '.' + p)
    if (!keys.has(p)) noKey.push(name + '.' + p)
    if (!spec.has(p)) noSpec.push(name + '.' + p)
  }
  for (const g of got) if (!plain.includes(g) && g !== 'op') hidden.push(name + '.' + g)
}
assert('没有「声明必填但实现不读」的死声明', dead.length === 0, dead.slice(0, 8).join(', ') + (dead.length > 8 ? ' …共 ' + dead.length : ''))
assert('实现没有未声明的隐藏参数（仅 econometrics.x 旧名兜底）', JSON.stringify(hidden) === JSON.stringify(['econometrics.x']), hidden.join(', '))
assert('声明参数全部在 kernelKeys 白名单内（否则被静默丢弃）', noKey.length === 0, noKey.slice(0, 8).join(', '))
assert('声明参数全部登记 PARAMETER_SPEC', noSpec.length === 0, noSpec.slice(0, 8).join(', '))

console.log('-- 单一事实源 --')
const runCaps = await k('capabilities', {})
const runText = JSON.stringify(runCaps.value ?? runCaps.result ?? '')
const missingRun = [...caps.keys()].filter((n) => !runText.includes('"' + n + '"'))
assert('运行期能力清单与静态表一致', missingRun.length === 0, missingRun.join(', '))

console.log('-- 声明名闭环回归（这些参数名都曾因改名漏改而失效）--')
{
  const kr = await k('kriging', { samplePoints: [[0, 0, 1], [1, 0, 2], [0, 1, 3], [1, 1, 4]], queryPoint: [0.5, 0.5] })
  assert('kriging 认 samplePoints/queryPoint', kr.ok === true && kr.value && Math.abs(kr.value.numeric - 2.5) < 1e-9, String(kr.value && kr.value.numeric))

  const lg = await k('logic', { op: 'truth_table', clauses: [[1]], varCount: 1 })
  assert('logic 认 varCount', lg.ok === true && Array.isArray(lg.value && lg.value.rows), JSON.stringify(lg.value && lg.value.rows))

  const lq = await k('lqr', { a: [[1, 0], [0, 1]], b: [[1], [1]], qMatrix: [[1, 0], [0, 1]], rMatrix: [[1]] })
  assert('lqr 认 qMatrix/rMatrix', lq.ok === true && Array.isArray(lq.value && lq.value.K), JSON.stringify(lq.value && lq.value.K))

  const ec = await k('econometrics', { labels: [1, 2, 3, 4], design: [[1], [2], [3], [4]], groups: ['g1', 'g1', 'g2', 'g2'] })
  assert('econometrics 认 labels/design', ec.ok === true && Array.isArray(ec.value && ec.value.coefficients), JSON.stringify(ec.value && ec.value.coefficients))

  const cr = await k('crypto', { op: 'ecc_add', a: 2, b: 3, p: 97, point1: [3, 6], point2: [3, 6] })
  assert('crypto 认 point1/point2', cr.ok === true && cr.value && JSON.stringify(cr.value.point) === '[80,10]', JSON.stringify(cr.value && cr.value.point))

  const cx = await k('complex', { expr: '1/z', var: 'z', atPoint: '0' })
  assert('complex 认 atPoint', cx.ok === true && cx.value && String(cx.value.residue) === '1', String(cx.value && cx.value.residue))

  const ml = await k('ml', { op: 'linreg', design: [[1, 1], [1, 2], [1, 3]], labels: [3, 5, 7] })
  assert('ml 认 design/labels', ml.ok === true && Array.isArray(ml.value && ml.value.coefficients), JSON.stringify(ml.value && ml.value.coefficients))

  const inf = await k('info', { op: 'entropy', probabilities: [0.5, 0.5] })
  assert('info 认 probabilities', inf.ok === true && Math.abs(Number(inf.value && inf.value.numeric) - 1) < 1e-9, String(inf.value && inf.value.numeric))
}

console.log('-- 冗余参数 --')
{
  const rd = await k('order', { elements: ['a', 'b'], relations: [[0, 1]], somethingUnknown: 1 })
  assert('多余参数被忽略而非报错', rd.ok === true, rd.error ? rd.error.message : 'ok')
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) { for (const f of fails) console.log('  · ' + f); process.exitCode = 1 }
try { await kernelMod.shutdownKernel() } catch { /* 关不掉也要退出 */ }
process.exit(fails.length > 0 ? 1 : 0)
