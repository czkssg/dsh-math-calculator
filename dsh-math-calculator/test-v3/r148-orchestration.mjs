/**
 * r148 —— 编排与分诊对 AI 可见（pipeline / route / verify）。
 *
 * 修的断点：这三个 op 一直能用，但 help 目录里根本没有它们——
 * AI 读目录时只会看到 evaluate/world/derivation，永远不会想到「把多步串起来」。
 *
 * 契约：
 *   1. help 目录必须列出 pipeline / route / verify，节数与实际一致；
 *   2. helpTopic:'pipeline' 能取到全文，含 {{步骤.字段}} 与两个断言；
 *   3. pipeline 某步失败要给定位（第几步、哪个 op、哪些已完成），不裸冒泡；
 *   4. route 必须用 expression（不是 intent），给出计算域；
 *   5. verify 通过/不一致/不可互验三态分明，且「不可互验」不算失败。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'dsh-e2e-orch-'))
process.env.DSH_MATH_CALC_HOME = home
const root = 'D:/0cengxu/5/dsh-math-calculator'
await import(pathToFileURL(join(root, 'lib/index.js')).href)
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib/tool.js')).href)
const run = (a) => tool.execute(a, {})
const rows = []
let pass = 0, fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; rows.push('PASS ' + name) }
  else { fail++; rows.push('FAIL ' + name + ' :: ' + String(detail)) }
}
const text = (x) => String(x ?? '')

// ── 1. help 目录 ──
const help = await run({ operation: 'help' })
const catalog = text(help.result)
const helpLen = JSON.parse(readFileSync(`${root}/src/data/help.json`, 'utf8')).length
check(`help 标题节数 = 实际（${helpLen}）`, catalog.includes(`（${helpLen} 节）`), catalog.split('\n')[0])
check('help 目录列出 pipeline', /\bpipeline\b/.test(catalog), catalog.length)
check('help 目录列出 route', /\broute\b/.test(catalog), catalog.length)
check('help 目录列出 verify', /\bverify\b/.test(catalog), catalog.length)
check('help 目录有「互验」中文线索', catalog.includes('互验') || catalog.includes('编排'), catalog.length)

// ── 2. helpTopic 全文 ──
const sec = await run({ operation: 'help', helpTopic: 'pipeline' })
const secText = text(sec.result)
check('helpTopic:pipeline 取到全文', sec.ok === true && secText.includes('编排'), secText.slice(0, 120))
check('全文含 {{步骤.字段}} 写法', secText.includes('{{') && secText.includes('}}'), secText.length)
check('全文含 route 说明', secText.includes('route') && secText.includes('计算域'), secText.length)
check('全文含 verify 容差说明', secText.includes('verify') && secText.includes('容差'), secText.length)

// ── 3. pipeline 成功：两步引用 ──
const okPipe = await run({ operation: 'pipeline', workflow: [
  { as: 'a', op: 'evaluate', args: { expression: '2+3' } },
  { as: 'b', op: 'evaluate', args: { expression: '{{a.value}} * 4' } },
] })
check('两步编排 ok', okPipe.ok === true, okPipe.error && okPipe.error.message)
check('第二步引用上一步结果 (5*4=20)', okPipe.ok === true && String(okPipe.value && okPipe.value.last) === '20', okPipe.value && JSON.stringify(okPipe.value.last))
check('编排返回顺序', okPipe.ok === true && okPipe.value && Array.isArray(okPipe.value.order) && okPipe.value.order.join(',') === 'a,b', okPipe.value && JSON.stringify(okPipe.value.order))

// ── 4. pipeline 失败定位 ──
const badPipe = await run({ operation: 'pipeline', workflow: [
  { as: 'a', op: 'evaluate', args: { expression: '1+1' } },
  { as: 'b', op: 'solve', args: { equation: 'x+1' } },
] })
check('失败步骤不给 ok', badPipe.ok === false, badPipe.ok)
check('失败消息指出第 2 步与 op', text(badPipe.result).includes('编排第 2 步') && text(badPipe.result).includes('b（solve）'), text(badPipe.result).slice(0, 200))
check('失败 hint 列出已完成步骤', text(badPipe.error && badPipe.error.hint).includes('已完成：a'), text(badPipe.error && badPipe.error.hint))

// ── 5. 环检测 ──
const cyc = await run({ operation: 'pipeline', workflow: [
  { as: 'a', op: 'evaluate', args: { expression: '1+1' }, needs: ['b'] },
  { as: 'b', op: 'evaluate', args: { expression: '2+2' }, needs: ['a'] },
] })
check('有环报 invalid_argument', cyc.ok === false && cyc.error && cyc.error.type === 'invalid_argument', cyc.error && JSON.stringify(cyc.error))
check('环错误消息可读', /环|循环/.test(text(cyc.error && cyc.error.message)), cyc.error && cyc.error.message)

// ── 6. route 分诊 ──
const unitRoute = await run({ operation: 'route', expression: '3 kg*m/s^2' })
check('route 带单位落到 units 域', unitRoute.ok === true && unitRoute.value && unitRoute.value.domain && unitRoute.value.domain.domain === 'units', unitRoute.value && JSON.stringify(unitRoute.value.domain && unitRoute.value.domain.domain))
const polyRoute = await run({ operation: 'route', expression: 'integrate x^2' })
check('route 多项式落到 int_poly 域', polyRoute.ok === true && polyRoute.value && polyRoute.value.domain && polyRoute.value.domain.domain === 'int_poly', polyRoute.value && JSON.stringify(polyRoute.value.domain && polyRoute.value.domain.domain))
const routeMissing = await run({ operation: 'route' })
check('route 缺 expression 报 missing_params', routeMissing.ok === false && routeMissing.error && routeMissing.error.type === 'missing_params', routeMissing.error && routeMissing.error.message)

// ── 7. verify 三态 ──
const vPass = await run({ operation: 'verify', symbolic: 1, numeric: 1.00000000001 })
check('verify 一致时 pass', vPass.ok === true && vPass.value && vPass.value.verdict === 'pass', vPass.value && vPass.value.verdict)
const vFail = await run({ operation: 'verify', symbolic: 2, numeric: 3 })
check('verify 不一致时 verdict=fail', vFail.value && vFail.value.verdict === 'fail', vFail.value && JSON.stringify(vFail.value))
const vSing = await run({ operation: 'verify', symbolic: 2, numeric: 3, singular: true })
check('verify 奇异点 unverifiable 且不算失败', vSing.ok === true && vSing.value && vSing.value.verdict === 'unverifiable', vSing.value && vSing.value.verdict)
check('verify 结果带容差档', vPass.value && vPass.value.tolerance && typeof vPass.value.tolerance.band === 'string', vPass.value && JSON.stringify(vPass.value.tolerance))

console.log(rows.join('\n'))
console.log('')
console.log('通过 ' + pass + '，失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
