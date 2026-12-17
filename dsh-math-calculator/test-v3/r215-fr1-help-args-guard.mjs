/** r215：FR-1 参数描述瘦身与 help 可按需查守护（2026-12-17）。
 *
 * 守护两件事：
 *  1) 常驻 schema 已瘦身（JSON.stringify(mathExecuteTool.parameters) 相对基线 52,540 字符下降 ≥50%）；
 *  2) 被移出 schema 的每一条字段说明都能在 help args 主题按需查到（helpTopic:"args" 输出）。
 * 成对断言：基线引用与实测对比、字段移出且 help 可查、help 留空/缺键即失败。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r215-'))
process.env.DSH_MATH_CALC_AUTO_FETCH = '0'
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const { mathExecuteTool: tool } = await import(pathToFileURL(join(root, 'lib', 'tool.js')).href)

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok   ' + name) }
  else { fails.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + String(detail) : '')) }
}

try {
  // ── 一、常驻 schema 体积：基线 52,540 → 需下降 ≥50% ──
  const BASELINE = 52540
  const schemaLen = JSON.stringify(tool.parameters).length
  assert('FR-1 schema 体积 ≤ 基线 50%（≤26,270 字符）', schemaLen <= BASELINE * 0.5, String(schemaLen))
  const props = tool.parameters.properties || {}
  const keys = Object.keys(props)
  assert('FR-1 参数字段全保留（691 个）', keys.length === 691, String(keys.length))
  const withDesc = keys.filter((k) => typeof props[k]?.description === 'string' && props[k].description.length > 0)
  const noDesc = keys.filter((k) => !(typeof props[k]?.description === 'string' && props[k].description.length > 0))
  assert('FR-1 多数字段已去 description（保留 ≤40 个高价值键）', withDesc.length <= 40, String(withDesc.length))
  assert('FR-1 存在被瘦身字段（noDesc > 600）', noDesc.length > 600, String(noDesc.length))

  // ── 二、help args 按需可查：移出 schema 的每个字段都在 help args 中有说明行 ──
  const help = await tool.execute({ operation: 'help', helpTopic: 'args' }, {})
  assert('helpTopic=args 可调用且 ok:true', help && help.ok === true, String(help && help.error))
  const text = String((help && help.result) || '')
  assert('help args 输出非空（>20,000 字符）', text.length > 20000, String(text.length))
  const docKeys = new Set()
  for (const line of text.split(/\r?\n/)) {
    const m = /^  ([A-Za-z][A-Za-z0-9_]*)[：:]/.exec(line)
    if (m) docKeys.add(m[1])
  }
  const missing = noDesc.filter((k) => !docKeys.has(k))
  assert('FR-1 被移出 schema 的字段全部可在 help args 查到（missing=0）', missing.length === 0, missing.slice(0, 20).join(','))
  const notInHelp = keys.filter((k) => !docKeys.has(k))
  assert('FR-1 不在 help args 的键全部仍有 schema 短描述（不留黑箱字段）', notInHelp.every((k) => withDesc.includes(k)), String(notInHelp.filter((k) => !withDesc.includes(k)).slice(0, 10).join(',')))
  const removedSample = noDesc.slice(0, 3)
  assert('FR-1 抽样：被瘦身字段名出现在 help args', removedSample.every((k) => docKeys.has(k)), removedSample.join(','))
  // 成对反例：不存在的 help 主题不应给出 args 正文
  const bogus = await tool.execute({ operation: 'help', helpTopic: 'no-such-topic-r215' }, {})
  const bogusText = String((bogus && bogus.result) || '')
  assert('helpTopic 无效时不返回 args 参数总表（成对反例）', !bogusText.includes('【参数总表】'), bogusText.slice(0, 60))

  console.log('')
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) for (const f of fails) console.log('  - ' + f)
  process.exit(fails.length ? 1 : 0)
} catch (e) {
  console.log('THROW ' + String(e && e.stack ? e.stack : e))
  process.exit(1)
}
