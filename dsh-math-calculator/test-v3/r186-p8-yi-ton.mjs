/** 「亿吨」单位守护（r186，批次 1 · P8）。
 *
 * 背景：中文单位「亿吨」缺失，亿吨→吨 一直报 syntax（40 题命中）。
 * 「亿吨」= 1e8 吨 = 1e11 kg，必须注册为**带 factor 的合成单位**
 * （中文 name 走 cjkUnitName 合成名 + createUnit(factor + ' kg')），
 * 不能直接映射到吨/kg——那会把 1 亿吨算成 1 吨，差 1e8 倍。
 *
 * 本套件成对守护：
 *  · 放行侧：1 亿吨可换算到 kg / t / g，数值正确；
 *  · 拒绝侧：1 亿吨绝不能被当成 1 吨（差 1e8 倍，数值必须远大于 1）。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-p8-yiton-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}
async function units(from, to, val) {
  const r = await tool.execute({ operation: 'units', unitFrom: from, unitTo: to, unitValue: val }, {})
  const text = String(r && r.result !== undefined ? r.result : (r && r.value !== undefined ? r.value : ''))
  return { ok: !!(r && r.ok), text }
}

try {
  // ---- 静态：亿吨条目在场且带 factor ----
  const src = readFileSync(join(root, 'src', 'data', 'units.json'), 'utf8')
  assert('units.json 含「亿吨」条目', src.includes('"name": "亿吨"'))
  assert('亿吨 factor = 1e11（勿直接映射吨）', src.includes('"factor": 100000000000'))

  // ---- 放行侧：1 亿吨换算到各质量单位，数值正确 ----
  const a = await units('亿吨', 'kg', 1)
  assert('1 亿吨 to kg 算通 ok=true', a.ok, JSON.stringify(a))
  assert('1 亿吨 to kg = 1e11 kg', /1e+?11|100000000000/.test(a.text), a.text)

  const b = await units('亿吨', 't', 1)
  assert('1 亿吨 to t 算通 ok=true', b.ok, JSON.stringify(b))
  assert('1 亿吨 to t = 1e8 t', /1e+?8|100000000/.test(b.text), b.text)

  const c = await units('亿吨', 'g', 1)
  assert('1 亿吨 to g 算通 ok=true', c.ok, JSON.stringify(c))
  assert('1 亿吨 to g = 1e14 g', /1e+?14|100000000000000/.test(c.text), c.text)

  // ---- 拒绝侧：1 亿吨绝不能被当成 1 吨（差 1e8 倍）----
  assert('1 亿吨 to t = 1e8 t（不误映射为 1 吨）', /100000000\s*t/.test(b.text), b.text)
  assert('1 亿吨 to kg = 1e11 kg（不误映射）', /100000000000\s*kg/.test(a.text), a.text)
} catch (err) {
  fails.push('runtime error :: ' + String(err && err.stack ? err.stack : err))
  console.log('  FAIL runtime error :: ' + String(err))
}

console.log('\n通过 ' + pass + '，失败 ' + fails.length)
if (fails.length) { for (const x of fails) console.log('  - ' + x); process.exit(1) }
process.exit(0)
