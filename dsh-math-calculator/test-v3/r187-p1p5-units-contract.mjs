/** units 批量与 expression 契约守护（r187，批次 4 · P1/P5）。
 *
 * 背景：反馈报告 P1——units 放 calls 批量必失败，报错 `unitValue must be a number`
 * （批量层把数值序列化成字符串）；P5——units 只认三参数，expression 写法不换算。
 *
 * 实测（2026-12-06）：当前代码两项现象均已不复现：
 *  · P1：dispatch.ts 的 units 分支已支持数字、字符串算式、纯数字字符串三种 unitValue，
 *    calls 批量三种写法全部成功；
 *  · P5：dispatch.ts 已用 parseConversionPhrase 支持 `expression:"1 tce to GJ"` 自然写法。
 *
 * 本套件成对守护，锁定现有正确行为（不改实现）：
 *  · 放行侧：批量三种 unitValue 写法 + expression 换算形式都算通；
 *  · 拒绝侧：非法 unitValue 仍必须报 invalid_argument，非换算对 expression 给出提示。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-p1p5-units-'))
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

async function call(args) {
  const r = await tool.execute(args, {})
  const text = String(r && r.result !== undefined ? r.result : '') + (r && r.notice ? '\n' + r.notice : '')
  return { ok: !!(r && r.ok), text, error: r && r.error }
}

try {
  // ---- 静态：dispatch.ts units 分支已支持字符串算式与 expression 兜底 ----
  const src = readFileSync(join(root, 'src', 'dispatch.ts'), 'utf8')
  assert('units 分支支持字符串算式 unitValue', src.includes("typeof args['unitValue'] === 'string'"))
  assert('units 分支 expression 兜底用 parseConversionPhrase', src.includes('parseConversionPhrase'))

  // ---- P1 放行侧：calls 批量三种 unitValue 写法 ----
  const batch = await call({
    calls: [
      { operation: 'units', unitValue: 1, unitFrom: 'km', unitTo: 'm' },
      { operation: 'units', unitValue: '3.14159*1000^3/3', unitFrom: 'm', unitTo: 'km' },
      { operation: 'units', unitValue: '5', unitFrom: 'km', unitTo: 'm' }
    ]
  })
  assert('P1 批量三写法全部成功', batch.ok === true, 'ok=' + batch.ok)
  assert('P1 数字 unitValue 换算正确', batch.text.includes('1000 m'), batch.text.slice(0, 120))
  assert('P1 字符串算式换算正确', batch.text.includes('1047196.66666667 km'), batch.text.slice(0, 200))
  assert('P1 纯数字字符串换算正确', batch.text.includes('5000 m'), batch.text.slice(0, 200))

  // ---- P1 拒绝侧：非法 unitValue 仍报 invalid_argument ----
  const bad = await call({ operation: 'units', unitValue: 'not_a_number', unitFrom: 'km', unitTo: 'm' })
  assert('P1 非法 unitValue 报 invalid_argument', bad.ok === false && /invalid_argument|求不出一个数/.test(bad.text + JSON.stringify(bad.error)), bad.text.slice(0, 120))

  // ---- P5 放行侧：expression 换算形式 ----
  const p5 = await call({ operation: 'units', expression: '1 tce to GJ' })
  assert('P5 expression 换算成功', p5.ok === true, 'ok=' + p5.ok)
  assert('P5 expression 换算数值正确', p5.text.includes('29.3076 GJ'), p5.text.slice(0, 120))

  // ---- P5 拒绝侧：expression 非换算对给提示 ----
  const p5bad = await call({ operation: 'units', expression: '今天天气不错' })
  assert('P5 非换算对 expression 给出提示', p5bad.text.includes('不是换算结果') || p5bad.text.includes('没有识别到换算对'), p5bad.text.slice(0, 120))

  // ---- P5 拒绝侧：缺单位的 expression 报错或提示 ----
  const p5err = await call({ operation: 'units', expression: '1 to 2' })
  assert('P5 缺单位的 expression 报错或提示', p5err.ok === false || /换算|单位/.test(p5err.text), p5err.text.slice(0, 120))
} catch (e) {
  fails.push('异常：' + (e && e.message ? e.message : String(e)))
  console.log('  FAIL 异常：' + (e && e.message ? e.message : String(e)))
}

console.log('')
console.log('通过 ' + pass + '，失败 ' + fails.length)
if (fails.length > 0) {
  console.log('失败项：')
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
