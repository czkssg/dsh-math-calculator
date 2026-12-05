/** 公式参数裸数值解析守护（r185，批次 1 · P2）。
 *
 * 背景：numericOf（src/features/formulas/function.ts）对字符串一律走
 * engine.evaluate 判「数值 + 单位」，裸数值字符串（如 "50000000000000"、
 * "5e13"）evaluate 返回 number 而非 Unit，isUnit !== true 误报
 * 「参数没解析成数值 + 单位」。
 *
 * 修复：engine.evaluate 前先用正则识别裸数值字符串（含科学计数法），
 * 命中且 Number.isFinite 直接返回该数，否则走原 Unit 分支。
 *
 * 本套件成对守护：
 *  · 放行侧：裸数值字符串、科学计数字符串、纯数字 number 三种写法都要算通；
 *  · 拒绝侧：真正非数值非单位的字符串仍必须报 invalid_argument，不被误放行。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-p2-params-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
async function formula(name, params) {
  const r = await tool.execute({ operation: 'formula', formula: name, params }, {})
  const text = String(r && r.result !== undefined ? r.result : (r && r.value !== undefined ? r.value : ''))
  return { ok: !!(r && r.ok), text }
}

try {
  // ---- 静态：裸数值正则分支在场 ----
  const src = readFileSync(join(root, 'src', 'features', 'formulas', 'function.ts'), 'utf8')
  assert('裸数值字符串正则分支在场', /const bare = Number\(trimmed\)/.test(src))
  assert('命中后 Number.isFinite 即返回', /if \(Number\.isFinite\(bare\)\) return bare/.test(src))
  assert('正则支持科学计数法（源码字面）', src.includes('[eE][+-]?\\d+'))

  // ---- 放行侧：三种写法都要算通（energy_per_capita = total_energy / population）----
  // 1) 裸数值字符串
  const a = await formula('energy_per_capita', { total_energy: '50000000000000', population: 100000000 })
  assert('裸数值字符串 "50000000000000" 算通 ok=true', a.ok, JSON.stringify(a))
  assert('裸数值字符串结果 = 500000', /500000/.test(a.text), a.text)

  // 2) 科学计数法字符串
  const b = await formula('energy_per_capita', { total_energy: '5e13', population: 100000000 })
  assert('科学计数字符串 "5e13" 算通 ok=true', b.ok, JSON.stringify(b))
  assert('科学计数结果 = 500000', /500000/.test(b.text), b.text)

  // 3) 纯数字 number
  const c = await formula('energy_per_capita', { total_energy: 50000000000000, population: 100000000 })
  assert('纯数字 number 算通 ok=true', c.ok, JSON.stringify(c))
  assert('纯数字结果 = 500000', /500000/.test(c.text), c.text)

  // ---- 拒绝侧：非数值非单位的字符串必须报 invalid_argument，不被误放行 ----
  const d = await formula('energy_per_capita', { total_energy: 'not_a_number', population: 100000000 })
  assert('非法字符串 "not_a_number" 拒绝 ok=false', !d.ok, JSON.stringify(d))
  assert('拒绝文案含 invalid_argument 或 数值+单位 提示', /invalid_argument|数值|单位/.test(d.text), d.text)
} catch (err) {
  fails.push('runtime error :: ' + String(err && err.stack ? err.stack : err))
  console.log('  FAIL runtime error :: ' + String(err))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const x of fails) console.log('  - ' + x); process.exit(1) }
process.exit(0)
