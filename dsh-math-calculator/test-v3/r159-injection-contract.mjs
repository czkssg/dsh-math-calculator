/** r159：注入红线 M1–M11 的机器可验证部分（2026-12-01 会话损坏事故后立契）。
 *
 * 背景：同一个插件三次因「注入」出事 ——
 *   2.0.0  裸 { role, content: 字符串 } 缺 id/source → 宿主下游 TypeError；
 *   2026-12-01  role:'system' + source.kind:'system' → 宿主按 user/message 通道校验 role，
 *              5 个会话日志整份拒绝加载（无任何提示告诉用户是插件干的）；
 *   更早   toolUsed 恒定 true → 提醒永久静默。
 * 三次共同点不是文案，是**手写消息形状**。所以本测试断的是形状与纪律，不是措辞。
 *
 * 红线原文：C:/Users/曹某/Documents/deepseek-harness/default-workspace/dsh-math-calculator-注入红线.md
 */
process.env.DSH_MATH_CALC_LOG = 'off'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_MATH_CALC_HOME = mkdtempSync(join(tmpdir(), 'dsh-r159-'))
delete process.env.DSH_MATH_CALC_NO_INJECT

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const load = (rel) => import(pathToFileURL(join(root, 'lib', rel)).href)
const { apply } = await load('index.js')
const { resetDetectionState, DEFAULT_DETECTOR_CONFIG } = await load('detector.js')

let pass = 0
const fails = []
function assert(name, cond, detail) {
  if (cond) pass += 1
  else fails.push(name + (detail === undefined ? '' : '（' + detail + '）'))
}

const SRC = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
const KIND = 'dsh-math-calculator:reminder'
const FORCED = '把这 12 个数求和：3、7、11、19、23、29、31、37、41、43、47、53'

let handler = null
const ctx = {
  tools: { register() {} },
  on(name, fn) { if (name === 'agent/pre-step') handler = fn },
  get() { return undefined },
  provide() {},
}
apply(ctx)

const userText = (text) => ({ id: 'u1', role: 'user', content: text, source: { kind: 'user' } })
const injected = (text) => ({
  id: 'inj-' + Math.random().toString(36).slice(2),
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: KIND, revision: 'deadbeefcafe' },
})
async function fire(messages, opts) {
  const o = opts || {}
  const payload = {
    agent: { sessionId: o.session || 'r159-main' },
    step: typeof o.step === 'number' ? o.step : 5,
  }
  if (o.aborted === true) payload.signal = { aborted: true }
  return handler(payload, async () => ({ kind: 'enter', messages }))
}
const lastText = (m) => (Array.isArray(m.content)
  ? m.content.filter((b) => b && b.type === 'text').map((b) => String(b.text ?? '')).join('\n')
  : String(m.content ?? ''))

