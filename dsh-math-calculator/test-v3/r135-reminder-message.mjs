/** r135：agent/pre-step 提醒消息结构守护（2026-11-29 宿主崩溃回归）。
 *
 * 崩溃形态：提醒消息曾是裸 { role: 'system', content: 字符串 }，没有 id 与 source。
 * 宿主下游按普通消息处理它：
 *   - session-reference 读 message.source.kind → Cannot read properties of undefined (reading 'kind')
 *   - mailbox 对 content 做 flatMap → content 不是数组
 * 本测试锁定三件事：该注入时注入、注入的消息结构完整、不该注入时不注入。
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r135-'))

const here = dirname(fileURLToPath(import.meta.url))
const load = (rel) => import(pathToFileURL(join(here, '..', 'lib', rel)).href)
const { apply } = await load('index.js')
const { resetDetectionState } = await load('detector.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) pass += 1
  else fails.push(name + (detail ? '（' + detail + '）' : ''))
}

// 桩 ctx：只实现 apply 用到的三个服务
let handler = null
const ctx = {
  tools: { register() {} },
  on(name, fn) { if (name === 'agent/pre-step') handler = fn },
  get() { return undefined },
  provide() {},
}
apply(ctx)
assert('apply 注册了 agent/pre-step 钩子', typeof handler === 'function')

/** forced 档文本：数据多、要求汇总，检测器必定提醒。 */
const FORCED = '把这 12 个数求和：3、7、11、19、23、29、31、37、41、43、47、53'

function userText(text) {
  return { id: 'u1', role: 'user', content: text, source: { kind: 'user' } }
}
async function fire(messages, opts) {
  const o = opts || {}
  const decision = Object.assign({ kind: 'enter', messages }, o.extra || {})
  const payload = { agent: { sessionId: o.session || 'r135-main' }, step: typeof o.step === 'number' ? o.step : 5 }
  return handler(payload, async () => decision)
}

try {
  resetDetectionState()
  const out = await fire([userText(FORCED)], { session: 'r135-a', step: 5 })
  assert('数据汇总类请求必须注入提醒', Array.isArray(out.messages) && out.messages.length === 2, String(out.messages && out.messages.length))
  const reminder = Array.isArray(out.messages) && out.messages.length === 2 ? out.messages[1] : {}
  assert('提醒消息有非空字符串 id', typeof reminder.id === 'string' && reminder.id.length > 0, String(reminder.id))
  assert('提醒消息 role 是 user（user/message 通道只收 user）', reminder.role === 'user', String(reminder.role))
  assert('提醒消息有 source.kind（session-reference 会读它）', reminder.source && typeof reminder.source.kind === 'string' && reminder.source.kind.length > 0, JSON.stringify(reminder.source))
  assert('提醒消息 content 是块数组（mailbox 会对它 flatMap）', Array.isArray(reminder.content) && reminder.content.length > 0, JSON.stringify(reminder.content))
  const block = Array.isArray(reminder.content) ? reminder.content[0] : null
  assert('content 块是 text 且非空', !!block && block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0, String(block && block.text))
  const text = block && typeof block.text === 'string' ? block.text : ''
  assert('提醒文本指向工具而不是空话', text.indexOf('math_execute') >= 0 || text.indexOf('工具') >= 0, text.slice(0, 60))
  assert('提醒插在原消息之后', out.messages[0] === undefined || out.messages[0].role === 'user')

  // 成对反例一：简单算术不该打扰
  resetDetectionState()
  const simple = await fire([userText('2+2 等于几')], { session: 'r135-b', step: 5 })
  assert('简单算术不注入提醒', Array.isArray(simple.messages) && simple.messages.length === 1, String(simple.messages && simple.messages.length))

  // 成对反例二：本会话已用过插件则静默
  resetDetectionState()
  const used = await fire([{ id: 't1', role: 'tool', content: '{}', source: { kind: 'tool' } }, userText(FORCED)], { session: 'r135-c', step: 5 })
  assert('本会话已用过插件则不提醒', Array.isArray(used.messages) && used.messages.length === 2 && used.messages[1].role === 'user', String(used.messages && used.messages.length))

  // 成对反例三：decision.kind 不是 enter 时原样返回
  const rejected = await handler({ agent: { sessionId: 'r135-d' }, step: 5 }, async () => ({ kind: 'reject', messages: [userText(FORCED)] }))
  assert('kind 非 enter 时原样返回', !!rejected && rejected.kind === 'reject' && Array.isArray(rejected.messages) && rejected.messages.length === 1)

  const empty = await handler({ agent: { sessionId: 'r135-e' }, step: 5 }, async () => ({ kind: 'enter', messages: [] }))

  assert('空 messages 不注入', !!empty && Array.isArray(empty.messages) && empty.messages.length === 0)

  // 块数组式 content（Anthropic 风格）也要能提取文本
  resetDetectionState()
  const blocks = await fire([{ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: FORCED }] }], { session: 'r135-f', step: 5 })
  assert('块数组式 content 也能识别', Array.isArray(blocks.messages) && blocks.messages.length === 2, String(blocks.messages && blocks.messages.length))

  // 注入时不能丢掉 decision 的其它字段
  resetDetectionState()
  const preserved = await fire([userText(FORCED)], { session: 'r135-g', step: 5, extra: { traceId: 'keep-me' } })
  assert('注入时保留 decision 其它字段', preserved.traceId === 'keep-me' && preserved.kind === 'enter', String(preserved.traceId))

  // 每会话上限 3 次（冷却 2 步，故步长取 3）
  resetDetectionState()
  const counts = []
  for (const step of [5, 8, 11, 14]) {
    const r = await fire([userText(FORCED)], { session: 'r135-h', step })
    counts.push(Array.isArray(r.messages) ? r.messages.length : -1)
  }
  assert('每会话最多提醒 3 次', counts.join(',') === '2,2,2,1', counts.join(','))

  // 冷却期内不重复提醒
  resetDetectionState()
  const c1 = await fire([userText(FORCED)], { session: 'r135-i', step: 5 })
  const c2 = await fire([userText(FORCED)], { session: 'r135-i', step: 6 })
  assert('冷却步数内不重复提醒', c1.messages.length === 2 && c2.messages.length === 1, c1.messages.length + ',' + c2.messages.length)
} finally {
  console.log('')
  console.log('通过 ' + pass + '，失败 ' + fails.length)
  if (fails.length) for (const f of fails) console.log('  - ' + f)
  process.exit(fails.length ? 1 : 0)
}