try {
  // ── 静态纪律 M1 / M7 / M10 ──
  const roleLiterals = (SRC.match(/role:\s*['"]/g) || []).length
  assert('M1 源码里没有手写 role 字面量（消息形状交给宿主）', roleLiterals === 0, 'role: 出现 ' + roleLiterals + ' 次')
  assert('M1 注入走宿主 createUserMessage', SRC.includes('createUserMessage({'))
  assert('M10 有总开关 DSH_MATH_CALC_NO_INJECT，且开关包住钩子注册',
    SRC.includes('DSH_MATH_CALC_NO_INJECT') && SRC.indexOf('DSH_MATH_CALC_NO_INJECT') < SRC.indexOf('ctxAny.on("agent/pre-step"'),
    '开关位置')
  assert('M7 存在注入日志函数且 catch 分支会调用它',
    SRC.includes('function injectionLog(') && /catch \(error\) \{[\s\S]{0,200}injectionLog\("error"/.test(SRC))
  assert('M11 拿不到宿主构造函数时降级返回 decision（不是 reject）',
    /createUserMessage === null\) \{[\s\S]{0,260}return decision/.test(SRC))

  // ── 正常注入：形状 + 来源标记 M2 / M3 ──
  resetDetectionState()
  const out = await fire([userText(FORCED)], { session: 'r159-a', step: 5 })
  assert('该提醒时会注入（成对基线）', Array.isArray(out.messages) && out.messages.length === 2, String(out.messages && out.messages.length))
  const reminder = out.messages[1]
  assert('注入消息 role 是 user（user/message 通道只收 user）', reminder.role === 'user', String(reminder.role))
  assert('注入消息有宿主生成的 id', typeof reminder.id === 'string' && reminder.id.length > 0, String(reminder.id))
  assert('M2 source.kind 带插件命名空间', reminder.source && reminder.source.kind === KIND, JSON.stringify(reminder.source))
  assert('M3 source.revision 是 12 位十六进制', reminder.source && /^[0-9a-f]{12}$/.test(String(reminder.source.revision)), String(reminder.source && reminder.source.revision))
  assert('content 是 text 块数组且非空', Array.isArray(reminder.content) && reminder.content.length > 0 && reminder.content[0].type === 'text' && reminder.content[0].text.trim().length > 0)

  // ── M9 文案不自称系统消息 ──
  const body = lastText(reminder)
  assert('M9 文案不以「【系统」开头', !body.startsWith('【系统'), body.slice(0, 24))
  assert('M9 文案以「【提示」开头（诚实表明是提示）', body.startsWith('【提示'), body.slice(0, 24))
  assert('文案仍指向 math_execute（功能没丢）', body.includes('math_execute'))

  // ── M3 同文案同 revision（可判等） ──
  resetDetectionState()
  const out2 = await fire([userText(FORCED)], { session: 'r159-b', step: 5 })
  assert('M3 同一文案的 revision 相同', out2.messages[1].source.revision === reminder.source.revision, out2.messages[1].source.revision + ' vs ' + reminder.source.revision)

  // ── M4 幂等来自已提交历史：历史里已有 3 条就不再注入 ──
  resetDetectionState()
  const filled = await fire([injected('x'), injected('y'), injected('z'), userText(FORCED)], { session: 'r159-c', step: 5 })
  assert('M4 历史已有 3 条注入 → 不再注入（次数预算）', filled.messages.length === 4, String(filled.messages.length))

  // ── M8 字符预算：只有 1 条但累计已超 1200 字符 → 不注入 ──
  resetDetectionState()
  const huge = injected('z'.repeat(1300))
  const wide = await fire([huge, userText(FORCED)], { session: 'r159-d', step: 5 })
  assert('M8 累计字符达上限后不再注入', wide.messages.length === 2, String(wide.messages.length))
  assert('M8 默认字符预算是 1200', DEFAULT_DETECTOR_CONFIG.maxCharsPerSession === 1200, String(DEFAULT_DETECTOR_CONFIG.maxCharsPerSession))

  // ── M5 只在 enter 且非空 ──
  const empty = await handler({ agent: { sessionId: 'r159-e' }, step: 5 }, async () => ({ kind: 'enter', messages: [] }))
  assert('M5 空 messages 不注入', Array.isArray(empty.messages) && empty.messages.length === 0)
  const rej = await handler({ agent: { sessionId: 'r159-f' }, step: 5 }, async () => ({ kind: 'reject', messages: [userText(FORCED)] }))
  assert('M5 kind 非 enter 原样返回', rej.kind === 'reject' && rej.messages.length === 1)

  // ── M6 abort 后不注入也不改写 ──
  resetDetectionState()
  const ab = await fire([userText(FORCED)], { session: 'r159-g', step: 5, aborted: true })
  assert('M6 已中止时不注入', ab.messages.length === 1, String(ab.messages.length))

  // ── 成对反例：简单算术 / 已用过插件 ──
  resetDetectionState()
  const simple = await fire([userText('2+2 等于几')], { session: 'r159-h', step: 5 })
  assert('简单算术不打扰（成对）', simple.messages.length === 1, String(simple.messages.length))
  resetDetectionState()
  const used = await fire([{ id: 't1', role: 'tool', content: '{}', source: { kind: 'tool' } }, userText(FORCED)], { session: 'r159-i', step: 5 })
  assert('本会话已用过插件则不提醒（成对）', used.messages.length === 2 && used.messages[1].source.kind === 'user', String(used.messages.length + ':' + (used.messages[1].source || {}).kind))

  // ── 注入不丢弃 decision 其它字段 ──
  resetDetectionState()
  const keep = await handler({ agent: { sessionId: 'r159-j' }, step: 5 }, async () => ({ kind: 'enter', messages: [userText(FORCED)], traceId: 'keep-me' }))
  assert('注入时保留 decision 其它字段', keep.traceId === 'keep-me' && keep.kind === 'enter', String(keep.traceId))
} finally {
  console.log('')
  const total = pass + fails.length
  console.log('通过 ' + pass + '，失败 ' + fails.length + '（共 ' + total + ' 项）')
  if (fails.length) for (const f of fails) console.log('  - ' + f)
  process.exit(fails.length ? 1 : 0)
}